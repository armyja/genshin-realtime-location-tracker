// 把某个"独立坐标平面"地区的 v3 点迁到它真正的 map_id 上,并重算统一坐标。
//
// 背景:v3_point 里所有点的 map_id 都是 '2'(v3 站是一个全局画布),lat_m/lng_m 是用
//   map 2 那套相似变换算的。对霜月这种米哈游单独出图、且**换了平面**的地区,这组坐标是错的
//   (平均偏 1154px)。不改的话 /api/nearby?map_id=40 查不到任何 v3 数据。
//
// 做的事(按 REGION_MAPS 里已确认换算的地区):
//   1. v3_point:map_id → 该地区的 map_id,lat_m/lng_m 用对应的换算重算(a_v3/b_v3 原样不动)
//   2. my_mark:这些点上的标注 map_id 一起跟过去(否则按 map_id 关联的查询会丢标记)
//   3. mhy_point:该 map_id 的点,a_v3/b_v3 用对应换算重算(爬取时可能用了 map 2 的旧公式)
//   4. point_map:该 map_id 的对齐坐标重算成新平面的中点
//
// 可逆:所有换算都有反向函数,a_v3/b_v3 从不动,所以 --revert 能原样退回去。
//
// 用法:
//   node migrate_region.mjs            # 预览
//   node migrate_region.mjs --apply
//   node migrate_region.mjs --revert --apply
import { openDb, mhyToV3, v3ToMhy, mhy40ToV3, v3ToMhy40, REGION_MAPS, moveV3Marks } from './db.mjs';

const apply = process.argv.includes('--apply');
const revert = process.argv.includes('--revert');
const db = openDb();

const FWD = { v3: (a, b) => v3ToMhy40(a, b), mhy: (a, b) => mhy40ToV3(a, b) };   // map 40 用的
const BACK = { v3: (a, b) => v3ToMhy(a, b), mhy: (a, b) => mhyToV3(a, b) };      // map 2 用的

for (const reg of REGION_MAPS) {
  const { map_id: mid, area_name: area } = reg;
  const to = revert ? '2' : mid;
  const conv = revert ? BACK : FWD;
  console.log(`\n===== ${area}(map_id ${revert ? mid + ' → 2' : '2 → ' + mid})=====`);

  const v3rows = db.prepare('SELECT id, a_v3, b_v3, lat_m, lng_m FROM v3_point WHERE area_name=?').all(area);
  console.log(`  v3_point  ${v3rows.length} 行`);
  const marks = db.prepare(`SELECT COUNT(*) n FROM my_mark k JOIN v3_point v ON v.id=k.point_id
    WHERE k.source='v3' AND v.area_name=?`).get(area).n;
  console.log(`  my_mark   ${marks} 行(v3 侧)`);
  const mhyrows = db.prepare('SELECT id, x_pos, y_pos, a_v3, b_v3, lat_m, lng_m FROM mhy_point WHERE map_id=?').all(revert ? '2' : mid);
  console.log(`  mhy_point ${mhyrows.length} 行(map_id=${revert ? '2' : mid})`);
  const pmrows = db.prepare('SELECT COUNT(*) n FROM point_map WHERE map_id=?').get(revert ? mid : mid).n;
  console.log(`  point_map ${pmrows} 行`);

  if (!apply) continue;

  const upV3 = db.prepare('UPDATE v3_point SET map_id=?, lat_m=?, lng_m=?, updated_at=datetime(\'now\') WHERE id=?');
  const upMhy = db.prepare('UPDATE mhy_point SET a_v3=?, b_v3=?, updated_at=datetime(\'now\') WHERE id=?');
  const upPm = db.prepare('UPDATE point_map SET lat_m=?, lng_m=?, updated_at=datetime(\'now\') WHERE id=?');

  db.exec('BEGIN');
  try {
    for (const r of v3rows) {
      const { x_pos, y_pos } = conv.v3(r.a_v3, r.b_v3);
      upV3.run(to, y_pos, x_pos, r.id);
    }
    const mk = moveV3Marks(db, to, area);            // 撞 UNIQUE 的重复行按 state/mark_time 合并
    for (const r of mhyrows) {
      if (r.x_pos == null || r.y_pos == null) continue;
      const { a_v3, b_v3 } = conv.mhy(r.x_pos, r.y_pos);
      upMhy.run(a_v3, b_v3, r.id);
    }
    // point_map:对齐点 = 两侧的中间;按新平面重算(用 mhy 侧的原生坐标 + v3 侧换算值)
    const linkRows = db.prepare(`SELECT pm.id, m.x_pos, m.y_pos, m.map_id AS mmid, v.a_v3, v.b_v3
      FROM point_map pm JOIN mhy_point m ON m.id=pm.mhy_point_id JOIN v3_point v ON v.id=pm.v3_point_id
      WHERE pm.map_id=?`).all(revert ? mid : mid);
    for (const r of linkRows) {
      const { x_pos, y_pos } = conv.v3(r.a_v3, r.b_v3);
      upPm.run((y_pos + r.y_pos) / 2, (x_pos + r.x_pos) / 2, r.id);
    }
    db.exec('COMMIT');
    console.log(`  已更新:v3 ${v3rows.length} / my_mark ${marks}(迁移 ${mk.moved} 合并 ${mk.merged}) / mhy_point ${mhyrows.length} / point_map ${linkRows.length}`);
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

if (!apply) console.log('\n(加 --apply 才会真的写库;--revert 反向退回 map 2)');

// 结果自检
console.log('\n===== 当前状态 =====');
for (const r of db.prepare('SELECT map_id, COUNT(*) n FROM v3_point GROUP BY map_id').all()) console.log('  v3_point  ', JSON.stringify(r));
for (const r of db.prepare('SELECT map_id, COUNT(*) n FROM my_mark GROUP BY map_id').all()) console.log('  my_mark   ', JSON.stringify(r));
for (const r of db.prepare('SELECT map_id, COUNT(*) n FROM point_map GROUP BY map_id').all()) console.log('  point_map ', JSON.stringify(r));
db.close?.();
