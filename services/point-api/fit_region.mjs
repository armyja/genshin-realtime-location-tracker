// 泛化版地区拟合:node fit_region.mjs <map_id> <area_name>
//
// 方法与 fit_region36.mjs 完全一致(两两距离估尺度 -> 固定尺度扫旋转投票 ->
// 类别约束最近邻指派 -> 复数最小二乘迭代),只是点集和类别表按地图配置。
// 2026-09-25 泛化:map 7(渊下宫)/ 9(地下矿区)/ 37(空之神殿)也缺 cache_region 换算,
// mhy 图像缓存里它们各占一个槽位(slot 1/2/5),mhy 模式在这些图上定位会报对应
// map_id,mhy_to_v3 找不到行 -> NaN(和 map36 那次崩溃同一条路径)。
//
// 类别约束:两侧谓词分别过滤,指派时同类才可配。数量最好 1:1(锚点天然如此);
// 不等时贪心只配到 min(两侧)且受 maxd 闸门约束。
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [mapId, areaName] = process.argv.slice(2);
if (!mapId || !areaName) {
  console.error('用法: node fit_region.mjs <map_id> <area_name>');
  process.exit(1);
}

// 每个 地图|地区 的可配类别:[名字, v3 item_name 谓词, mhy label_name 谓词]
const KINDS = {
  '7|渊下宫': [
    ['anchor', (t) => t.includes('锚点'), (l) => l === '传送锚点'],
    ['key', (t) => t === '键纹', (l) => l.startsWith('键纹')],        // v3 键纹 59 = mhy 键纹Ⅰ~Ⅴ 59
    ['machine', (t) => t === '遗迹机兵', (l) => l === '遗迹机兵'],    // 41 = 41
    ['daynight', (t) => t === '日月回轮', (l) => l === '「昼夜」转换机关'], // 41 = 41
  ],
  '9|地下矿区': [
    ['anchor', (t) => t.includes('锚点'), (l) => l === '传送锚点'],    // 15 = 15
    ['crystal', (t) => t === '水晶矿', (l) => l === '水晶块'],        // 86 = 86
    ['shroom', (t) => t === '星蕈', (l) => l === '星蕈'],             // 68 = 68
    ['lumen', (t) => t === '流明晶石', (l) => l === '流明晶石'],      // 80 vs 83(多的配不上,贪心自然跳过)
  ],
  '37|空之神殿': [
    ['anchor', (t) => t.includes('锚点'), (l) => l === '传送锚点'],    // 20 = 20
    ['moth', (t) => t === '空羽蛾', (l) => l === '空羽蛾'],           // 51 = 51
    ['core', (t) => t === '技忆团块', (l) => l === '技忆团块'],       // 29 vs 30
  ],
  '7|三界路飨祭(2.5)': [
    // 活动版渊下宫与标准渊下宫布局不同,只敢用没变过的两类;拟合残差决定要不要用
    ['anchor', (t) => t.includes('锚点'), (l) => l === '传送锚点'],    // v3 10 vs mhy 24(子集)
    ['snake', (t) => t === '蛇回捷径', (l) => l === '蛇回捷径'],      // 18 = 18
  ],
};

const key = `${mapId}|${areaName}`;
const kinds = KINDS[key];
if (!kinds) {
  console.error(`没有 ${key} 的类别配置(已知:${Object.keys(KINDS).join(' / ')})`);
  process.exit(1);
}

const DB_FILE = process.env.YSMAP_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'ysmap.db');
const db = new DatabaseSync(DB_FILE, { readOnly: true });
const kindOfV3 = (t) => kinds.findIndex(([, p]) => p(t));
const kindOfMhy = (l) => kinds.findIndex(([, , p]) => p(l));

const v3 = db.prepare('SELECT id, a_v3 a, b_v3 b, item_name FROM v3_point WHERE area_name=?')
  .all(areaName).filter((p) => kindOfV3(p.item_name || '') >= 0);
const mhy = db.prepare('SELECT id, x_pos x, y_pos y, label_name FROM mhy_point WHERE map_id=?')
  .all(mapId).filter((p) => kindOfMhy(p.label_name || '') >= 0);
