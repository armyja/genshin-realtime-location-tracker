// 给"独立坐标平面"的地区做配对(霜月 40 / 旧日之海 34 / 远古圣山 36 / 渊下宫 7 /
// 地下矿区 9 / 空之神殿 37)。
//
// 为什么不能直接用 autoLink:autoLink 按 map_id 分别查 mhy_point 和 v3_point,依赖
// v3_point.lat_m/lng_m —— 那是重爬时用 map 2 那套常数算的,对独立平面地区是错的。
// 这里先按 cache_region 的 mw/mt(与 upsertV3Points 归位时同一组常数)把各地区的
// a_v3/b_v3 换到该图原生平面,再喂给同一个 autoLink。
//
// 2026-09-25 泛化:原先写死 v3ToMhy40 + V3_REGION_MAPS(只有霜月),map 7/9/37 拟合入表后
// 改为查 CACHE_REGIONS(按 map_id 可有多个地区,各自用自己的变换,合并进同一个配对池)。
//
// 用法:
//   node link_region.mjs 40              # 预览
//   node link_region.mjs 40 --apply      # 真的写库(point_map.map_id='40')
//   node link_region.mjs 40 --tol=8
import { openDb, autoLink, CACHE_REGIONS } from './db.mjs';

const mapId = String(process.argv[2] || '40');
const regs = CACHE_REGIONS.filter((r) => r.map_id === mapId && r.mw_re != null);
if (!regs.length) {
  console.error(`cache_region 里没有 map_id=${mapId} 的行(已登记:${CACHE_REGIONS.map((r) => r.map_id).join(',')})`);
  process.exit(1);
}
const tol = Number((process.argv.find((a) => a.startsWith('--tol=')) || '').slice(6)) || 10;
const apply = process.argv.includes('--apply');

const db = openDb();

const mhyRows = db.prepare(`SELECT id, title, label_name, label_id, lat_m, lng_m
  FROM mhy_point WHERE map_id=?`).all(mapId);
if (!mhyRows.length) {
  console.error(`mhy_point 里没有 map_id=${mapId} 的点,先 node crawl.mjs mhy --map ${mapId}`);
  process.exit(1);
}
// v3 侧:按 area_name 取,用该地区自己的 mw/mt 换算到图原生(与 upsertV3Points 归位同一组)
const v3Rows = [];
for (const reg of regs) {
  const raw = db.prepare(`SELECT id, title, item_name, type_name, a_v3, b_v3
    FROM v3_point WHERE area_name=?`).all(reg.area);
  for (const r of raw) {
    v3Rows.push({
      id: r.id, title: r.title, item_name: r.item_name, type_name: r.type_name,
      lng_m: reg.mw_re * r.a_v3 - reg.mw_im * r.b_v3 + reg.mt_re,
      lat_m: reg.mw_im * r.a_v3 + reg.mw_re * r.b_v3 + reg.mt_im,
    });
  }
}

console.log(`map_id=${mapId}(${regs.map((r) => r.area).join('+')})  mhy ${mhyRows.length} 点  v3 ${v3Rows.length} 点  tol=${tol}`);

const r = autoLink(db, {
  map_id: mapId, tol, strongDist: 6, scopes: null, // 不限范围:先把全部能配的都配上
  mhyRows, v3Rows, overwrite: apply, dryRun: !apply,
});
console.log(`\n候选池 ${r.candidates} 对 → ${apply ? '写库' : '预览(未写库)'} ${apply ? r.written : ''} (其中同名 ${r.titleMatched},坐标 ${r.candidates - r.titleMatched})`);
console.log(`tol 内有候选的 mhy 点 ${r.withinTol};被 strongDist 拦掉 ${r.farNoName};一对一挤掉 ${r.droppedByOneToOne}`);
console.log(`关注范围内被跳过的分类:${JSON.stringify(r.skippedOutOfScope || [])}`);

const dist = db.prepare(`SELECT distance d FROM point_map WHERE map_id=?`).all(mapId).map((x) => x.d).sort((a, b) => a - b);
if (dist.length) {
  const q = (p) => dist[Math.floor(p * (dist.length - 1))];
  console.log(`\n配对距离(单位=米): 1% ${q(0.01).toFixed(2)}  中位 ${q(0.5).toFixed(2)}  90% ${q(0.9).toFixed(2)}  99% ${q(0.99).toFixed(2)}  最大 ${dist[dist.length - 1].toFixed(2)}`);
}
const both = db.prepare(`SELECT COUNT(*) n FROM point_map pm
  JOIN mhy_point m ON m.id=pm.mhy_point_id JOIN v3_point v ON v.id=pm.v3_point_id
  WHERE pm.map_id=?`).get(mapId).n;
console.log(`point_map 里 map_id=${mapId} 的配对:${both} 对`);

const samples = db.prepare(`SELECT m.label_name lm, m.title tm, v.title tv, v.item_name iv, pm.distance d, pm.match_type t
  FROM point_map pm JOIN mhy_point m ON m.id=pm.mhy_point_id JOIN v3_point v ON v.id=pm.v3_point_id
  WHERE pm.map_id=? ORDER BY pm.distance DESC LIMIT 12`).all(mapId);
console.log('\n距离最大的 12 对(人工看一眼像不像):');
for (const s of samples) console.log(`  ${s.d.toFixed(1).padStart(6)} m  [${s.t}] mhy=${s.lm}/${s.tm}  v3=${s.tv || s.iv}`);

if (!apply) console.log('\n(加 --apply 才会真的写库)');
db.close?.();
