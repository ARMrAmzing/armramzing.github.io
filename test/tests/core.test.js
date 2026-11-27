/**
 * 计算内核回归测试：对照 ASHRAE 表值与附录 B 算例。
 * 运行：node tests/core.test.js
 */
'use strict';

let P;
try { P = require('../js/psychro.js'); }            // 源码包内结构：tests/ 与 js/ 同级
catch (e) { P = require('../web/js/psychro.js'); }   // 仓库内结构：web/js/

let pass = 0, fail = 0;

function near(actual, expected, tol, label) {
  const ok = Math.abs(actual - expected) <= tol;
  if (ok) { pass++; } else {
    fail++;
    console.log(`  ✗ ${label}: 实际 ${actual}, 期望 ${expected} ±${tol}`);
  }
}

function ok(cond, label) {
  if (cond) { pass++; } else { fail++; console.log(`  ✗ ${label}`); }
}

/* ---------------------------------------------------------- 饱和压力表 */
console.log('饱和水蒸气分压力 pws');
const pwsTable = { '-10': 0.2599, '0': 0.6112, '10': 1.2280, '20': 2.3388, '25': 3.1692, '30': 4.2460, '40': 7.3835 };
for (const [t, v] of Object.entries(pwsTable)) {
  near(P.pws(Number(t)), v, 0.0002, `pws(${t})`);
}

/* ---------------------------------------------------------- 典型状态点 */
console.log('典型状态点');
let s = P.stateFrom({ t: 26, rh: 55 }).state;
near(s.d * 1000, 11.56, 0.01, '26/55 d');
near(s.h, 55.64, 0.02, '26/55 h');
near(s.twb, 19.5, 0.05, '26/55 twb');
near(s.tdp, 16.3, 0.05, '26/55 tdp');
near(s.v, 0.879, 0.0005, '26/55 v');
near(s.pv * 1000, 1850, 1, '26/55 pv');

s = P.stateFrom({ t: 20, rh: 40 }).state;
near(s.d * 1000, 5.80, 0.01, '20/40 d');
near(s.h, 34.83, 0.02, '20/40 h');
near(s.twb, 12.4, 0.05, '20/40 twb');
near(s.tdp, 6.0, 0.05, '20/40 tdp');

s = P.stateFrom({ t: 20, rh: 100 }).state;
near(s.d * 1000, 14.70, 0.01, '饱和 20 ℃ d');
near(s.h, 57.42, 0.02, '饱和 20 ℃ h');
near(s.twb, 20, 0.01, '饱和 twb = t');
near(s.tdp, 20, 0.01, '饱和 tdp = t');

/* ---------------------------------------------------------- 参数组合矩阵 */
console.log('28 组参数对求解');
const base = P.stateFrom({ t: 26, rh: 55 }).state;
const keys = ['t', 'twb', 'tdp', 'rh', 'd', 'h', 'v', 'pv'];
// 这三对参数互相不独立（d 与 pv、tdp 互为单值函数），无法确定温度
const DEGENERATE = new Set(['tdp+d', 'tdp+pv', 'd+pv']);
let pairCount = 0, pairFail = 0;
for (let i = 0; i < keys.length; i++) {
  for (let j = i + 1; j < keys.length; j++) {
    const a = keys[i], b = keys[j];
    const spec = {};
    spec[a] = P.paramValue(a, base);
    spec[b] = P.paramValue(b, base);
    const r = P.stateFrom(spec, 101.325);
    pairCount++;
    if (DEGENERATE.has(`${a}+${b}`)) {
      ok(!r.ok, `${a}+${b} 应判定为不独立`);
      continue;
    }
    if (!r.ok) {
      pairFail++;
      ok(false, `${a}+${b} 无解: ${r.error}`);
      continue;
    }
    const dt = Math.abs(r.state.t - base.t);
    const dd = Math.abs(r.state.d - base.d) * 1000;
    if (dt > 0.02 || dd > 0.02) {
      pairFail++;
      ok(false, `${a}+${b} 偏差 Δt=${dt.toFixed(4)} Δd=${dd.toFixed(4)}`);
    } else {
      ok(true, `${a}+${b}`);
    }
  }
}
console.log(`  参数对：${pairCount} 组，失败 ${pairFail}`);

/* ---------------------------------------------------------- 往返一致性 */
console.log('往返一致性');
for (const [t, rh] of [[-5, 30], [0, 50], [15, 80], [26, 55], [35, 60], [45, 20]]) {
  const a = P.stateFrom({ t, rh }).state;
  const b = P.stateFrom({ t: a.t, d: a.d * 1000 }).state;
  near(b.rh, rh, 1e-6, `往返 rh @${t}℃`);
}

/* ---------------------------------------------------------- 边界与异常 */
console.log('边界与异常');
ok(!P.stateFrom({ t: 30, rh: 110 }).ok, '过饱和输入被拒绝');
ok(!P.stateFrom({ t: 26 }).ok, '单参数被拒绝');
ok(!P.stateFrom({ t: 26, rh: 55, h: 60 }).ok, '三参数被拒绝');

const snap = P.stateAt(30, 0.05, 101.325);   // d = 50 g/kg 远超饱和
ok(snap.snapped === true, '过饱和点被吸附到饱和线');
ok(Math.abs(snap.state.rh - 100) < 1e-6, '吸附后相对湿度为 100%');

const lowT = P.stateAt(-20, 0.0005, 101.325);
ok(lowT.state.h < 0, '低温低湿状态焓值为负');

/* ---------------------------------------------------------- 混合与等焓 */
console.log('混合与过程辅助');
const s1 = P.stateFrom({ t: 35, rh: 60 }).state;
const s2 = P.stateFrom({ t: 26, rh: 55 }).state;
const m = P.mix(s1, s2, 0.3);
near(m.t, 28.70, 0.01, '混合温度');
near(m.d * 1000, 14.52, 0.01, '混合含湿量');
near(m.h, 65.97, 0.02, '混合比焓');

const adiab = P.stateFromEnthalpyRh(P.stateFrom({ t: 30, rh: 30 }).state.h, 80, 101.325);
ok(adiab !== null, '等焓加湿终态可解');
near(adiab.t, 20.21, 0.05, '等焓加湿终温');
near(adiab.d * 1000, 11.86, 0.02, '等焓加湿终含湿量');

/* ---------------------------------------------------------- 汇总 */
console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
