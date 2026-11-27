/*!
 * psychro.js — 湿空气状态参数计算内核
 * ---------------------------------------------------------------
 * 公式依据：ASHRAE Handbook—Fundamentals (2017), Chapter 1 Psychrometrics
 * 纯函数、零依赖，可在浏览器（window.Psychro）与 Node（require）中运行。
 *
 * 单位约定（内部一律使用 SI 基准值）：
 *   t   干球温度        ℃
 *   twb 湿球温度        ℃
 *   tdp 露点温度        ℃
 *   rh  相对湿度        %
 *   d   含湿量          kg/kg(干空气)   ← 注意：内部用 kg/kg，显示时 ×1000 得 g/kg
 *   h   比焓            kJ/kg(干空气)
 *   v   比容            m³/kg(干空气)
 *   pv  水蒸气分压力    kPa
 *   p   大气压力        kPa
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Psychro = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var CP_A = 1.006;        // 干空气定压比热 kJ/(kg·K)
  var CP_V = 1.86;         // 水蒸气定压比热 kJ/(kg·K)
  var R0 = 2501.0;         // 0 ℃ 汽化潜热 kJ/kg
  var R_A = 287.042;       // 干空气气体常数 J/(kg·K)
  var EPS = 0.621945;      // 水蒸气与干空气摩尔质量比
  var KELVIN = 273.15;
  var P_STD = 101.325;     // 标准大气压 kPa

  var LIMITS = {
    t: [-40, 60],
    d: [0, 60],            // g/kg
    p: [60, 110],
    rh: [0.01, 100]
  };

  /* ------------------------------------------------------------ 基础数学 */

  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
  function round(x, n) {
    var k = Math.pow(10, n == null ? 2 : n);
    return Math.round(x * k) / k;
  }
  function isNum(x) { return typeof x === 'number' && isFinite(x); }

  /** 二分法求根：f 在 [lo,hi] 上变号 */
  function bisect(f, lo, hi, tol, maxIter) {
    tol = tol || 1e-6;
    maxIter = maxIter || 200;
    var flo = f(lo), fhi = f(hi);
    if (!isFinite(flo) || !isFinite(fhi)) return NaN;
    if (flo === 0) return lo;
    if (fhi === 0) return hi;
    if (flo * fhi > 0) return NaN;
    for (var i = 0; i < maxIter; i++) {
      var mid = (lo + hi) / 2;
      var fm = f(mid);
      if (!isFinite(fm)) return NaN;
      if (Math.abs(fm) < tol || (hi - lo) < tol) return mid;
      if (flo * fm <= 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
    }
    return (lo + hi) / 2;
  }

  /**
   * 扫描求根：先等距采样找变号区间，再二分。
   * 相比直接二分，能容忍区间内出现 NaN（如该温度下目标比容不可达）。
   */
  function scanRoot(f, lo, hi, n, tol) {
    n = n || 100;
    var prevT = null, prevF = null;
    for (var i = 0; i <= n; i++) {
      var t = lo + (hi - lo) * i / n;
      var v = f(t);
      if (!isFinite(v)) { continue; }
      if (v === 0) return t;
      if (prevF !== null && prevF * v < 0) {
        return bisect(f, prevT, t, tol || 1e-6);
      }
      prevT = t;
      prevF = v;
    }
    return NaN;
  }

  /* ------------------------------------------------------------ 物性计算 */

  /**
   * 饱和水蒸气分压力 pws(t)，单位 kPa。
   * Hyland–Wexler 公式：t<0 用冰面式，t>=0 用水面式。
   */
  function pws(t) {
    var T = t + KELVIN, ln;
    if (T <= 0) return NaN;
    if (t < 0) {
      ln = -5.6745359e3 / T + 6.3925247
         - 9.677843e-3 * T + 6.2215701e-7 * T * T
         + 2.0747825e-9 * T * T * T - 9.484024e-13 * Math.pow(T, 4)
         + 4.1635019 * Math.log(T);
    } else {
      ln = -5.8002206e3 / T + 1.3914993
         - 4.8640239e-2 * T + 4.1764768e-5 * T * T
         - 1.4452093e-8 * T * T * T
         + 6.5459673 * Math.log(T);
    }
    return Math.exp(ln) / 1000;
  }

  /** 由含湿量（kg/kg）求水蒸气分压力 kPa */
  function pvFromD(d, p) {
    p = p || P_STD;
    return p * d / (EPS + d);
  }

  /** 由水蒸气分压力求含湿量 kg/kg */
  function dFromPv(pv, p) {
    p = p || P_STD;
    if (!(p - pv > 1e-9)) return NaN;
    return EPS * pv / (p - pv);
  }

  /** 由干球温度与相对湿度求含湿量 kg/kg */
  function dFromRh(t, rh, p) {
    return dFromPv((rh / 100) * pws(t), p);
  }

  /** 由干球温度与含湿量求相对湿度 % */
  function rhFromD(t, d, p) {
    var s = pws(t);
    if (!(s > 0)) return NaN;
    return 100 * pvFromD(d, p) / s;
  }

  /** 比焓 kJ/kg */
  function enthalpy(t, d) {
    return CP_A * t + d * (R0 + CP_V * t);
  }

  /** 比容 m³/kg(干空气) */
  function volume(t, d, p) {
    p = p || P_STD;
    var pa = (p - pvFromD(d, p)) * 1000;
    if (!(pa > 0)) return NaN;
    return R_A * (t + KELVIN) * (1 + 1.607858 * d) / pa;
  }

  /** 饱和含湿量 kg/kg */
  function dSat(t, p) { return dFromRh(t, 100, p); }

  /** 露点温度 ℃：由含湿量反解饱和压力式 */
  function dewPoint(d, p) {
    p = p || P_STD;
    var pv = pvFromD(d, p);
    return bisect(function (t) { return pws(t) - pv; }, -90, 100, 1e-7);
  }

  /** 湿球方程右端：给定 t 与 twb，返回含湿量 kg/kg（ASHRAE 式 35） */
  function wetBulbD(t, twb, p) {
    var ws = dSat(twb, p);
    var den = R0 + CP_V * t - 4.186 * twb;
    if (!(Math.abs(den) > 1e-9)) return NaN;
    return ((R0 - 2.326 * twb) * ws - CP_A * (t - twb)) / den;
  }

  /** 湿球温度 ℃：由 (t, d) 迭代求解 */
  function wetBulb(t, d, p) {
    p = p || P_STD;
    var lo = dewPoint(d, p), hi = t;
    if (!isFinite(lo)) return NaN;
    var r = bisect(function (twb) { return wetBulbD(t, twb, p) - d; }, lo, hi, 1e-11);
    return isFinite(r) ? r : lo;
  }

  /** 饱和状态参数 */
  function saturation(t, p) {
    p = p || P_STD;
    var d = dSat(t, p);
    return {
      t: t, d: d, pws: pws(t), pv: p, h: enthalpy(t, d),
      v: volume(t, d, p), rh: 100, tdp: t, twb: t
    };
  }

  /* ------------------------------------------------------------ 状态对象 */

  /** 由 (t, d) 生成完整状态对象 */
  function makeState(t, d, p) {
    p = p || P_STD;
    var twb = wetBulb(t, d, p);
    return {
      t: t,
      d: d,
      h: enthalpy(t, d),
      v: volume(t, d, p),
      rh: rhFromD(t, d, p),
      tdp: dewPoint(d, p),
      twb: isFinite(twb) ? twb : NaN,
      pv: pvFromD(d, p),
      pws: pws(t),
      ds: dSat(t, p),
      p: p
    };
  }

  /* ------------------------------------------------------------ 参数表 */

  var PARAMS = [
    { key: 't',   name: '干球温度',     symbol: 't',    unit: '℃',       digits: 2, kind: 'temp' },
    { key: 'twb', name: '湿球温度',     symbol: 't_wb', unit: '℃',       digits: 2, kind: 'temp' },
    { key: 'tdp', name: '露点温度',     symbol: 't_dp', unit: '℃',       digits: 2, kind: 'temp' },
    { key: 'rh',  name: '相对湿度',     symbol: 'φ',    unit: '%',       digits: 1, kind: 'rh'   },
    { key: 'd',   name: '含湿量',       symbol: 'd',    unit: 'g/kg',    digits: 2, kind: 'd'    },
    { key: 'h',   name: '比焓',         symbol: 'h',    unit: 'kJ/kg',   digits: 2, kind: 'h'    },
    { key: 'v',   name: '比容',         symbol: 'v',    unit: 'm³/kg',   digits: 4, kind: 'v'    },
    { key: 'pv',  name: '水蒸气分压力', symbol: 'p_v',  unit: 'Pa',      digits: 0, kind: 'pv'   }
  ];

  var PARAM_MAP = {};
  PARAMS.forEach(function (p) { PARAM_MAP[p.key] = p; });

  /** 读取状态中某参数的「用户可见」值（d 与 pv 做单位换算） */
  function paramValue(key, s) {
    switch (key) {
      case 'd': return s.d * 1000;        // g/kg
      case 'pv': return s.pv * 1000;      // Pa
      case 'rh': return s.rh;
      default: return s[key];
    }
  }

  /** 把用户输入值换算为内部单位 */
  function paramFromInput(key, value) {
    switch (key) {
      case 'd': return value / 1000;      // g/kg → kg/kg
      case 'pv': return value / 1000;     // Pa → kPa
      default: return value;
    }
  }

  /* ------------------------------------------------------------ 求解器 */

  /**
   * 已知某参数值时，解出含湿量 d（kg/kg）作为干球温度 t 的函数。
   * 用于「两参数定一点」的统一求解：若其中一个是 t，直接得到 d；
   * 否则对 t 做二分，令两条 d(t) 曲线相交。
   */
  function dFromParam(key, value, t, p) {
    switch (key) {
      case 'rh':
        return dFromRh(t, value, p);
      case 'twb':
        return wetBulbD(t, value, p);
      case 'tdp':
        return dSat(value, p);
      case 'd':
        return value;
      case 'h':
        return (value - CP_A * t) / (R0 + CP_V * t);
      case 'pv':
        return dFromPv(value, p);
      case 'v': {
        // 比容随含湿量单调递增：在 [0, d_sat] 上二分
        var dsMax = dSat(t, p);
        var f = function (dd) { return volume(t, dd, p) - value; };
        if (!(f(0) <= 0 && f(dsMax) >= 0)) return NaN;
        return bisect(f, 0, dsMax, 1e-9);
      }
      case 't':
        return NaN;
      default:
        return NaN;
    }
  }

  /**
   * 由任意两个独立参数确定状态。
   * @param {Object} spec 形如 {t: 26, rh: 55}，值为「用户单位」
   * @param {number} [p] 大气压力 kPa
   * @returns {{ok:boolean, state?:Object, error?:string, warning?:string}}
   */
  function stateFrom(spec, p) {
    p = p || P_STD;
    var keys = Object.keys(spec).filter(function (k) {
      return PARAM_MAP[k] && isNum(spec[k]);
    });
    if (keys.length !== 2) {
      return { ok: false, error: '请提供两个已知参数（当前 ' + keys.length + ' 个）' };
    }
    var a = keys[0], b = keys[1];
    var va = paramFromInput(a, spec[a]);
    var vb = paramFromInput(b, spec[b]);
    var t, d;

    if (a === 't' || b === 't') {
      t = (a === 't') ? va : vb;
      var other = (a === 't') ? b : a;
      var ov = (a === 't') ? vb : va;
      d = dFromParam(other, ov, t, p);
    } else {
      var f1 = function (tt) { return dFromParam(a, va, tt, p); };
      var f2 = function (tt) { return dFromParam(b, vb, tt, p); };
      var F = function (tt) { return f1(tt) - f2(tt); };
      t = scanRoot(F, LIMITS.t[0], LIMITS.t[1], 120, 1e-10);
      if (!isFinite(t)) {
        return { ok: false, error: '该参数组合无解，请检查数值（部分组合如「含湿量与分压力」互相不独立）' };
      }
      d = f1(t);
    }

    if (!isNum(t) || !isNum(d)) {
      return { ok: false, error: '该参数组合无解，请检查数值' };
    }
    t = clamp(t, LIMITS.t[0], LIMITS.t[1]);
    var ds = dSat(t, p);
    var warning = null;
    if (d > ds * 1.0005) {
      return {
        ok: false,
        error: '该状态已过饱和（相对湿度 ' + round(100 * pvFromD(d, p) / pws(t), 0) +
               '%），将析出凝结水'
      };
    }
    if (d < 0) return { ok: false, error: '含湿量不能为负' };
    if (d > ds) d = ds;
    if (t < LIMITS.t[0] || t > LIMITS.t[1]) {
      warning = '温度超出常用计算范围（−40～60 ℃）';
    }
    var st = makeState(t, d, p);
    return { ok: true, state: st, warning: warning };
  }

  /** 由 (t,d) 直接构造，超出饱和线时吸附到饱和线 */
  function stateAt(t, d, p) {
    p = p || P_STD;
    t = clamp(t, LIMITS.t[0], LIMITS.t[1]);
    var ds = dSat(t, p);
    var snapped = false;
    if (d > ds) { d = ds; snapped = true; }
    if (d < 0) { d = 0; snapped = true; }
    return { state: makeState(t, d, p), snapped: snapped };
  }

  /** 校验状态是否合法，返回提示文字或 null */
  function validate(s) {
    if (!s) return '状态为空';
    if (!isNum(s.t) || s.t < LIMITS.t[0] || s.t > LIMITS.t[1]) return '干球温度超出 −40～60 ℃';
    if (!isNum(s.d) || s.d < 0) return '含湿量不能为负';
    if (s.rh > 100.01) return '状态过饱和';
    return null;
  }

  /** 两状态混合（按质量加权） */
  function mix(s1, s2, ratio) {   // ratio：状态 1 的质量占比 0~1
    var t = s1.t * ratio + s2.t * (1 - ratio);
    var d = s1.d * ratio + s2.d * (1 - ratio);
    return makeState(t, d, s1.p);
  }

  /** 沿等焓线求满足目标相对湿度的状态（用于等焓加湿） */
  function stateFromEnthalpyRh(h, rh, p, tLo, tHi) {
    p = p || P_STD;
    var f = function (t) {
      return enthalpy(t, dFromRh(t, rh, p)) - h;
    };
    var r = bisect(f, tLo == null ? -40 : tLo, tHi == null ? 60 : tHi, 1e-7);
    if (!isFinite(r)) return null;
    return makeState(r, dFromRh(r, rh, p), p);
  }

  return {
    CP_A: CP_A, CP_V: CP_V, R0: R0, R_A: R_A, EPS: EPS,
    P_STD: P_STD, LIMITS: LIMITS,
    PARAMS: PARAMS, PARAM_MAP: PARAM_MAP,
    pws: pws,
    pvFromD: pvFromD, dFromPv: dFromPv,
    dFromRh: dFromRh, rhFromD: rhFromD,
    enthalpy: enthalpy, volume: volume,
    dSat: dSat, dewPoint: dewPoint, wetBulb: wetBulb, wetBulbD: wetBulbD,
    saturation: saturation,
    makeState: makeState, stateAt: stateAt,
    paramValue: paramValue, paramFromInput: paramFromInput,
    stateFrom: stateFrom, validate: validate,
    mix: mix, stateFromEnthalpyRh: stateFromEnthalpyRh,
    clamp: clamp, round: round
  };
});
