/*!
 * process.js — 空气处理过程模型
 * ---------------------------------------------------------------
 * 每个过程接收起点状态与一组参数，输出终点状态、过程线、以及工程结果
 * （冷热量、加湿量、凝结水量、热湿比等）。
 *
 * 过程类型：
 *   heating        等湿加热
 *   cooling        等湿冷却
 *   coolDehumid    冷却除湿（表冷器，含机器露点与旁通系数）
 *   steam          等温加湿（干蒸汽）
 *   adiabatic      等焓加湿（喷循环水/湿膜）
 *   mix            混合（两股空气按质量比）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./psychro.js'));
  else root.Processes = factory(root.Psychro);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (P) {
  'use strict';

  function r(x, n) { return P.round(x, n); }

  function massFlow(airflow, v) {           // m³/h, m³/kg → kg/s
    if (!isFinite(airflow) || airflow <= 0 || !isFinite(v) || v <= 0) return NaN;
    return airflow / v / 3600;
  }

  /** 通用结果表构造 */
  function metrics(from, to, opts) {
    opts = opts || {};
    var dh = to.h - from.h;
    var dd = (to.d - from.d) * 1000;                 // g/kg
    var m = opts.mass;                                // kg/s
    var rows = [
      { label: '干球温度', value: r(to.t, 2), unit: '℃', delta: r(to.t - from.t, 2) },
      { label: '含湿量', value: r(to.d * 1000, 2), unit: 'g/kg', delta: r(dd, 2) },
      { label: '相对湿度', value: r(to.rh, 1), unit: '%' },
      { label: '比焓', value: r(to.h, 2), unit: 'kJ/kg', delta: r(dh, 2) }
    ];
    if (isFinite(m)) {
      rows.push({ label: '热湿比 ε', value: Math.abs(dd) < 1e-9 ? '∞' : r(dh / (dd / 1000), 0), unit: 'kJ/kg' });
    }
    return rows;
  }

  /* ------------------------------------------------------------ 各过程 */

  var TYPES = {};

  TYPES.heating = {
    name: '等湿加热',
    targetName: '加热后',
    short: '加热',
    color: '#e8563f',
    desc: '含湿量不变，比焓与温度升高，相对湿度下降',
    fields: [
      { key: 't2', label: '出风温度', unit: '℃', digits: 1 },
      { key: 'airflow', label: '风量', unit: 'm³/h', digits: 0 }
    ],
    defaults: function (from) { return { t2: r(from.t + 10, 1), airflow: 1000 }; },
    compute: function (from, p, pressure) {
      var t2 = p.t2;
      if (!(t2 > from.t)) return { ok: false, error: '加热终温应高于起点温度' };
      var ds = P.dSat(t2, pressure);
      if (from.d > ds * 1.0005) return { ok: false, error: '该状态不可能由等湿加热达到（已过饱和）' };
      var to = P.makeState(t2, from.d, pressure);
      var m = massFlow(p.airflow, from.v);
      var q = m * (to.h - from.h);
      var rows = metrics(from, to, { mass: m });
      if (isFinite(q)) rows.push({ label: '加热量 Q', value: r(q, 2), unit: 'kW' });
      return {
        ok: true, to: to,
        path: [{ t: from.t, d: from.d }, { t: to.t, d: to.d }],
        metrics: rows,
        badge: isFinite(q) ? r(q, 2) + ' kW' : null
      };
    }
  };

  TYPES.cooling = {
    name: '等湿冷却',
    targetName: '冷却后',
    short: '冷却',
    color: '#2f7fd4',
    desc: '含湿量不变，温度与比焓降低，相对湿度升高',
    fields: [
      { key: 't2', label: '出风温度', unit: '℃', digits: 1 },
      { key: 'airflow', label: '风量', unit: 'm³/h', digits: 0 }
    ],
    defaults: function (from) { return { t2: r(Math.max(from.t - 8, P.dewPoint(from.d, from.p) + 0.2), 1), airflow: 1000 }; },
    compute: function (from, p, pressure) {
      var t2 = p.t2;
      if (!(t2 < from.t)) return { ok: false, error: '冷却终温应低于起点温度' };
      if (t2 < from.tdp - 0.01) {
        return { ok: false, error: '终温已低于露点 ' + r(from.tdp, 1) + ' ℃，将开始结露，请改用「冷却除湿」' };
      }
      var to = P.makeState(t2, from.d, pressure);
      var m = massFlow(p.airflow, from.v);
      var q = m * (from.h - to.h);
      var rows = metrics(from, to, { mass: m });
      if (isFinite(q)) rows.push({ label: '冷量 Q', value: r(q, 2), unit: 'kW' });
      return {
        ok: true, to: to,
        path: [{ t: from.t, d: from.d }, { t: to.t, d: to.d }],
        metrics: rows,
        badge: isFinite(q) ? r(q, 2) + ' kW' : null
      };
    }
  };

  TYPES.coolDehumid = {
    name: '冷却除湿',
    targetName: '送风',
    short: '冷却除湿',
    color: '#1e6fd9',
    desc: '表冷器降温到露点以下，水蒸气凝结析出，过程线指向机器露点',
    fields: [
      { key: 't2', label: '出风温度', unit: '℃', digits: 1 },
      { key: 'bf', label: '旁通系数 BF', unit: '', digits: 2 },
      { key: 'airflow', label: '风量', unit: 'm³/h', digits: 0 }
    ],
    defaults: function (from) { return { t2: r(from.t - 12, 1), bf: 0.15, airflow: 1000 }; },
    compute: function (from, p, pressure) {
      var bf = P.clamp(p.bf == null ? 0.15 : p.bf, 0, 0.95);
      var t2 = p.t2;
      if (!(t2 < from.t)) return { ok: false, error: '出风温度应低于进风温度' };
      if (bf >= 1) return { ok: false, error: '旁通系数必须小于 1' };
      if (t2 < from.tdp && bf === 0) {
        // 出风即为机器露点
      }
      // 由 t2 = bf*t1 + (1-bf)*t_adp 反解机器露点温度
      var tAdp = (t2 - bf * from.t) / (1 - bf);
      if (!(tAdp < from.t) || tAdp < -40 || tAdp > 60) {
        return { ok: false, error: '按该出风温度与旁通系数反算的机器露点不合理，请调整参数' };
      }
      var adp = P.saturation(tAdp, pressure);
      var to = P.mix(from, adp, bf);   // 旁通部分 + 饱和部分
      var m = massFlow(p.airflow, from.v);
      var qTotal = m * (from.h - to.h);
      var qSensible = m * P.CP_A * (from.t - to.t);
      var qLatent = qTotal - qSensible;
      var cond = m * (from.d - to.d) * 3600;
      var shr = qTotal !== 0 ? qSensible / qTotal : NaN;
      var rows = metrics(from, to, { mass: m, water: true, waterLabel: '凝结水量' });
      if (isFinite(qTotal)) {
        rows.push({ label: '冷量 Q', value: r(qTotal, 2), unit: 'kW' });
        rows.push({ label: '其中显热', value: r(qSensible, 2), unit: 'kW' });
        rows.push({ label: '其中潜热', value: r(qLatent, 2), unit: 'kW' });
        rows.push({ label: '显热比 SHR', value: r(shr, 2), unit: '' });
        rows.push({ label: '凝结水量', value: r(cond, 2), unit: 'kg/h' });
      }
      rows.push({ label: '机器露点', value: r(adp.t, 1), unit: '℃' });
      return {
        ok: true, to: to,
        path: [{ t: from.t, d: from.d }, { t: to.t, d: to.d }],
        guide: [{ t: from.t, d: from.d }, { t: adp.t, d: adp.d }],
        marker: { t: adp.t, d: adp.d, label: 'ADP' },
        metrics: rows,
        badge: isFinite(qTotal) ? r(qTotal, 1) + ' kW' : null
      };
    }
  };

  TYPES.steam = {
    name: '等温加湿',
    targetName: '加湿后',
    short: '蒸汽加湿',
    color: '#12a0a0',
    desc: '干蒸汽加湿，温度近似不变，含湿量与比焓增加',
    fields: [
      { key: 'rh2', label: '目标相对湿度', unit: '%', digits: 0 },
      { key: 'airflow', label: '风量', unit: 'm³/h', digits: 0 }
    ],
    defaults: function (from) { return { rh2: r(Math.min(from.rh + 15, 95), 0), airflow: 1000 }; },
    compute: function (from, p, pressure) {
      var rh2 = P.clamp(p.rh2, 1, 100);
      if (rh2 <= from.rh) return { ok: false, error: '目标相对湿度应高于起点' };
      var to = P.makeState(from.t, P.dFromRh(from.t, rh2, pressure), pressure);
      var m = massFlow(p.airflow, from.v);
      var w = m * (to.d - from.d) * 3600;
      var rows = metrics(from, to, { mass: m, water: true });
      if (isFinite(w)) rows.push({ label: '加湿量', value: r(w, 2), unit: 'kg/h' });
      return {
        ok: true, to: to,
        path: [{ t: from.t, d: from.d }, { t: to.t, d: to.d }],
        metrics: rows,
        badge: isFinite(w) ? r(w, 2) + ' kg/h' : null
      };
    }
  };

  TYPES.adiabatic = {
    name: '等焓加湿',
    targetName: '加湿后',
    short: '等焓加湿',
    color: '#0f9f6e',
    desc: '喷循环水/湿膜蒸发，焓基本不变，温度下降、含湿量升高',
    fields: [
      { key: 'eff', label: '加湿效率', unit: '%', digits: 0 },
      { key: 'airflow', label: '风量', unit: 'm³/h', digits: 0 }
    ],
    defaults: function (from) { return { eff: 90, airflow: 1000 }; },
    compute: function (from, p, pressure) {
      var eff = P.clamp(p.eff, 1, 100) / 100;
      var rh2 = from.rh + eff * (100 - from.rh);
      if (rh2 > 100) rh2 = 100;
      var to = P.stateFromEnthalpyRh(from.h, rh2, pressure);
      if (!to) return { ok: false, error: '该效率下无解，请调整参数' };
      var m = massFlow(p.airflow, from.v);
      var w = m * (to.d - from.d) * 3600;
      var rows = metrics(from, to, { mass: m, water: true });
      if (isFinite(w)) rows.push({ label: '加湿量', value: r(w, 2), unit: 'kg/h' });
      rows.push({ label: '加湿效率', value: r(eff * 100, 0), unit: '%' });
      return {
        ok: true, to: to,
        path: [{ t: from.t, d: from.d }, { t: to.t, d: to.d }],
        metrics: rows,
        badge: isFinite(w) ? r(w, 2) + ' kg/h' : null
      };
    }
  };

  TYPES.mix = {
    name: '混合',
    targetName: '混合点',
    short: '混合',
    color: '#8b5cc4',
    desc: '两股空气按质量比混合，混合点落在两点连线上',
    fields: [
      { key: 'ratio', label: '新风比', unit: '%', digits: 0 }
    ],
    defaults: function () { return { ratio: 30 }; },
    compute: function (from, p, pressure, other) {
      if (!other) return { ok: false, error: '请选择第二股空气' };
      var x = P.clamp(p.ratio, 0, 100) / 100;
      var to = P.mix(from, other, x);
      var rows = metrics(from, to, {});
      rows.push({ label: '新风比', value: r(x * 100, 0), unit: '%' });
      rows.push({ label: '混合前干球', value: r(from.t, 1) + ' / ' + r(other.t, 1), unit: '℃' });
      return {
        ok: true, to: to,
        path: [{ t: from.t, d: from.d }, { t: to.t, d: to.d }],
        guide: [{ t: from.t, d: from.d }, { t: other.t, d: other.d }],
        metrics: rows,
        badge: r(x * 100, 0) + '%'
      };
    }
  };

  /** 过程类型清单（用于下拉框） */
  function list() {
    return Object.keys(TYPES).map(function (k) {
      return { key: k, name: TYPES[k].name, color: TYPES[k].color };
    });
  }

  return {
    TYPES: TYPES,
    list: list,
    get: function (k) { return TYPES[k]; },
    massFlow: massFlow
  };
});
