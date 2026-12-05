// 把 category_map 里"名字/大类是怪物、却被算成关注点"的分类降回 out。
// 起因:用户看到悬浮窗候选列表里老是出现「发条机关」—— 那四个字连起来是怪物名,
//       不是宝箱/神瞳那类待收集的点。根因是 SCOPE_RULES 里的 /机关/ 太宽,
//       而 category_map 是显式表(优先级高于规则),光改规则不改老行没用。
//
// 与 fix_scope.mjs 的分工:那个是"只加不减",这个是**只减**,且只针对下面两个明确的怪物判据,
// 绝不误伤 压力机关 / 火炬机关 / 机关立方 / 风车机关 / 显像机关 / 荒芒机关 这些真解谜装置。
import { openDb, scopeOf, SCOPE_DENY } from './db.mjs';

const db = openDb();
const rows = db.prepare(`SELECT id, map_id, mhy_label_id, mhy_label_name, mhy_top, scope, note
  FROM category_map ORDER BY mhy_label_name`).all();

const hits = rows.filter((r) =>
  r.mhy_label_name && r.scope !== 'out' &&
  (r.mhy_top === '敌人' || SCOPE_DENY.test(r.mhy_label_name)));

console.log(`category_map 共 ${rows.length} 行,命中怪物判据且当前非 out 的 ${hits.length} 行:`);
for (const r of hits) {
  console.log(`  [${r.mhy_label_id}] ${r.mhy_label_name}\ttop=${r.mhy_top}\t${r.scope} -> out\t(改名后 want=${scopeOf(r.mhy_label_name, r.mhy_top)})`);
}

if (process.argv.includes('--apply')) {
  const st = db.prepare(`UPDATE category_map SET scope='out', updated_at=datetime('now') WHERE id=?`);
  db.exec('BEGIN');
  try {
    for (const r of hits) st.run(r.id);
    db.exec('COMMIT');
    console.log(`\n已更新 ${hits.length} 行`);
  } catch (e) { db.exec('ROLLBACK'); throw e; }
} else {
  console.log('\n(加 --apply 才会真的写库)');
}
db.close?.();
