// 反推 v3(远古圣山) -> mihoyo map 36 的换算。方法与 fit_region40.mjs 完全一致
// (两两距离估尺度 -> 固定尺度扫旋转投票 -> 复数最小二乘),只是点集不同:
//   米哈游侧 map 36(2026-09-24 爬取,808 点):火神瞳 label 626 = 22,传送锚点 label 3 = 19
//   v3 侧 area_name='远古圣山':散失的火神瞳 22,传送锚点 19 —— 数量 1:1,天然可配
// 为什么等到现在才拟合:map 36 从来没进过 mhy_point(只有 2/34/40),
// 没有米哈游侧坐标就没法配对,cache_region 里 36 那行一直空着 -> mhy_to_v3 返 NaN。
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DB_FILE = process.env.YSMAP_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'ysmap.db');
const db = new DatabaseSync(DB_FILE, { readOnly: true });
const v3 = db.prepare(`SELECT id, a_v3 a, b_v3 b, item_name FROM v3_point
  WHERE area_name='远古圣山' AND (item_name='散失的火神瞳' OR item_name='传送锚点')`).all();
const mhy = db.prepare(`SELECT id, x_pos x, y_pos y, label_name FROM mhy_point
  WHERE map_id='36' AND (label_name='火神瞳' OR label_name='传送锚点')`).all();
console.log('v3 %d 点(瞳 %d / 锚 %d)  mhy %d 点(瞳 %d / 锚 %d)',
  v3.length, v3.filter((p) => p.item_name.includes('瞳')).length, v3.filter((p) => p.item_name.includes('锚')).length,
  mhy.length, mhy.filter((p) => p.label_name === '火神瞳').length, mhy.filter((p) => p.label_name === '传送锚点').length);

const pdist = (arr, ax, ay) => {
  const out = [];
  for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++)
    out.push(Math.hypot(arr[i][ax] - arr[j][ax], arr[i][ay] - arr[j][ay]));
  return out.sort((x, y) => x - y);
};
const dv = pdist(v3, 'a', 'b'), dm = pdist(mhy, 'x', 'y');
const q = (a, p) => a[Math.floor(p * (a.length - 1))];
let num = 0, den = 0;
for (const p of [0.02, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98]) { num += q(dm, p) * q(dv, p); den += q(dv, p) ** 2; }
const S0 = num / den;
console.log('尺度 S0 =', S0.toFixed(6), '(map2=0.7497, map40=0.5740)');

function vote(S, rotDeg, bucket) {
  const c = Math.cos(rotDeg * Math.PI / 180), s = Math.sin(rotDeg * Math.PI / 180);
  const votes = new Map();
  for (const p of v3) {
    const x = S * (c * p.a - s * p.b), y = S * (s * p.a + c * p.b);
    for (const m of mhy) {
      const k = Math.round((m.x - x) / bucket) + ':' + Math.round((m.y - y) / bucket);
      const o = votes.get(k) || { n: 0, tx: 0, ty: 0 };
      o.n++; o.tx += m.x - x; o.ty += m.y - y; votes.set(k, o);
    }
  }
  let top = { n: 0, tx: 0, ty: 0 };
  for (const o of votes.values()) if (o.n > top.n) top = o;
  return { n: top.n, T: [top.tx / top.n, top.ty / top.n] };
}

let best = null;
for (let r = -180; r < 180; r += 1) {
  const v = vote(S0, r, 50);
  if (!best || v.n > best.n) best = { ...v, rot: r };
}
console.log('粗扫(1°, bucket=50): rot=%s° 投票 %d/%d', best.rot, best.n, v3.length);
for (let r = best.rot - 1.5; r <= best.rot + 1.5; r += 0.05) {
  const v = vote(S0, r, 15);
  if (!best || v.n > best.n) best = { ...v, rot: r };
}
console.log('细分(0.05°, bucket=15): rot=%s° 投票 %d/%d', best.rot.toFixed(2), best.n, v3.length);

// 类别约束的最近邻指派:瞳只配瞳、锚只配锚(比 40 那版的纯位置贪心更稳)
function assign(S, rot, T, maxd) {
  const c = Math.cos(rot * Math.PI / 180), s = Math.sin(rot * Math.PI / 180);
  const kind = (v) => (v.includes('瞳') ? 'oculus' : 'anchor');
  const pairs = [];
  const usedM = new Set();
  const cands = v3.map((p) => {
    const x = S * (c * p.a - s * p.b) + T[0], y = S * (s * p.a + c * p.b) + T[1];
    const opts = mhy.map((m, i) => ({ i, m, d: Math.hypot(m.x - x, m.y - y) }))
      .filter((o) => kind(o.m.label_name) === kind(p.item_name) && !usedM.has(o.i))
      .sort((a, b) => a.d - b.d);
    return { p, x, y, opts };
  }).sort((a, b) => (a.opts[0]?.d ?? 1e9) - (b.opts[0]?.d ?? 1e9));
  for (const c1 of cands) {
    const hit = c1.opts.find((o) => o.d <= maxd && !usedM.has(o.i));
    if (hit) { usedM.add(hit.i); pairs.push({ v: c1.p, m: hit.m, d: hit.d }); }
  }
  return pairs;
}

