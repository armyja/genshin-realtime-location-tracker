// 反推 v3(霜月) -> mihoyo map 40 的换算(第二轮)。
// 第一轮发现:两两距离分布的比例非常一致 = 0.5740,不是 map2 那套 0.7497 —— 所以尺度确实不同。
// 这一轮:S 先按 0.5740 固定,扫旋转找最佳平移;再做复数最小二乘精拟合。
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DB_FILE = process.env.YSMAP_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'ysmap.db');
const db = new DatabaseSync(DB_FILE, { readOnly: true });
const v3 = db.prepare(`SELECT id, a_v3 a, b_v3 b FROM v3_point
  WHERE area_name='霜月' AND (title LIKE '%月神瞳%' OR item_name LIKE '%月神瞳%')`).all();
const mhy = db.prepare(`SELECT id, x_pos x, y_pos y FROM mhy_point
  WHERE map_id='40' AND label_name='月神瞳'`).all();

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
console.log('尺度 S0 =', S0.toFixed(6));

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
console.log('粗扫(1° 步长, bucket=50): rot=%s°  投票 %d/%d', best.rot, best.n, v3.length);
for (let r = best.rot - 1.5; r <= best.rot + 1.5; r += 0.05) {
  const v = vote(S0, r, 15);
  if (v.n > best.n) best = { ...v, rot: r };
}
console.log('细分(0.05° 步长, bucket=15): rot=%s°  投票 %d/%d', best.rot.toFixed(2), best.n, v3.length);

// 最近邻指派(一对一贪心)
function assign(S, rot, T, maxd) {
  const c = Math.cos(rot * Math.PI / 180), s = Math.sin(rot * Math.PI / 180);
  const pairs = [];
  for (const p of v3) {
    const x = S * (c * p.a - s * p.b) + T[0], y = S * (s * p.a + c * p.b) + T[1];
    let bi = -1, bd = Infinity;
    for (let i = 0; i < mhy.length; i++) {
      const d = Math.hypot(mhy[i].x - x, mhy[i].y - y);
      if (d < bd) { bd = d; bi = i; }
    }
    if (bi >= 0 && bd <= maxd) pairs.push({ v: p, m: mhy[bi], d: bd });
  }
  return pairs;
}

// 复数最小二乘相似拟合:z_m = w*z_v + t  (w = S*e^{iθ})
function fitSimilarity(pairs) {
  const n = pairs.length;
  let va = 0, vb = 0, ma = 0, mb = 0;
  for (const p of pairs) { va += p.v.a; vb += p.v.b; ma += p.m.x; mb += p.m.y; }
  va /= n; vb /= n; ma /= n; mb /= n;
  let numRe = 0, numIm = 0, denc = 0;
  for (const p of pairs) {
    const ua = p.v.a - va, ub = p.v.b - vb, wa = p.m.x - ma, wb = p.m.y - mb;
    // conj(u) * w = (ua - i*ub)(wa + i*wb) = (ua*wa + ub*wb) + i(ua*wb - ub*wa)
    numRe += ua * wa + ub * wb;
    numIm += ua * wb - ub * wa;
    denc += ua * ua + ub * ub;
  }
  const wRe = numRe / denc, wIm = numIm / denc;
  const S = Math.hypot(wRe, wIm), rot = Math.atan2(wIm, wRe) * 180 / Math.PI;
  const tx = ma - (wRe * va - wIm * vb), ty = mb - (wRe * vb + wIm * va);
  return { S, rot, T: [tx, ty], wRe, wIm };
}

let { S, rot, T } = fitSimilarity(assign(S0, best.rot, best.T, 300).length ? assign(S0, best.rot, best.T, 300) : []);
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
console.log('\n=== 结果 ===');
console.log('配对 %d / %d', pairs.length, v3.length);
console.log('S   = %s', S.toFixed(9));
console.log('rot = %s°', rot.toFixed(5));
console.log('T   = %s, %s', T[0].toFixed(4), T[1].toFixed(4));
console.log('残差(map40 单位 = px):中位 %s  最大 %s', res[res.length >> 1]?.toFixed(2), res[res.length - 1]?.toFixed(2));
console.log('\n展开写法(v3 的 a_v3/b_v3 -> map40 的 x/y):');
console.log('  x = %s * a + %s * b + %s', (S * Math.cos(rot * Math.PI / 180)).toFixed(9), (-S * Math.sin(rot * Math.PI / 180)).toFixed(9), T[0].toFixed(4));
console.log('  y = %s * a + %s * b + %s', (S * Math.sin(rot * Math.PI / 180)).toFixed(9), (S * Math.cos(rot * Math.PI / 180)).toFixed(9), T[1].toFixed(4));

// 对照:如果把 map2 那套套到霜月上会偏多少
const S2 = 0.7496743260476404, L2 = 2938.704591228009, G2 = -1145.8587890335093;
let worst = 0, sum = 0;
for (const p of v3) {
  const lng2 = S2 * p.a + G2, lat2 = S2 * p.b + L2;
  let bd = Infinity;
  for (const m of mhy) bd = Math.min(bd, Math.hypot(m.x - lng2, m.y - lat2));
  sum += bd; worst = Math.max(worst, bd);
}
console.log('\n对照:用 map2 那套换算霜月 -> 到最近 map40 点的平均 %s px(最大 %s px)', (sum / v3.length).toFixed(0), worst.toFixed(0));
