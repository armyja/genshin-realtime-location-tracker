// 把 CACHE_REGIONS 里那些"独立坐标平面"的地区,在库里也归位:
//   v3_point.map_id -> 该地区真正的 map_id,lat_m/lng_m 换成该图原生坐标
//   mhy_point       -> a_v3/b_v3 用该地区自己的 v3<->map 换算重算(爬取时用的是提瓦特那套)
//   my_mark         -> 这些点上的标注跟着换(撞 UNIQUE 的重复行按 state/mark_time 合并,见下)
//   point_map       -> 对齐坐标重算
// 可逆:a_v3/b_v3 从不动,两套换算都有逆。
//
// 用法: node migrate_cache_region.mjs [--apply] [--revert]
import { openDb, CACHE_REGIONS, moveV3Marks } from './db.mjs';

const apply = process.argv.includes('--apply');
const revert = process.argv.includes('--revert');
const db = openDb();

const cx = (w) => ({ re: w.re, im: w.im });
for (const r of CACHE_REGIONS) {
  const M = { re: r.mw_re, im: r.mw_im };          // v3 -> 该图原生
  const T = { re: r.mt_re, im: r.mt_im };
  const inv = 1 / (M.re * M.re + M.im * M.im);
  const Mi = { re: M.re * inv, im: -M.im * inv };  // 该图原生 -> v3
  const Ti = { re: -(Mi.re * T.re - Mi.im * T.im), im: -(Mi.re * T.im + Mi.im * T.re) };

  const v3rows = db.prepare('SELECT id, a_v3, b_v3, map_id FROM v3_point WHERE area_name=?').all(r.area);
  const mhyrows = db.prepare("SELECT id, x_pos, y_pos, map_id FROM mhy_point WHERE map_id=?")
    .all(revert ? '2' : r.map_id);
  const linked = db.prepare("SELECT id FROM point_map WHERE map_id=?").all(r.map_id).length;

  console.log(`\n===== ${r.area}  map_id ${r.map_id} =====`);
  console.log(`  v3_point ${v3rows.length} 行 (现在 map_id=${v3rows[0]?.map_id ?? '-'})`);
  console.log(`  mhy_point ${mhyrows.length} 行 (map_id=${revert ? '2' : r.map_id})`);
  console.log(`  point_map ${linked} 行`);
  console.log(`  v3->map 尺度 ${Math.hypot(M.re, M.im).toFixed(6)}`);
  if (!apply) continue;

  const upV3 = db.prepare("UPDATE v3_point SET map_id=?, lat_m=?, lng_m=?, updated_at=datetime('now') WHERE id=?");
  const upMhy = db.prepare("UPDATE mhy_point SET a_v3=?, b_v3=?, updated_at=datetime('now') WHERE id=?");
  const upLink = db.prepare("UPDATE point_map SET lat_m=?, lng_m=?, updated_at=datetime('now') WHERE id=?");

  const toMap = (a, b) => ({ x: M.re * a - M.im * b + T.re, y: M.im * a + M.re * b + T.im });
  const toV3 = (x, y) => ({ a: Mi.re * (x - T.re) - Mi.im * (y - T.im), b: Mi.im * (x - T.re) + Mi.re * (y - T.im) });

  db.exec('BEGIN');
  try {
    for (const v of v3rows) {
      const m = toMap(v.a_v3, v.b_v3);
      upV3.run(r.map_id, m.y, m.x, v.id);              // 统一口径:lat_m=y, lng_m=x
    }
    const mk = moveV3Marks(db, r.map_id, r.area);
    for (const m of mhyrows) {
      if (m.x_pos == null) continue;
      const v = toV3(m.x_pos, m.y_pos);
      upMhy.run(v.a, v.b, m.id);
    }
    const links = db.prepare(`SELECT pm.id, m.x_pos, m.y_pos, v.a_v3, v.b_v3
      FROM point_map pm JOIN mhy_point m ON m.id=pm.mhy_point_id JOIN v3_point v ON v.id=pm.v3_point_id
      WHERE pm.map_id=?`).all(r.map_id);
    for (const l of links) {
      const m = toMap(l.a_v3, l.b_v3);
      upLink.run((m.y + l.y_pos) / 2, (m.x + l.x_pos) / 2, l.id);
    }
    db.exec('COMMIT');
    console.log(`  已更新 v3 ${v3rows.length} / mhy ${mhyrows.length} / 标注 ${mk.moved}(重复合并 ${mk.merged})/ point_map ${links.length}`);
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
if (!apply) console.log('\n(加 --apply 才写库;--revert 反向退回 map 2)');

console.log('\n===== 当前状态 =====');
for (const x of db.prepare('SELECT map_id, COUNT(*) n FROM v3_point GROUP BY map_id').all()) console.log('  v3_point ', JSON.stringify(x));
for (const x of db.prepare('SELECT map_id, COUNT(*) n FROM mhy_point GROUP BY map_id').all()) console.log('  mhy_point', JSON.stringify(x));
for (const x of db.prepare('SELECT map_id, COUNT(*) n FROM point_map GROUP BY map_id').all()) console.log('  point_map', JSON.stringify(x));
db.close?.();