function fitSimilarity(pairs) {
  const n = pairs.length;
  let va = 0, vb = 0, ma = 0, mb = 0;
  for (const p of pairs) { va += p.v.a; vb += p.v.b; ma += p.m.x; mb += p.m.y; }
  va /= n; vb /= n; ma /= n; mb /= n;
  let numRe = 0, numIm = 0, denc = 0;
  for (const p of pairs) {
    const ua = p.v.a - va, ub = p.v.b - vb, wa = p.m.x - ma, wb = p.m.y - mb;
    numRe += ua * wa + ub * wb;
    numIm += ua * wb - ub * wa;
    denc += ua * ua + ub * ub;
  }
  const wRe = numRe / denc, wIm = numIm / denc;
  const S = Math.hypot(wRe, wIm), rot = Math.atan2(wIm, wRe) * 180 / Math.PI;
  const tx = ma - (wRe * va - wIm * vb), ty = mb - (wRe * vb + wIm * va);
  return { S, rot, T: [tx, ty], wRe, wIm };
}

let { S, rot, T } = fitSimilarity(assign(S0, best.rot, best.T, 300));
let pairs = [];
for (let it = 0; it < 20; it++) {
  const cand = assign(S, rot, T, S * 120);
  if (cand.length < 8) break;
  pairs = cand;
  const f = fitSimilarity(pairs);
  const delta = Math.abs(f.S - S) + Math.abs(f.rot - rot) + Math.hypot(f.T[0] - T[0], f.T[1] - T[1]) * 1e-3;
  ({ S, rot, T } = f);
  if (delta < 1e-9) break;
}
const res = pairs.map((p) => p.d).sort((a, b) => a - b);
const rad = rot * Math.PI / 180;
console.log('\n=== 结果 ===');
console.log('配对 %d / %d', pairs.length, v3.length);
console.log('S   = %s', S.toFixed(9));
console.log('rot = %s°', rot.toFixed(5));
console.log('T   = %s, %s', T[0].toFixed(4), T[1].toFixed(4));
console.log('残差(map36 px):中位 %s  最大 %s  p90 %s',
  res[res.length >> 1]?.toFixed(2), res[res.length - 1]?.toFixed(2), res[Math.floor(res.length * 0.9)]?.toFixed(2));
console.log('\n写进 cache_region 的 mw/mt(v3 -> map36 原生,z_m = w*z_v + t):');
console.log('  mw_re = %s, mw_im = %s', (S * Math.cos(rad)).toFixed(9), (S * Math.sin(rad)).toFixed(9));
console.log('  mt_re = %s, mt_im = %s', T[0].toFixed(4), T[1].toFixed(4));

// 交叉验证:拿远古圣山**全部** 1537 个 v3 点投到 map36,离最近米哈游点的中位距离
const all = db.prepare(`SELECT a_v3 a, b_v3 b FROM v3_point WHERE area_name='远古圣山'`).all();
const mall = db.prepare(`SELECT x_pos x, y_pos y FROM mhy_point WHERE map_id='36'`).all();
const c = Math.cos(rad), s = Math.sin(rad);
const dv2 = all.map((p) => {
  const x = S * (c * p.a - s * p.b) + T[0], y = S * (s * p.a + c * p.b) + T[1];
  return Math.min(...mall.map((m) => Math.hypot(m.x - x, m.y - y)));
}).sort((a, b) => a - b);
console.log('\n交叉验证(全图 1537 点 -> map36,最近点距离):中位 %s  p90 %s  最大 %s',
  dv2[dv2.length >> 1]?.toFixed(1), dv2[Math.floor(dv2.length * 0.9)]?.toFixed(1), dv2[dv2.length - 1]?.toFixed(1));

// 对照:错用 map2 那套会偏多少
const S2 = 0.7496743260476404, L2 = 2938.704591228009, G2 = -1145.8587890335093;
let sum = 0, worst = 0;
for (const p of all) {
  const x = S2 * p.a + G2, y = S2 * p.b + L2;
  const d = Math.min(...mall.map((m) => Math.hypot(m.x - x, m.y - y)));
  sum += d; worst = Math.max(worst, d);
}
console.log('对照(错用 map2 那套):平均 %s px,最大 %s px', (sum / all.length).toFixed(0), worst.toFixed(0));
