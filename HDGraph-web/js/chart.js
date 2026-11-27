/*!
 * chart.js — 焓湿图绘制引擎
 * ---------------------------------------------------------------
 * 职责：
 *   1. 把 (t, d) 状态点投影到画布像素（支持 h–d 与 t–d 两套坐标系）；
 *   2. 生成与绘制无关的「场景」原语（line / poly / polygon / text / circle / rect），
 *      便于单元测试与离线渲染；
 *   3. 用 Canvas 2D 绘制场景；
 *   4. 提供屏幕坐标 → 状态参数的反算，用于鼠标拾取。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./psychro.js'));
  else root.Chart = factory(root.Psychro);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (P) {
  'use strict';

  var THEME = {
    bg: '#ffffff',
    plotBg: '#ffffff',
    border: '#c9d3e0',
    grid: '#eef2f7',
    gridStrong: '#dde5ef',
    axis: '#94a3b8',
    tick: '#64748b',
    title: '#334155',
    iso: '#b8c5d6',
    rh: '#7a9dc6',
    sat: '#1f3a5f',
    enthalpy: '#c3b2d6',
    pv: '#8b9bb4',
    text: '#1f2937',
    muted: '#7b8794',
    cross: '#94a3b8'
  };

  var FONT = '"Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';

  /* ------------------------------------------------------------ 工具 */

  function num(v, d) {
    if (!isFinite(v)) return '—';
    var s = Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(d == null ? 1 : d);
    return s.replace(/\.0+$/, '');
  }

  /** 单段直线裁剪（Liang–Barsky），返回 [x0,y0,x1,y1] 或 null */
  function clipSegment(x0, y0, x1, y1, r) {
    var t0 = 0, t1 = 1, dx = x1 - x0, dy = y1 - y0;
    var p = [-dx, dx, -dy, dy];
    var q = [x0 - r.x, r.x + r.w - x0, y0 - r.y, r.y + r.h - y0];
    for (var i = 0; i < 4; i++) {
      if (p[i] === 0) {
        if (q[i] < 0) return null;
      } else {
        var t = q[i] / p[i];
        if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
        else { if (t < t0) return null; if (t < t1) t1 = t; }
      }
    }
    return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
  }

  /** 把像素折线裁剪到矩形内，返回若干段折线 */
  function clipPolyline(pts, rect) {
    var out = [], cur = [];
    for (var i = 0; i < pts.length - 1; i++) {
      var seg = clipSegment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], rect);
      if (!seg) { if (cur.length > 1) out.push(cur); cur = []; continue; }
      var a = [seg[0], seg[1]], b = [seg[2], seg[3]];
      if (!cur.length) cur.push(a);
      else {
        var last = cur[cur.length - 1];
        if (Math.abs(last[0] - a[0]) > 0.5 || Math.abs(last[1] - a[1]) > 0.5) {
          if (cur.length > 1) out.push(cur);
          cur = [a];
        }
      }
      cur.push(b);
      var isEnd = Math.abs(seg[2] - pts[i + 1][0]) < 0.01 && Math.abs(seg[3] - pts[i + 1][1]) < 0.01;
      if (!isEnd) { if (cur.length > 1) out.push(cur); cur = []; }
    }
    if (cur.length > 1) out.push(cur);
    return out;
  }

  function textWidth(text, size) {
    var w = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      w += (c > 127 ? 1.0 : 0.56) * size;
    }
    return w;
  }

  /* ------------------------------------------------------------ 视口与投影 */

  function niceStep(range, target) {
    var raw = range / (target || 8);
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var norm = raw / mag;
    var step = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
    return step * mag;
  }

  function collectStates(view) {
    var list = [];
    (view.points || []).forEach(function (p) { list.push(p); });
    (view.processes || []).forEach(function (pr) {
      (pr.path || []).forEach(function (s) { list.push(s); });
      (pr.guide || []).forEach(function (s) { list.push(s); });
    });
    return list;
  }

  /** 计算坐标域（含自适应扩展） */
  function computeDomain(view) {
    var states = collectStates(view);
    var tMin = Infinity, tMax = -Infinity, dMax = 0, hMin = 0, hMax = 0;
    states.forEach(function (s) {
      if (!s || !isFinite(s.t) || !isFinite(s.d)) return;
      tMin = Math.min(tMin, s.t); tMax = Math.max(tMax, s.t);
      dMax = Math.max(dMax, s.d * 1000);
      var h = P.enthalpy(s.t, s.d);
      hMin = Math.min(hMin, h); hMax = Math.max(hMax, h);
    });
    if (!isFinite(tMin)) { tMin = 0; tMax = 30; }
    if (!isFinite(dMax)) dMax = 20;

    if (view.kind === 'td') {
      var t0 = Math.min(-10, Math.floor((tMin - 3) / 5) * 5);
      var t1 = Math.max(45, Math.ceil((tMax + 3) / 5) * 5);
      var d1 = Math.max(30, Math.ceil((dMax + 2) / 5) * 5);
      return { x0: t0, x1: t1, y0: 0, y1: d1 };
    }
    var dd1 = Math.max(30, Math.ceil((dMax + 2) / 5) * 5);
    var h0 = Math.min(0, Math.floor((hMin - 4) / 10) * 10);
    var h1 = Math.max(110, Math.ceil((hMax + 6) / 10) * 10);
    return { x0: 0, x1: dd1, y0: h0, y1: h1 };
  }

  /**
   * 计算投影所需的一切：绘图区、坐标域、正反变换。
   */
  function metrics(view) {
    var w = view.width, h = view.height;
    var showPv = view.kind === 'hd' && view.showPvScale;
    var pad = {
      l: 66,
      r: showPv ? 58 : 26,
      t: showPv ? 56 : 30,
      b: 50
    };
    var plot = { x: pad.l, y: pad.t, w: w - pad.l - pad.r, h: h - pad.t - pad.b };
    var dom = view.domain || computeDomain(view);
    var m = {
      w: w, h: h, plot: plot, dom: dom, kind: view.kind, pressure: view.pressure || P.P_STD,
      x0: dom.x0, x1: dom.x1, y0: dom.y0, y1: dom.y1
    };
    m.X = function (v) { return plot.x + (v - dom.x0) / (dom.x1 - dom.x0) * plot.w; };
    m.Y = function (v) { return plot.y + (dom.y1 - v) / (dom.y1 - dom.y0) * plot.h; };
    m.Xinv = function (px) { return dom.x0 + (px - plot.x) / plot.w * (dom.x1 - dom.x0); };
    m.Yinv = function (py) { return dom.y1 - (py - plot.y) / plot.h * (dom.y1 - dom.y0); };

    /** 状态 (t, d) → 像素 */
    m.pt = function (t, d) {
      if (view.kind === 'td') return [m.X(t), m.Y(d * 1000)];
      return [m.X(d * 1000), m.Y(P.enthalpy(t, d))];
    };
    m.inPlot = function (x, y) {
      return x >= plot.x - 0.5 && x <= plot.x + plot.w + 0.5 &&
             y >= plot.y - 0.5 && y <= plot.y + plot.h + 0.5;
    };
    return m;
  }

  /* ------------------------------------------------------------ 曲线采样 */

  /** 饱和线采样：返回 [[t,d],...] */
  function sampleSaturation(dom, kind) {
    var t0 = kind === 'td' ? dom.x0 : Math.max(-40, dom.y0 / 1.0 - 10);
    var t1 = kind === 'td' ? dom.x1 : 60;
    var out = [];
    for (var i = 0; i <= 160; i++) {
      var t = t0 + (t1 - t0) * i / 160;
      var d = P.dSat(t, P.P_STD);
      if (!isFinite(d)) continue;
      out.push([t, d]);
    }
    return out;
  }

  /** 等相对湿度线采样 */
  function sampleRh(t0, t1, rh, p) {
    var out = [];
    for (var i = 0; i <= 160; i++) {
      var t = t0 + (t1 - t0) * i / 160;
      var d = P.dFromRh(t, rh, p);
      if (!isFinite(d)) continue;
      out.push([t, d]);
    }
    return out;
  }

  /** 等温线采样：由 d=0 到饱和线 */
  function sampleIsotherm(t, p) {
    var ds = P.dSat(t, p);
    var out = [];
    for (var i = 0; i <= 40; i++) out.push([t, ds * i / 40]);
    return out;
  }

  /* ------------------------------------------------------------ 场景构建 */

  function buildScene(view) {
    var m = metrics(view);
    var p = view.pressure || P.P_STD;
    var showPv = view.kind === 'hd' && !!view.showPvScale;
    var prims = [];
    var labels = [];
    var plot = m.plot;

    function add(o) { prims.push(o); }

    /** 文本外框（用于避让计算） */
    function boxOf(x, y, text, size, align) {
      var w = textWidth(text, size), hgt = size * 1.15;
      var ax = x;
      if (align === 'right') ax = x - w;
      else if (align === 'center') ax = x - w / 2;
      return { x: ax - 2, y: y - size, w: w + 4, h: hgt + 2 };
    }

    function overlaps(box) {
      for (var i = 0; i < labels.length; i++) {
        var b = labels[i];
        if (!(box.x + box.w < b.x || box.x > b.x + b.w ||
              box.y + box.h < b.y || box.y > b.y + b.h)) return true;
      }
      return false;
    }

    function label(x, y, text, opt) {
      opt = opt || {};
      var size = opt.size || 10;
      var box = boxOf(x, y, text, size, opt.align);
      if (overlaps(box)) return false;
      labels.push(box);
      if (opt.halo) {
        add({ op: 'rect', x: box.x, y: box.y, w: box.w, h: box.h, fill: 'rgba(255,255,255,0.86)' });
      }
      add({
        op: 'text', x: x, y: y, text: text, size: size,
        color: opt.color || THEME.muted, weight: opt.weight || 400,
        align: opt.align || 'left', baseline: opt.baseline || 'alphabetic'
      });
      return true;
    }

    // 背景与绘图区
    add({ op: 'rect', x: 0, y: 0, w: m.w, h: m.h, fill: THEME.bg });
    add({ op: 'rect', x: plot.x, y: plot.y, w: plot.w, h: plot.h, fill: THEME.plotBg });

    /* ---------------- 坐标网格与刻度 */
    var xStep, yStep;
    if (view.kind === 'td') {
      xStep = niceStep(m.x1 - m.x0, 9);
      yStep = niceStep(m.y1 - m.y0, 7);
    } else {
      xStep = niceStep(m.x1 - m.x0, 8);
      yStep = niceStep(m.y1 - m.y0, 8);
    }

    for (var xv = Math.ceil(m.x0 / xStep) * xStep; xv <= m.x1 + 1e-9; xv += xStep) {
      var px = m.X(xv);
      add({ op: 'line', x1: px, y1: plot.y, x2: px, y2: plot.y + plot.h, color: THEME.grid, width: 1 });
      add({ op: 'line', x1: px, y1: plot.y + plot.h, x2: px, y2: plot.y + plot.h + 4, color: THEME.axis, width: 1 });
      add({
        op: 'text', x: px, y: plot.y + plot.h + 17, text: num(xv, xStep < 1 ? 1 : 0),
        size: 10, color: THEME.tick, align: 'center', baseline: 'alphabetic'
      });
    }
    for (var yv = Math.ceil(m.y0 / yStep) * yStep; yv <= m.y1 + 1e-9; yv += yStep) {
      var py = m.Y(yv);
      var isStrong = view.kind === 'hd' && Math.abs(yv % (yStep * 2)) < 1e-6;
      add({
        op: 'line', x1: plot.x, y1: py, x2: plot.x + plot.w, y2: py,
        color: isStrong ? THEME.gridStrong : THEME.grid, width: 1
      });
      add({ op: 'line', x1: plot.x - 4, y1: py, x2: plot.x, y2: py, color: THEME.axis, width: 1 });
      add({
        op: 'text', x: plot.x - 8, y: py + 3, text: num(yv, yStep < 1 ? 1 : 0),
        size: 10, color: THEME.tick, align: 'right'
      });
    }

    // 绘图区边框
    add({ op: 'rect', x: plot.x, y: plot.y, w: plot.w, h: plot.h, stroke: THEME.border, width: 1 });

    // 轴标题（纵轴旋转 90°）
    add({
      op: 'text', x: plot.x + plot.w, y: plot.y + plot.h + 36,
      text: view.kind === 'td' ? '干球温度 t (℃)' : '含湿量 d (g/kg)',
      size: 11, color: THEME.title, align: 'right', weight: 600
    });
    add({
      op: 'text', x: 15, y: plot.y + plot.h / 2, rotate: -Math.PI / 2,
      text: view.kind === 'td' ? '含湿量 d (g/kg)' : '比焓 h (kJ/kg)',
      size: 11, color: THEME.title, align: 'center', weight: 600
    });

    /* ---------------- 水蒸气分压力标尺（仅 h–d 图） */
    if (showPv) {
      var bandY = plot.y - 26;
      add({
        op: 'line', x1: plot.x, y1: bandY, x2: plot.x + plot.w, y2: bandY,
        color: THEME.pv, width: 1
      });
      add({
        op: 'text', x: plot.x - 10, y: bandY + 4, text: 'p_v (kPa)',
        size: 10, color: THEME.pv, align: 'right'
      });
      [1, 2, 3, 4, 5].forEach(function (pv) {
        if (pv >= p) return;
        var d = P.dFromPv(pv, p) * 1000;
        if (d < m.x0 || d > m.x1) return;
        var px = m.X(d);
        add({ op: 'line', x1: px, y1: bandY - 5, x2: px, y2: bandY + 5, color: THEME.pv, width: 1 });
        add({
          op: 'text', x: px, y: bandY - 9, text: String(pv), size: 9,
          color: THEME.pv, align: 'center'
        });
      });
    }

    /* ---------------- 曲线族 */
    var tLo = view.kind === 'td' ? m.x0 : -10;
    var tHi = view.kind === 'td' ? m.x1 : 50;

    /** 把屏幕坐标折线裁剪后绘制 */
    function strokeScreen(pts, color, width, dash, alpha) {
      if (!pts || pts.length < 2) return;
      var segs = clipPolyline(pts, plot);
      segs.forEach(function (seg) {
        add({
          op: 'poly', pts: seg, color: color, width: width,
          dash: dash || null, alpha: alpha == null ? 1 : alpha
        });
      });
    }

    /** 把状态序列 [t,d] 投影为屏幕折线 */
    function toScreen(list) {
      return list.map(function (s) { return m.pt(s[0], s[1]); });
    }

    // 等比容线（次要，画在底层）
    if (view.showVolume) {
      for (var vv = 0.78; vv <= 1.001; vv += 0.02) {
        var vpts = [];
        for (var i = 0; i <= 120; i++) {
          var t = tLo + (tHi - tLo) * i / 120;
          var ds = P.dSat(t, p);
          var fv = function (dd) { return P.volume(t, dd, p) - vv; };
          if (!(fv(0) <= 0 && fv(ds) >= 0)) continue;
          var a = 0, b = ds;
          for (var k = 0; k < 40; k++) {
            var mid = (a + b) / 2;
            if (fv(mid) < 0) a = mid; else b = mid;
          }
          vpts.push([t, (a + b) / 2]);
        }
        strokeScreen(toScreen(vpts), THEME.gridStrong, 1, [3, 3], 0.9);
      }
    }

    // 等焓线（t–d 图中为斜线；h–d 图中与水平网格重合）
    if (view.kind === 'td') {
      for (var hv = 0; hv <= 160; hv += 20) {
        var hpts = [];
        for (var ti = 0; ti <= 120; ti++) {
          var tt = tLo + (tHi - tLo) * ti / 120;
          var dd = (hv - P.CP_A * tt) / (P.R0 + P.CP_V * tt);
          if (dd < 0 || dd > P.dSat(tt, p)) continue;
          hpts.push([tt, dd]);
        }
        strokeScreen(toScreen(hpts), THEME.enthalpy, 1, [5, 4], 1);
        if (hpts.length > 4) {
          var mid = hpts[Math.floor(hpts.length * 0.72)];
          var mp = m.pt(mid[0], mid[1]);
          label(mp[0] + 3, mp[1] - 4, 'h=' + hv, { size: 9, color: '#9b8ab0', halo: true });
        }
      }
    }

    // 等温线
    var stepT = (m.x1 - m.x0) > 60 ? 10 : 5;
    for (var t0 = Math.ceil(-10 / stepT) * stepT; t0 <= 55; t0 += stepT) {
      var scr = toScreen(sampleIsotherm(t0, p));
      strokeScreen(scr, THEME.iso, 1.1, null, 1);
      if (t0 % 10 !== 0) continue;
      if (view.kind === 'hd') {
        var base = m.pt(t0, 0);
        if (m.inPlot(base[0], base[1]) && base[0] < plot.x + plot.w - 30) {
          label(base[0] + 4, base[1] - 5, t0 + '℃', { size: 9.5, color: '#93a4bb', halo: true });
        }
      } else {
        var bx = m.X(t0);
        if (bx > plot.x + 8 && bx < plot.x + plot.w - 8) {
          label(bx, plot.y + 13, t0 + '℃', { size: 9.5, color: '#93a4bb', align: 'center', halo: true });
        }
      }
    }

    // 等相对湿度线（每 10% 一条，标注错位分布以免挤在一起）
    [10, 20, 30, 40, 50, 60, 70, 80, 90].forEach(function (rh) {
      var pts = toScreen(sampleRh(tLo, tHi, rh, p));
      strokeScreen(pts, THEME.rh, 1.3, null, 0.95);
      if (rh % 20 !== 0) return;
      var clipped = clipPolyline(pts, plot);
      if (!clipped.length) return;
      var seg = clipped[clipped.length - 1];
      var frac = 0.45 + (rh / 100) * 0.35;
      var end = seg[Math.min(seg.length - 1, Math.floor(seg.length * frac))];
      label(end[0] - 5, end[1] + 3, 'φ=' + rh + '%', {
        size: 9.5, color: '#6f8fb8', align: 'right', halo: true
      });
    });

    // 饱和线（图例中已有说明，图上不再重复标注，避免与状态点标签打架）
    strokeScreen(toScreen(sampleSaturation(m.dom, view.kind)), THEME.sat, 2.4, null, 1);

    /* ---------------- 预先为状态点标签预留位置，让过程标签主动避让 */
    var ptLabels = [];
    (view.points || []).forEach(function (pt) {
      if (pt.showLabel === false) return;
      var px = m.pt(pt.t, pt.d);
      var txt = (pt.name || '') + '  ' + num(pt.t, 1) + '℃/' + num(pt.d * 1000, 1) + 'g/kg';
      var cands = [
        [px[0] + 9, px[1] - 10, 'left'],
        [px[0] + 9, px[1] + 21, 'left'],
        [px[0] - 9, px[1] - 10, 'right'],
        [px[0] + 9, px[1] - 30, 'left']
      ];
      for (var ci = 0; ci < cands.length; ci++) {
        var bx = boxOf(cands[ci][0], cands[ci][1], txt, 10.5, cands[ci][2]);
        if (!overlaps(bx)) {
          labels.push(bx);
          ptLabels.push({ pt: pt, x: cands[ci][0], y: cands[ci][1],
                          align: cands[ci][2], box: bx, text: txt });
          break;
        }
      }
    });

    /* ---------------- 过程线 */
    (view.processes || []).forEach(function (pr) {
      var color = pr.color || '#2f7fd4';
      if (pr.guide && pr.guide.length > 1) {
        var gp = pr.guide.map(function (s) { return m.pt(s.t, s.d); });
        var gsegs = clipPolyline(gp, plot);
        gsegs.forEach(function (seg) {
          add({ op: 'poly', pts: seg, color: color, width: 1.4, dash: [4, 4], alpha: 0.65 });
        });
      }
      var path = (pr.path || []).map(function (s) { return m.pt(s.t, s.d); });
      if (path.length < 2) return;
      var segs = clipPolyline(path, plot);
      // 箭头只在终点位于绘图区内时绘制
      var endState = pr.path[pr.path.length - 1];
      var endPx = m.pt(endState.t, endState.d);
      segs.forEach(function (seg, idx) {
        add({ op: 'poly', pts: seg, color: color, width: 2.4, alpha: 1 });
        if (idx === segs.length - 1 && m.inPlot(endPx[0], endPx[1])) {
          var prev = m.pt(pr.path[pr.path.length - 2].t, pr.path[pr.path.length - 2].d);
          var ang = Math.atan2(endPx[1] - prev[1], endPx[0] - prev[0]);
          add({
            op: 'polygon',
            pts: arrowHead(endPx[0], endPx[1], ang, 9),
            fill: color
          });
        }
      });
      // 过程标签：沿过程线法向偏移，撞到别的标签就往反方向挪一次
      if (pr.label && path.length > 1) {
        var mx = (path[0][0] + endPx[0]) / 2, my = (path[0][1] + endPx[1]) / 2;
        var ang2 = Math.atan2(endPx[1] - path[0][1], endPx[0] - path[0][0]);
        var nx = -Math.sin(ang2), ny = Math.cos(ang2);
        var gap = 15;
        var align = (ang2 > Math.PI / 2 || ang2 < -Math.PI / 2) ? 'right' : 'left';
        var opt = { size: 10, color: color, weight: 600, align: align, halo: true };
        if (!label(mx + nx * gap, my + ny * gap, pr.label, opt)) {
          label(mx - nx * gap, my - ny * gap, pr.label, opt);
        }
      }
    });

    /* ---------------- 关键点标记（如机器露点 ADP） */
    (view.markers || []).forEach(function (mk) {
      if (!isFinite(mk.t) || !isFinite(mk.d)) return;
      var px = m.pt(mk.t, mk.d);
      if (!m.inPlot(px[0], px[1])) return;
      add({ op: 'circle', x: px[0], y: px[1], r: 3.2, stroke: '#1e6fd9', width: 1.5 });
      add({
        op: 'text', x: px[0] + 7, y: px[1] + 14, text: mk.label || 'ADP',
        size: 9, color: '#1e6fd9', weight: 600
      });
    });

    /* ---------------- 状态点 */
    (view.points || []).forEach(function (pt) {
      var px = m.pt(pt.t, pt.d);
      add({ op: 'circle', x: px[0], y: px[1], r: pt.selected ? 7.5 : 5.5, fill: pt.color, stroke: '#fff', width: 2 });
      if (pt.selected) {
        add({ op: 'circle', x: px[0], y: px[1], r: 12, stroke: pt.color, width: 1.4, dash: [3, 3] });
      }
      var lab = null;
      for (var li = 0; li < ptLabels.length; li++) {
        if (ptLabels[li].pt === pt) { lab = ptLabels[li]; break; }
      }
      if (lab) {
        add({ op: 'rect', x: lab.box.x, y: lab.box.y, w: lab.box.w, h: lab.box.h, fill: 'rgba(255,255,255,0.86)' });
        add({
          op: 'text', x: lab.x, y: lab.y, text: lab.text, size: 10.5,
          color: '#1f2937', weight: 600, align: lab.align
        });
      }
    });

    /* ---------------- 十字光标 */
    if (view.crosshair && m.inPlot(view.crosshair.x, view.crosshair.y)) {
      var cx = view.crosshair.x, cy = view.crosshair.y;
      add({ op: 'line', x1: plot.x, y1: cy, x2: plot.x + plot.w, y2: cy, color: THEME.cross, width: 1, dash: [4, 4], alpha: 0.8 });
      add({ op: 'line', x1: cx, y1: plot.y, x2: cx, y2: plot.y + plot.h, color: THEME.cross, width: 1, dash: [4, 4], alpha: 0.8 });
      add({ op: 'circle', x: cx, y: cy, r: 3.5, fill: 'none', stroke: THEME.cross, width: 1.2 });
    }

    return { w: m.w, h: m.h, plot: plot, dom: m.dom, kind: view.kind, prims: prims, metrics: null };
  }

  function arrowHead(x, y, ang, size) {
    var a1 = ang + Math.PI * 0.82, a2 = ang - Math.PI * 0.82;
    return [
      [x, y],
      [x + Math.cos(a1) * size, y + Math.sin(a1) * size],
      [x + Math.cos(a2) * size, y + Math.sin(a2) * size]
    ];
  }

  /* ------------------------------------------------------------ Canvas 绘制 */

  function paint(ctx, scene) {
    ctx.save();
    ctx.clearRect(0, 0, scene.w, scene.h);
    ctx.fillStyle = THEME.bg;
    ctx.fillRect(0, 0, scene.w, scene.h);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    scene.prims.forEach(function (o) {
      ctx.save();
      if (o.alpha != null) ctx.globalAlpha = o.alpha;
      switch (o.op) {
        case 'rect':
          if (o.fill) { ctx.fillStyle = o.fill; ctx.fillRect(o.x, o.y, o.w, o.h); }
          if (o.stroke) {
            ctx.strokeStyle = o.stroke; ctx.lineWidth = o.width || 1;
            ctx.strokeRect(o.x + 0.5, o.y + 0.5, o.w - 1, o.h - 1);
          }
          break;
        case 'line':
          ctx.beginPath();
          ctx.strokeStyle = o.color || '#000';
          ctx.lineWidth = o.width || 1;
          if (o.dash) ctx.setLineDash(o.dash);
          ctx.moveTo(o.x1, o.y1);
          ctx.lineTo(o.x2, o.y2);
          ctx.stroke();
          break;
        case 'poly':
          if (!o.pts || o.pts.length < 2) break;
          ctx.beginPath();
          ctx.strokeStyle = o.color || '#000';
          ctx.lineWidth = o.width || 1;
          if (o.dash) ctx.setLineDash(o.dash);
          ctx.moveTo(o.pts[0][0], o.pts[0][1]);
          for (var i = 1; i < o.pts.length; i++) ctx.lineTo(o.pts[i][0], o.pts[i][1]);
          ctx.stroke();
          break;
        case 'polygon':
          ctx.beginPath();
          ctx.moveTo(o.pts[0][0], o.pts[0][1]);
          for (var j = 1; j < o.pts.length; j++) ctx.lineTo(o.pts[j][0], o.pts[j][1]);
          ctx.closePath();
          ctx.fillStyle = o.fill || '#000';
          ctx.fill();
          break;
        case 'circle':
          ctx.beginPath();
          ctx.arc(o.x, o.y, o.r, 0, Math.PI * 2);
          if (o.fill && o.fill !== 'none') { ctx.fillStyle = o.fill; ctx.fill(); }
          if (o.stroke) {
            ctx.strokeStyle = o.stroke;
            ctx.lineWidth = o.width || 1;
            if (o.dash) ctx.setLineDash(o.dash);
            ctx.stroke();
          }
          break;
        case 'text':
          ctx.fillStyle = o.color || '#000';
          ctx.font = (o.weight || 400) + ' ' + o.size + 'px ' + FONT;
          if (o.rotate) {
            ctx.translate(o.x, o.y);
            ctx.rotate(o.rotate);
            ctx.textAlign = o.align || 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(o.text, 0, 0);
          } else {
            ctx.textAlign = o.align || 'left';
            ctx.textBaseline = o.baseline || 'alphabetic';
            ctx.fillText(o.text, o.x, o.y);
          }
          break;
      }
      ctx.restore();
    });
    ctx.restore();
  }

  /* ------------------------------------------------------------ 交互反算 */

  /** 屏幕坐标 → 状态 {t, d} */
  function screenToState(view, x, y) {
    var m = metrics(view);
    if (view.kind === 'td') {
      var t = m.Xinv(x);
      var d = m.Yinv(y) / 1000;
      return { t: t, d: d };
    }
    var dd = m.Xinv(x) / 1000;
    var hh = m.Yinv(y);
    var tt = (hh - P.R0 * dd) / (P.CP_A + P.CP_V * dd);
    return { t: tt, d: dd };
  }

  /** 在屏幕坐标中寻找最近的状态点 */
  function pick(view, x, y, radius) {
    var m = metrics(view);
    radius = radius || 14;
    var best = null, bestD = radius * radius;
    (view.points || []).forEach(function (pt) {
      var px = m.pt(pt.t, pt.d);
      var dx = px[0] - x, dy = px[1] - y;
      var dist = dx * dx + dy * dy;
      if (dist < bestD) { bestD = dist; best = pt; }
    });
    return best;
  }

  return {
    THEME: THEME,
    metrics: metrics,
    buildScene: buildScene,
    paint: paint,
    screenToState: screenToState,
    pick: pick,
    clipPolyline: clipPolyline,
    computeDomain: computeDomain
  };
});