const cnt = (arr, f) => arr.filter((p) => f(p)).length;
console.log('类别点数(v3 / mhy):');
kinds.forEach(([name, pv, pm], i) => {
  console.log('  %-10s %d / %d', name, cnt(v3, (p) => kindOfV3(p.item_name) === i),
    cnt(mhy, (p) => kindOfMhy(p.label_name) === i));
});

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
console.log('尺度 S0 =', S0.toFixed(6), '(map2=0.7497, map40=0.5740, map36=0.5012)');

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

function assign(S, rot, T, maxd) {
  const c = Math.cos(rot * Math.PI / 180), s = Math.sin(rot * Math.PI / 180);
  const pairs = [];
  const usedM = new Set();
  const cands = v3.map((p) => {
    const x = S * (c * p.a - s * p.b) + T[0], y = S * (s * p.a + c * p.b) + T[1];
    const ki = kindOfV3(p.item_name);
    const opts = mhy.map((m, i) => ({ i, m, d: Math.hypot(m.x - x, m.y - y) }))
      .filter((o) => kindOfMhy(o.m.label_name) === ki && !usedM.has(o.i))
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
console.log('配对 %d / %d(v3 类别点 %d,mhy 类别点 %d)', pairs.length, v3.length, v3.length, mhy.length);
console.log('S   = %s', S.toFixed(9));
console.log('rot = %s°', rot.toFixed(5));
console.log('T   = %s, %s', T[0].toFixed(4), T[1].toFixed(4));
console.log('残差(map%s px):中位 %s  最大 %s  p90 %s', mapId,
  res[res.length >> 1]?.toFixed(2), res[res.length - 1]?.toFixed(2), res[Math.floor(res.length * 0.9)]?.toFixed(2));
console.log('\n写进 cache_region 的 mw/mt(v3 -> map%s 原生,z_m = w*z_v + t):', mapId);
console.log('  mw_re = %s, mw_im = %s', (S * Math.cos(rad)).toFixed(9), (S * Math.sin(rad)).toFixed(9));
console.log('  mt_re = %s, mt_im = %s', T[0].toFixed(4), T[1].toFixed(4));

// 交叉验证:该地区**全部** v3 点投到 mapN,离最近米哈游点的中位距离
const all = db.prepare('SELECT a_v3 a, b_v3 b FROM v3_point WHERE area_name=?').all(areaName);
const mall = db.prepare('SELECT x_pos x, y_pos y FROM mhy_point WHERE map_id=?').all(mapId);
const c = Math.cos(rad), s = Math.sin(rad);
const dv2 = all.map((p) => {
  const x = S * (c * p.a - s * p.b) + T[0], y = S * (s * p.a + c * p.b) + T[1];
  let m = Infinity;
  for (const mm of mall) { const d = (mm.x - x) ** 2 + (mm.y - y) ** 2; if (d < m) m = d; }
  return Math.sqrt(m);
}).sort((a, b) => a - b);
console.log('\n交叉验证(全 %d 点 -> map%s,最近点距离):中位 %s  p90 %s  最大 %s',
  all.length, mapId, dv2[dv2.length >> 1]?.toFixed(1),
  dv2[Math.floor(dv2.length * 0.9)]?.toFixed(1), dv2[dv2.length - 1]?.toFixed(1));

// 对照:错用 map2 那套会偏多少(v3 点按 map2 常数投,再量到 mapN 点的距离)
const S2 = 0.7496743260476404, L2 = 2938.704591228009, G2 = -1145.8587890335093;
let sum = 0, worst = 0;
for (const p of all) {
  const x = S2 * p.a + G2, y = S2 * p.b + L2;
  let m = Infinity;
  for (const mm of mall) { const d = (mm.x - x) ** 2 + (mm.y - y) ** 2; if (d < m) m = d; }
  m = Math.sqrt(m); sum += m; worst = Math.max(worst, m);
}
console.log('对照(错用 map2 那套):平均 %s px,最大 %s px', (sum / all.length).toFixed(0), worst.toFixed(0));
db.close?.();
