/*!
 * app.js — 界面与交互
 * ---------------------------------------------------------------
 * 数据流：
 *   状态点(t,d) ──► 过程计算 ──► 派生状态点(t,d)
 *   pressure 改变 ──► 全部过程重算 ──► 重绘
 * 所有数值一律经 psychro.js 计算，界面只做展示与输入校验。
 */
(function () {
  'use strict';

  var P = window.Psychro;
  var Pr = window.Processes;
  var C = window.Chart;

  var PALETTE = ['#e8563f', '#2f7fd4', '#8b5cc4', '#0f9f6e', '#c47f17', '#0f766e', '#b5326b', '#475569'];

  var state = {
    kind: 'hd',
    pressure: 101.325,
    points: [],
    processes: [],
    selected: null,       // { type:'point'|'process', id }
    creating: false,
    newType: 'heating',
    crosshair: null,
    domain: null,
    showPv: true,
    seq: 1,
    proSeq: 1
  };

  var canvas, ctx, wrap;
  var viewW = 800, viewH = 520, dpr = 1;
  var drag = null;      // { id, moved }
  var clickStart = null;
  var pendingAdd = null;
  var rafPending = false;

  var dom = {};

  /* ================================================================ 工具 */

  function h(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null) return;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k === 'html') e.innerHTML = v;
        else if (k.indexOf('on') === 0) e.addEventListener(k.slice(2), v);
        else if (k === 'value') e.value = v;
        else if (k === 'style') e.setAttribute('style', v);
        else e.setAttribute(k, v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var kid = arguments[i];
      if (kid == null || kid === false) continue;
      if (Array.isArray(kid)) {
        kid.forEach(function (k2) { if (k2 != null) e.appendChild(k2); });
      } else if (typeof kid === 'string') {
        e.appendChild(document.createTextNode(kid));
      } else {
        e.appendChild(kid);
      }
    }
    return e;
  }

  function fmt(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    var s = Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(digits == null ? 1 : digits);
    return s;
  }

  function pointById(id) {
    for (var i = 0; i < state.points.length; i++) if (state.points[i].id === id) return state.points[i];
    return null;
  }
  function processById(id) {
    for (var i = 0; i < state.processes.length; i++) if (state.processes[i].id === id) return state.processes[i];
    return null;
  }
  function selectedPoint() {
    return state.selected && state.selected.type === 'point' ? pointById(state.selected.id) : null;
  }
  function selectedProcess() {
    return state.selected && state.selected.type === 'process' ? processById(state.selected.id) : null;
  }
  function stateOf(pt) {
    if (!pt) return null;
    return P.stateAt(pt.t, pt.d, state.pressure).state;
  }
  function nextColor() {
    return PALETTE[(state.points.length + state.processes.length) % PALETTE.length];
  }
  function nextPointName() {
    var max = 0;
    state.points.forEach(function (p) {
      var m = /^P(\d+)$/.exec(p.name || '');
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'P' + (max + 1);
  }
  function setStatus(msg, kind) {
    dom.statusMsg.textContent = msg || '';
    dom.statusMsg.className = 'status-msg' + (kind ? ' ' + kind : '');
  }

  /** 只更新列表中某一行的摘要文字（拖拽时避免整表重建） */
  function updatePointRow(pt) {
    if (!dom.pointList) return;
    var li = dom.pointList.querySelector('[data-id="' + pt.id + '"]');
    if (!li) return;
    var sub = li.querySelector('.sub');
    if (!sub) return;
    var s = stateOf(pt);
    sub.textContent = s
      ? fmt(pt.t, 1) + ' ℃ · ' + fmt(s.rh, 0) + '% · ' + fmt(pt.d * 1000, 2) + ' g/kg'
      : '';
  }

  /* ================================================================ 模型 */

  function addPoint(t, d, opt) {
    opt = opt || {};
    var r = P.stateAt(t, d, state.pressure);
    var pt = {
      id: 'P' + (state.seq++),
      name: opt.name || nextPointName(),
      color: opt.color || PALETTE[state.points.length % PALETTE.length],
      t: r.state.t,
      d: r.state.d,
      derived: opt.derived || null,
      pair: opt.pair || ['t', 'rh']
    };
    state.points.push(pt);
    return pt;
  }

  function addProcess(type, fromId, params, otherId) {
    var def = Pr.get(type);
    var to = addPoint(0, 0.001, {
      name: def.targetName || def.name,
      color: PALETTE[(state.points.length + state.processes.length + 1) % PALETTE.length]
    });
    var pr = {
      id: 'X' + (state.proSeq++),
      type: type,
      fromId: fromId,
      otherId: otherId || null,
      toId: to.id,
      params: params || def.defaults(stateOf(pointById(fromId)), state.pressure),
      result: null
    };
    to.derived = pr.id;
    state.processes.push(pr);
    return pr;
  }

  function removePointCascade(id) {
    var doomedPoints = new Set([id]);
    var doomedPros = new Set();
    var guard = 0;
    var changed = true;
    while (changed && guard++ < 50) {
      changed = false;
      state.processes.forEach(function (pr) {
        if (doomedPros.has(pr.id)) return;
        if (doomedPoints.has(pr.fromId) || (pr.otherId && doomedPoints.has(pr.otherId))) {
          doomedPros.add(pr.id);
          doomedPoints.add(pr.toId);
          changed = true;
        }
      });
    }
    state.processes = state.processes.filter(function (pr) { return !doomedPros.has(pr.id); });
    state.points = state.points.filter(function (p) { return !doomedPoints.has(p.id); });
    if (state.selected && ((state.selected.type === 'point' && doomedPoints.has(state.selected.id)) ||
        (state.selected.type === 'process' && doomedPros.has(state.selected.id)))) {
      state.selected = null;
    }
  }

  /* ================================================================ 计算 */

  function recompute() {
    var failed = 0;
    state.processes.forEach(function (pr) {
      var from = pointById(pr.fromId);
      var fromState = stateOf(from);
      if (!fromState) {
        pr.result = { ok: false, error: '起点状态已不存在' };
        failed++;
        return;
      }
      var otherState = pr.otherId ? stateOf(pointById(pr.otherId)) : null;
      var res;
      try {
        res = Pr.get(pr.type).compute(fromState, pr.params, state.pressure, otherState);
      } catch (err) {
        res = { ok: false, error: '计算异常：' + err.message };
      }
      pr.result = res;
      if (!res.ok) failed++;
      var to = pointById(pr.toId);
      if (to) {
        if (res.ok) { to.t = res.to.t; to.d = res.to.d; }
        to.invalid = !res.ok;
      }
    });
    return failed;
  }

  /* ================================================================ 绘制 */

  function currentView() {
    return {
      kind: state.kind,
      width: viewW,
      height: viewH,
      pressure: state.pressure,
      domain: state.domain || undefined,
      showPvScale: state.showPv,
      crosshair: state.crosshair,
      points: state.points.map(function (p) {
        return {
          id: p.id, name: p.name, color: p.color, t: p.t, d: p.d,
          selected: !!(state.selected && state.selected.type === 'point' && state.selected.id === p.id),
          showLabel: true
        };
      }),
      processes: state.processes.filter(function (pr) {
        return pr.result && pr.result.ok;
      }).map(function (pr) {
        var def = Pr.get(pr.type);
        return {
          id: pr.id,
          color: def.color,
          label: prLabel(pr),
          path: pr.result.path,
          guide: pr.result.guide
        };
      }),
      markers: state.processes.filter(function (pr) {
        return pr.result && pr.result.ok && pr.result.marker;
      }).map(function (pr) {
        return pr.result.marker;
      })
    };
  }

  function prLabel(pr) {
    var def = Pr.get(pr.type);
    var badge = pr.result && pr.result.ok ? pr.result.badge : '';
    return def.short + (badge ? '  ' + badge : '');
  }

  function paintNow() {
    if (!ctx) return;
    var scene = C.buildScene(currentView());
    C.paint(ctx, scene);
  }

  function draw() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () {
      rafPending = false;
      paintNow();
    });
  }

  function resize() {
    if (!canvas) return;
    var rect = wrap.getBoundingClientRect();
    viewW = Math.max(320, Math.floor(rect.width));
    viewH = Math.max(260, Math.floor(rect.height));
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(viewW * dpr);
    canvas.height = Math.round(viewH * dpr);
    canvas.style.width = viewW + 'px';
    canvas.style.height = viewH + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintNow();
  }

  /* ================================================================ 列表 */

  function renderLists() {
    dom.pointList.innerHTML = '';
    state.points.forEach(function (p) {
      var s = stateOf(p);
      var sub = s ? fmt(p.t, 1) + ' ℃ · ' + fmt(s.rh, 0) + '% · ' + fmt(p.d * 1000, 2) + ' g/kg' : '';
      var li = h('li', {
        class: 'item' + (p.derived ? ' derived' : '') + (p.invalid ? ' err' : '') +
          (state.selected && state.selected.type === 'point' && state.selected.id === p.id ? ' on' : ''),
        'data-id': p.id,
        onclick: function () { select('point', p.id); }
      },
        h('span', { class: 'dot', style: 'background:' + p.color }),
        h('div', { class: 'body' },
          h('div', { class: 'name', text: p.name }),
          h('div', { class: 'sub', text: p.invalid ? '过程计算失败' : sub })
        )
      );
      dom.pointList.appendChild(li);
    });
    if (!state.points.length) {
      dom.pointList.appendChild(h('li', { class: 'empty', style: 'padding:10px 6px;font-size:11px;color:#94a3b8', text: '暂无状态点' }));
    }

    dom.processList.innerHTML = '';
    state.processes.forEach(function (pr) {
      var from = pointById(pr.fromId), to = pointById(pr.toId);
      var def = Pr.get(pr.type);
      var ok = pr.result && pr.result.ok;
      var li = h('li', {
        class: 'item' + (ok ? '' : ' err') +
          (state.selected && state.selected.type === 'process' && state.selected.id === pr.id ? ' on' : ''),
        'data-id': pr.id,
        onclick: function () { select('process', pr.id); }
      },
        h('span', { class: 'dot', style: 'background:' + def.color }),
        h('div', { class: 'body' },
          h('div', { class: 'name', text: def.name }),
          h('div', { class: 'sub', text: (from ? from.name : '?') + ' → ' + (to ? to.name : '?') + (ok ? '' : ' · 计算失败') })
        )
      );
      dom.processList.appendChild(li);
    });
    if (!state.processes.length) {
      dom.processList.appendChild(h('li', { class: 'empty', style: 'padding:10px 6px;font-size:11px;color:#94a3b8', text: '暂无处理过程' }));
    }
  }

  /* ================================================================ 检查器 */

  function renderInspector() {
    var box = dom.inspector;
    box.innerHTML = '';

    var pt = selectedPoint(), pr = selectedProcess();
    if (pt) box.appendChild(pointCard(pt));
    else if (pr) box.appendChild(processCard(pr));
    else if (state.creating) box.appendChild(newProcessCard());
    else box.appendChild(emptyCard());
  }

  function emptyCard() {
    return h('div', { class: 'card' },
      h('div', { class: 'card-body' },
        h('div', { class: 'empty' },
          h('b', {}, '开始使用'),
          h('div', {}, '在图表上单击可添加状态点，'),
          h('div', {}, '或在左侧「空气处理过程」中新建一个过程。'),
          h('div', { style: 'margin-top:10px' },
            h('button', { class: 'btn ghost block', onclick: loadDemo }, '载入示例工况'))
        )
      )
    );
  }

  function paramTable(s) {
    var rows = [
      ['干球温度 t', fmt(s.t, 2), '℃'],
      ['湿球温度 t_wb', fmt(s.twb, 2), '℃'],
      ['露点温度 t_dp', fmt(s.tdp, 2), '℃'],
      ['相对湿度 φ', fmt(s.rh, 1), '%'],
      ['含湿量 d', fmt(s.d * 1000, 2), 'g/kg'],
      ['比焓 h', fmt(s.h, 2), 'kJ/kg'],
      ['比容 v', fmt(s.v, 4), 'm³/kg'],
      ['水蒸气分压力', fmt(s.pv * 1000, 0), 'Pa'],
      ['饱和含湿量 d_s', fmt(s.ds * 1000, 2), 'g/kg']
    ];
    var tb = h('table', { class: 'params' });
    rows.forEach(function (r) {
      tb.appendChild(h('tr', {},
        h('td', { text: r[0] }),
        h('td', {}, String(r[1]), h('span', { class: 'u', text: r[2] }))
      ));
    });
    return tb;
  }

  function pointCard(pt) {
    var s = stateOf(pt);
    var card = h('div', { class: 'card' });

    var nameInput = h('input', {
      class: 'name', value: pt.name, 'aria-label': '状态点名称',
      onchange: function () {
        pt.name = this.value.trim() || pt.name;
        renderLists(); draw();
        setStatus('已重命名');
      }
    });

    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'chip', style: 'background:' + pt.color }),
      nameInput,
      h('button', {
        class: 'icon-btn', title: '删除该状态点', onclick: function () {
          removePointCascade(pt.id);
          recompute(); renderAll();
          setStatus('已删除状态点 ' + pt.name);
        }
      }, '✕')
    ));

    var body = h('div', { class: 'card-body' });

    if (pt.derived) {
      var pr = processById(pt.derived);
      body.appendChild(h('div', { class: 'hint-line' },
        '该点由过程 ', h('b', { text: pr ? Pr.get(pr.type).name : '—' }), ' 自动计算，不能直接修改。',
        h('br'), h('span', { class: 'tag', text: '派生状态点' })
      ));
      if (pr) {
        body.appendChild(h('button', {
          class: 'btn ghost block', onclick: function () { select('process', pr.id); }
        }, '编辑该过程'));
      }
    } else {
      body.appendChild(h('div', { class: 'section-title', text: '确定状态点 · 任选两个参数' }));
      body.appendChild(pairEditor(pt));
      body.appendChild(h('div', { class: 'error-line', id: 'pairErr' }));
    }

    body.appendChild(h('div', { class: 'section-title', text: '全部参数' }));
    body.appendChild(paramTable(s));

    var tags = h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:8px' });
    if (s.rh >= 99.95) tags.appendChild(h('span', { class: 'tag warn', text: '饱和状态' }));
    else if (s.rh >= 90) tags.appendChild(h('span', { class: 'tag', text: '接近饱和' }));
    tags.appendChild(h('span', { class: 'tag', text: 'B = ' + fmt(state.pressure, 3) + ' kPa' }));
    body.appendChild(tags);

    card.appendChild(body);
    return card;
  }

  function pairEditor(pt) {
    var A = pt.pair[0], B = pt.pair[1];
    var s = stateOf(pt);
    var wrapEl = h('div', { class: 'pair' });

    function paramSelect(which) {
      var sel = h('select', {
        onchange: function () {
          pt.pair[which] = this.value;
          renderInspector();
          draw();
        }
      });
      P.PARAMS.forEach(function (pm) {
        if (pm.key === pt.pair[1 - which]) return;
        sel.appendChild(h('option', { value: pm.key, text: pm.symbol + ' ' + pm.name, selected: pm.key === pt.pair[which] ? 'selected' : null }));
      });
      sel.value = pt.pair[which];
      return sel;
    }

    function paramRow(which) {
      var key = pt.pair[which];
      var meta = P.PARAM_MAP[key];
      var input = h('input', {
        type: 'number', step: 'any', value: fmt(P.paramValue(key, s), meta.digits),
        'aria-label': meta.name,
        onchange: applyPair
      });
      return h('div', { class: 'pair-row' }, paramSelect(which), input, h('span', { class: 'unit', text: meta.unit }));
    }

    function applyPair() {
      var inputs = wrapEl.querySelectorAll('input');
      var spec = {};
      spec[pt.pair[0]] = Number(inputs[0].value);
      spec[pt.pair[1]] = Number(inputs[1].value);
      var res = P.stateFrom(spec, state.pressure);
      var err = document.getElementById('pairErr');
      if (!res.ok) {
        if (err) err.textContent = res.error;
        return;
      }
      pt.t = res.state.t;
      pt.d = res.state.d;
      recompute();
      renderAll();
      if (res.warning) setStatus(res.warning, 'warn');
      else setStatus('状态点已更新');
    }

    wrapEl.appendChild(paramRow(0));
    wrapEl.appendChild(paramRow(1));
    return wrapEl;
  }

  function processCard(pr) {
    var def = Pr.get(pr.type);
    var from = pointById(pr.fromId);
    var to = pointById(pr.toId);
    var card = h('div', { class: 'card' });

    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'chip', style: 'background:' + def.color }),
      h('span', { style: 'flex:1;font-weight:600', text: def.name }),
      h('span', { class: 'badge', text: (from ? from.name : '?') + ' → ' + (to ? to.name : '?') }),
      h('button', {
        class: 'icon-btn', title: '删除该过程', onclick: function () {
          var pid = pr.id;
          state.processes = state.processes.filter(function (x) { return x.id !== pid; });
          state.points = state.points.filter(function (p) { return p.derived !== pid; });
          state.selected = null;
          recompute(); renderAll();
          setStatus('已删除过程');
        }
      }, '✕')
    ));

    var body = h('div', { class: 'card-body' });
    body.appendChild(h('div', { class: 'hint-line', text: def.desc }));

    var fields = h('div');
    if (pr.type === 'mix') {
      var sel = h('select', {
        onchange: function () {
          pr.otherId = this.value;
          recompute(); renderAll();
        }
      });
      state.points.forEach(function (p) {
        if (p.id === pr.fromId) return;
        sel.appendChild(h('option', { value: p.id, text: p.id + ' ' + p.name }));
      });
      if (pr.otherId) sel.value = pr.otherId;
      fields.appendChild(h('div', { class: 'field' },
        h('label', { text: '第二股空气（回风）' }),
        h('div', { class: 'ctl' }, sel)
      ));
    }

    def.fields.forEach(function (f) {
      var input = h('input', {
        type: 'number', step: 'any', value: pr.params[f.key],
        'aria-label': f.label,
        oninput: function () {
          var v = Number(this.value);
          if (!isFinite(v)) return;
          pr.params[f.key] = v;
          recompute();
          refreshResults();
          renderLists();
          draw();
        }
      });
      fields.appendChild(h('div', { class: 'field' },
        h('label', { text: f.label }),
        h('div', { class: 'ctl' }, input, h('span', { class: 'unit', text: f.unit }))
      ));
    });
    body.appendChild(fields);

    var results = h('div', { class: 'results' });
    body.appendChild(results);

    function refreshResults() {
      results.innerHTML = '';
      if (!pr.result || !pr.result.ok) {
        results.appendChild(h('div', { class: 'error-line', text: pr.result ? pr.result.error : '尚未计算' }));
        return;
      }
      pr.result.metrics.forEach(function (m) {
        var val = String(m.value);
        var node = h('span', {},
          h('b', {}, val, h('span', { class: 'u', text: m.unit || '' })));
        if (m.delta != null) {
          var d = Number(m.delta);
          node.appendChild(h('span', {
            class: 'delta ' + (d > 0 ? 'up' : 'down'),
            text: (d > 0 ? '+' : '') + d
          }));
        }
        results.appendChild(h('div', { class: 'result-row' },
          h('span', { text: m.label }), node));
      });
    }
    refreshResults();

    card.appendChild(body);
    return card;
  }

  function newProcessCard() {
    var card = h('div', { class: 'card' });
    card.appendChild(h('div', { class: 'card-head' },
      h('span', { style: 'flex:1;font-weight:600', text: '新建空气处理过程' }),
      h('button', {
        class: 'icon-btn', title: '取消', onclick: function () {
          state.creating = false; renderInspector();
        }
      }, '✕')
    ));
    var body = h('div', { class: 'card-body' });

    if (!state.points.length) {
      body.appendChild(h('div', { class: 'empty', text: '请先在图表上添加至少一个状态点' }));
      card.appendChild(body);
      return card;
    }

    var typeSel = h('select', {
      onchange: function () { state.newType = this.value; renderInspector(); }
    });
    Pr.list().forEach(function (t) {
      typeSel.appendChild(h('option', { value: t.key, text: t.name, selected: t.key === state.newType ? 'selected' : null }));
    });
    typeSel.value = state.newType;

    body.appendChild(h('div', { class: 'field' },
      h('label', { text: '过程类型' }), h('div', { class: 'ctl' }, typeSel)));

    var def = Pr.get(state.newType);

    var fromSel = h('select', {}, );
    state.points.forEach(function (p) {
      fromSel.appendChild(h('option', { value: p.id, text: p.id + ' ' + p.name }));
    });
    body.appendChild(h('div', { class: 'field' },
      h('label', { text: '起点状态' }), h('div', { class: 'ctl' }, fromSel)));

    var otherSel = null;
    if (state.newType === 'mix') {
      otherSel = h('select');
      state.points.forEach(function (p) {
        otherSel.appendChild(h('option', { value: p.id, text: p.id + ' ' + p.name }));
      });
      if (state.points.length > 1) otherSel.value = state.points[1].id;
      body.appendChild(h('div', { class: 'field' },
        h('label', { text: '第二股空气' }), h('div', { class: 'ctl' }, otherSel)));
    }

    var defs = def.defaults(stateOf(pointById(fromSel.value)), state.pressure);
    var inputs = {};
    def.fields.forEach(function (f) {
      var inp = h('input', { type: 'number', step: 'any', value: defs[f.key] });
      inputs[f.key] = inp;
      body.appendChild(h('div', { class: 'field' },
        h('label', { text: f.label }),
        h('div', { class: 'ctl' }, inp, h('span', { class: 'unit', text: f.unit }))
      ));
    });

    fromSel.addEventListener('change', function () {
      var d2 = def.defaults(stateOf(pointById(fromSel.value)), state.pressure);
      Object.keys(inputs).forEach(function (k) { inputs[k].value = d2[k]; });
    });

    body.appendChild(h('button', {
      class: 'btn primary block',
      onclick: function () {
        var params = {};
        Object.keys(inputs).forEach(function (k) { params[k] = Number(inputs[k].value); });
        if (state.newType === 'mix' && otherSel && otherSel.value === fromSel.value) {
          setStatus('两股空气不能是同一个状态点', 'err');
          return;
        }
        var pr = addProcess(state.newType, fromSel.value, params, otherSel ? otherSel.value : null);
        recompute();
        state.creating = false;
        state.selected = { type: 'process', id: pr.id };
        renderAll();
        setStatus('已创建过程：' + Pr.get(pr.type).name);
      }
    }, '创建过程'));

    card.appendChild(body);
    return card;
  }

  /* ================================================================ 交互 */

  function select(type, id) {
    state.selected = { type: type, id: id };
    state.creating = false;
    renderLists();
    renderInspector();
    draw();
  }

  function canvasPos(evt) {
    var rect = canvas.getBoundingClientRect();
    return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
  }

  function onDown(e) {
    if (e.button !== 0) return;
    var pos = canvasPos(e);
    var view = currentView();
    var hit = C.pick(view, pos.x, pos.y, 14);
    clickStart = { x: pos.x, y: pos.y, moved: false };
    if (hit) {
      select('point', hit.id);
      if (!hit.derived) drag = { id: hit.id };
      canvas.style.cursor = 'grabbing';
    }
  }

  function onMove(e) {
    var pos = canvasPos(e);
    var view = currentView();

    if (clickStart && (Math.abs(pos.x - clickStart.x) > 3 || Math.abs(pos.y - clickStart.y) > 3)) {
      clickStart.moved = true;
    }

    if (drag) {
      var st = C.screenToState(view, pos.x, pos.y);
      var pt = pointById(drag.id);
      if (pt) {
        var r = P.stateAt(st.t, st.d, state.pressure);
        pt.t = r.state.t;
        pt.d = r.state.d;
        recompute();
        updatePointRow(pt);          // 只刷新该行文字，避免整表重建
        draw();
        if (r.snapped) setStatus('已吸附到饱和线（该处为过饱和区）', 'warn');
      }
      return;
    }

    // 悬停在状态点上时给出可抓取的指针
    var over = C.pick(view, pos.x, pos.y, 14);
    canvas.style.cursor = over ? 'grab' : 'crosshair';

    // 十字光标读数
    var m = C.metrics(view);
    if (pos.x >= m.plot.x && pos.x <= m.plot.x + m.plot.w &&
        pos.y >= m.plot.y && pos.y <= m.plot.y + m.plot.h) {
      var s = C.screenToState(view, pos.x, pos.y);
      var r2 = P.stateAt(s.t, s.d, state.pressure);
      state.crosshair = { x: pos.x, y: pos.y };
      dom.cursorInfo.innerHTML = 't = <b>' + fmt(r2.state.t, 2) + '</b> ℃　' +
        'd = <b>' + fmt(r2.state.d * 1000, 2) + '</b> g/kg　' +
        'φ = <b>' + fmt(r2.state.rh, 1) + '</b> %　' +
        'h = <b>' + fmt(r2.state.h, 2) + '</b> kJ/kg';
      draw();
    } else if (state.crosshair) {
      state.crosshair = null;
      draw();
    }
  }

  function onUp(e) {
    if (drag) {
      drag = null;
      canvas.style.cursor = 'crosshair';
      renderInspector();
      return;
    }
    if (clickStart && !clickStart.moved) {
      var pos = canvasPos(e);
      var view = currentView();
      var m = C.metrics(view);
      if (pos.x > m.plot.x && pos.x < m.plot.x + m.plot.w &&
          pos.y > m.plot.y && pos.y < m.plot.y + m.plot.h) {
        // 延迟落点：若随后发生双击（复位视图），则取消本次添加
        if (pendingAdd) clearTimeout(pendingAdd);
        pendingAdd = setTimeout(function () {
          pendingAdd = null;
          var st = C.screenToState(currentView(), pos.x, pos.y);
          var r = P.stateAt(st.t, st.d, state.pressure);
          var pt = addPoint(r.state.t, r.state.d, {});
          recompute();
          state.selected = { type: 'point', id: pt.id };
          renderAll();
          if (r.snapped) setStatus('该位置在过饱和区，已吸附到饱和线', 'warn');
          else setStatus('已添加状态点 ' + pt.name);
        }, 240);
      }
    }
    clickStart = null;
  }

  function onWheel(e) {
    e.preventDefault();
    var pos = canvasPos(e);
    var view = currentView();
    var m = C.metrics(view);
    if (pos.x < m.plot.x || pos.x > m.plot.x + m.plot.w) return;
    var factor = e.deltaY < 0 ? 0.86 : 1.16;
    var cx = m.Xinv(pos.x), cy = m.Yinv(pos.y);
    var dom = state.domain || m.dom;
    // 以当前实际显示域为基准缩放
    var nx0 = cx - (cx - dom.x0) * factor;
    var nx1 = cx + (dom.x1 - cx) * factor;
    var ny0 = cy - (cy - dom.y0) * factor;
    var ny1 = cy + (dom.y1 - cy) * factor;
    if (nx1 - nx0 < 5 || ny1 - ny0 < 5) return;
    state.domain = { x0: nx0, x1: nx1, y0: ny0, y1: ny1 };
    draw();
  }

  function onDblClick() {
    if (pendingAdd) { clearTimeout(pendingAdd); pendingAdd = null; }
    state.domain = null;
    draw();
    setStatus('已恢复自动视图');
  }

  function onExport() {
    paintNow();
    var url = canvas.toDataURL('image/png');
    var d = new Date();
    var stamp = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2) +
      '-' + ('0' + d.getHours()).slice(-2) + ('0' + d.getMinutes()).slice(-2);
    var a = document.createElement('a');
    a.href = url;
    a.download = '焓湿图-' + (state.kind === 'hd' ? 'h-d' : 't-d') + '-' + stamp + '.png';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setStatus('图表已导出为 PNG');
  }

  /* ================================================================ 整体渲染 */

  function renderAll() {
    renderLists();
    try {
      renderInspector();
    } catch (err) {
      showFatal('检查器渲染失败：' + err.message);
      throw err;
    }
    draw();
    var failed = state.processes.filter(function (pr) { return !pr.result || !pr.result.ok; }).length;
    if (failed) setStatus(failed + ' 个过程计算失败，请检查参数', 'err');
  }

  /* ================================================================ 示例 */

  function loadDemo() {
    state.points = [];
    state.processes = [];
    state.selected = null;
    state.domain = null;
    state.creating = false;
    state.seq = 1;
    state.proSeq = 1;

    var p1 = addPoint(35, P.dFromRh(35, 60, state.pressure), { name: '夏季室外', color: PALETTE[0] });
    var p2 = addPoint(26, P.dFromRh(26, 55, state.pressure), { name: '室内设计', color: PALETTE[1] });
    p2.pair = ['t', 'rh'];

    var mix = addProcess('mix', p1.id, { ratio: 30 }, p2.id);
    var mixed = pointById(mix.toId);
    mixed.name = '混合点';

    var cool = addProcess('coolDehumid', mix.toId, { t2: 16, bf: 0.15, airflow: 1200 });
    pointById(cool.toId).name = '送风';

    recompute();
    state.selected = { type: 'point', id: mixed.id };
    renderAll();
    setStatus('已载入示例：新风 + 回风混合 → 表冷器冷却除湿 → 送风');
  }

  function clearAll() {
    state.points = [];
    state.processes = [];
    state.selected = null;
    state.creating = false;
    state.domain = null;
    state.seq = 1;
    state.proSeq = 1;
    renderAll();
    setStatus('已清空');
  }

  /* ================================================================ 启动 */

  function showFatal(msg) {
    var b = document.getElementById('fatalBanner');
    if (!b) {
      b = document.createElement('div');
      b.id = 'fatalBanner';
      b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;background:#b91c1c;color:#fff;' +
        'padding:8px 12px;font:12px/1.5 Consolas,monospace;z-index:9999;white-space:pre-wrap';
      document.body.appendChild(b);
    }
    b.textContent = 'JavaScript 错误：' + msg;
  }

  window.addEventListener('error', function (e) {
    var msg = String((e && e.message) || '');
    // ResizeObserver 的循环通知告警不影响功能，忽略
    if (/ResizeObserver loop/i.test(msg)) return;
    showFatal(msg + '  @' + String((e && e.filename) || '').split('/').pop() + ':' + ((e && e.lineno) || 0));
  });

  function init() {
    canvas = document.getElementById('canvas');
    wrap = canvas.parentElement;
    ctx = canvas.getContext('2d');

    dom.pointList = document.getElementById('pointList');
    dom.processList = document.getElementById('processList');
    dom.inspector = document.getElementById('inspector');
    dom.cursorInfo = document.getElementById('cursorInfo');
    dom.statusMsg = document.getElementById('statusMsg');

    // 坐标系切换
    document.querySelectorAll('#kindSwitch button').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('#kindSwitch button').forEach(function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        state.kind = b.dataset.kind;
        state.domain = null;
        try { history.replaceState(null, '', '#' + state.kind); } catch (e) { /* file:// 下忽略 */ }
        draw();
      });
    });

    // 支持 #td / #hd 直接打开指定坐标系
    var hashKind = (location.hash || '').replace('#', '');
    if (hashKind === 'td' || hashKind === 'hd') {
      state.kind = hashKind;
      document.querySelectorAll('#kindSwitch button').forEach(function (x) {
        x.classList.toggle('on', x.dataset.kind === hashKind);
      });
    }

    // 大气压力
    document.getElementById('pressure').addEventListener('change', function () {
      var v = Number(this.value);
      if (!isFinite(v) || v < 60 || v > 110) {
        setStatus('大气压力应在 60–110 kPa 之间', 'err');
        this.value = state.pressure;
        return;
      }
      state.pressure = v;
      recompute();
      renderAll();
      setStatus('已按 ' + fmt(v, 3) + ' kPa 重新计算');
    });

    document.getElementById('btnPng').addEventListener('click', onExport);
    document.getElementById('btnDemo').addEventListener('click', loadDemo);
    document.getElementById('btnClear').addEventListener('click', clearAll);

    document.getElementById('addPoint').addEventListener('click', function () {
      var view = currentView();
      var m = C.metrics(view);
      var s = C.screenToState(view, m.plot.x + m.plot.w * 0.5, m.plot.y + m.plot.h * 0.5);
      var r = P.stateAt(s.t, s.d, state.pressure);
      var pt = addPoint(r.state.t, r.state.d, {});
      state.selected = { type: 'point', id: pt.id };
      renderAll();
      setStatus('已在视图中心添加状态点 ' + pt.name);
    });

    document.getElementById('addProcess').addEventListener('click', function () {
      state.creating = true;
      state.selected = null;
      renderInspector();
    });

    canvas.addEventListener('mousedown', onDown);
    canvas.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);

    document.addEventListener('keydown', function (e) {
      var tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (state.selected) {
          e.preventDefault();
          if (state.selected.type === 'point') removePointCascade(state.selected.id);
          else {
            var pid = state.selected.id;
            state.processes = state.processes.filter(function (x) { return x.id !== pid; });
            state.points = state.points.filter(function (p) { return p.derived !== pid; });
          }
          state.selected = null;
          recompute();
          renderAll();
          setStatus('已删除选中对象');
        }
      } else if (e.key === 'Escape') {
        state.selected = null;
        state.creating = false;
        state.domain = null;
        renderAll();
      }
    });

    if (window.ResizeObserver) {
      new ResizeObserver(resize).observe(wrap);
    } else {
      window.addEventListener('resize', resize);
    }

    loadDemo();
    resize();
  }

  function boot() {
    try {
      init();
    } catch (err) {
      showFatal(err.message + '  @app.js init');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
