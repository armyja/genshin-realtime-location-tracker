// 针对某一类点位做「最近邻一对一」配对。
// 为什么不直接用 POST /api/link/auto:那个按 scope 全库跑,会顺手改掉一大堆别的点。
// 这个只在给定的一小撮里配对,受影响的只有它自己。
//
//   node link_label.mjs "兰那罗"                只预览
//   node link_label.mjs "兰那罗" --tol=5 --apply
import { openDb } from './db.mjs';

const re = process.argv[2];
if (!re) {
  console.error('用法: node link_label.mjs "<米哈游label名正则>" [--tol=5] [--apply]');
  process.exit(1);
}
const tol = Number((process.argv.find((a) => a.startsWith('--tol=')) || '--tol=5').split('=')[1]);
const apply = process.argv.includes('--apply');

const db = openDb();
const pat = new RegExp(re);

const mhy = db.prepare(`SELECT id, label_name, title, lat_m, lng_m FROM mhy_point
  WHERE map_id='2' AND label_name IS NOT NULL`).all().filter((m) => pat.test(m.label_name));
// v3 只看 title(标记本身是什么)。**不能**看 item_name ——
// 「帮助兰那罗」的宝箱点 title=宝箱、item_name=帮助兰那罗,那是开箱点,不是兰那罗。
const v3 = db.prepare(`SELECT id, title, item_name, type_name, lat_m, lng_m FROM v3_point
  WHERE map_id='2'`).all().filter((v) => pat.test(v.title || ''));

// 已经**正确**配过的别动;配到了不对的分类(比如 v3 的「兰那罗」被上次全库配对
// 错配给了米哈游的「死域」)算没配,而且要把那条错链接删掉重配。
const mhyById = new Map(db.prepare(`SELECT id, label_name FROM mhy_point WHERE map_id='2'`).all().map((r) => [r.id, r]));
const v3ById = new Map(db.prepare(`SELECT id, title FROM v3_point WHERE map_id='2'`).all().map((r) => [r.id, r]));
const links = db.prepare(`SELECT id, mhy_point_id, v3_point_id FROM point_map WHERE map_id='2'`).all();
const okM = new Set(), okV = new Set(), wrong = [];
for (const l of links) {
  const m = mhyById.get(l.mhy_point_id), v = v3ById.get(l.v3_point_id);
  const mHit = !!(m && pat.test(m.label_name || ''));
  const vHit = !!(v && pat.test(v.title || ''));
  if (mHit && vHit) { okM.add(l.mhy_point_id); okV.add(l.v3_point_id); }
  else if (mHit || vHit) wrong.push({ l, m, v });
}
const freeM = mhy.filter((m) => !okM.has(m.id));
const freeV = v3.filter((v) => !okV.has(v.id));

console.log(`米哈游「${re}」 ${mhy.length} 个(可配 ${freeM.length})`);
console.log(`v3「${re}」     ${v3.length} 个(可配 ${freeV.length})`);
if (wrong.length) {
  console.log(`\n发现 ${wrong.length} 条错配(一边是"${re}"、另一边不是),会先删掉再重配:`);
  for (const w of wrong.slice(0, 10)) {
    console.log(`  v3:${w.l.v3_point_id} ${w.v ? w.v.title : '?'} <-> mhy:${w.l.mhy_point_id} ${w.m ? w.m.label_name : '?'}`);
  }
}
console.log(`\n容差 ${tol}`);

// 所有候选对按距离排序,贪心一对一
const cand = [];
for (const m of freeM) {
  for (const v of freeV) {
    const d = Math.hypot(m.lng_m - v.lng_m, m.lat_m - v.lat_m);
    if (d <= tol) cand.push({ m, v, d });
  }
}
cand.sort((a, b) => a.d - b.d);

const usedM = new Set(), usedV = new Set(), pairs = [];
for (const c of cand) {
  if (usedM.has(c.m.id) || usedV.has(c.v.id)) continue;
  usedM.add(c.m.id);
  usedV.add(c.v.id);
  pairs.push(c);
}

console.log(`可配 ${pairs.length} 对:`);
for (const p of pairs.slice(0, 12)) {
  console.log(`  mhy:${p.m.id} ${p.m.label_name} <-> v3:${p.v.id} ${p.v.title}  d=${p.d.toFixed(2)}`);
}
if (pairs.length > 12) console.log(`  ... 还有 ${pairs.length - 12} 对`);

const ds = pairs.map((p) => p.d).sort((a, b) => a - b);
if (ds.length) {
  console.log(`\n距离分布: 中位 ${ds[ds.length >> 1].toFixed(2)}  最大 ${ds[ds.length - 1].toFixed(2)}`);
  console.log(`配对后仍剩: 米哈游 ${freeM.length - pairs.length} 个、v3 ${freeV.length - pairs.length} 个没配`);
}

if (!apply) {
  console.log('\n(加 --apply 才会真的写库)');
} else {
  const ins = db.prepare(`INSERT OR REPLACE INTO point_map
    (map_id,mhy_point_id,v3_point_id,lat_m,lng_m,distance,confidence,match_type,verified,note,updated_at)
    VALUES ('2',?,?,?,?,?,1.0,'coord',0,?,datetime('now'))`);
  const del = db.prepare('DELETE FROM point_map WHERE id=?');
  db.exec('BEGIN');
  try {
    for (const w of wrong) del.run(w.l.id);          // 先清掉错配
    for (const p of pairs) {
      ins.run(p.m.id, p.v.id, (p.m.lat_m + p.v.lat_m) / 2, (p.m.lng_m + p.v.lng_m) / 2,
        Number(p.d.toFixed(3)), `label=${re} nearest-first d=${p.d.toFixed(2)}`);
    }
    db.exec('COMMIT');
    console.log(`\n已删错配 ${wrong.length} 条,写入 ${pairs.length} 对`);
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
db.close?.();
