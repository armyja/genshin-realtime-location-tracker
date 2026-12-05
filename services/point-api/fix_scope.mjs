// 把 category_map 里 scope='out' 但按名字应该算关注的分类补上。
// category_map 是显式表,优先级高于 SCOPE_RULES —— 所以光改规则不够,老行要一起改。
// 原则:**只加不减**,绝不动已有的非 out 行。
import { openDb, DB_FILE, scopeOf } from './db.mjs';

const db = openDb();
const rows = db.prepare(`SELECT id, map_id, mhy_label_id, mhy_label_name, mhy_top, scope, note
  FROM category_map ORDER BY scope, mhy_label_name`).all();

const willAdd = [], willRemove = [];
for (const r of rows) {
  if (!r.mhy_label_name) continue;          // 只动真有分类名的行,mhy_label_id IS NULL 的默认行不碰
  const want = scopeOf(r.mhy_label_name, r.mhy_top);
  if (r.scope === want) continue;
  if (want !== 'out') willAdd.push({ ...r, want });
  else willRemove.push({ ...r, want });
}

console.log(`category_map 共 ${rows.length} 行`);
console.log(`\n=== 会从 out 变成关注(${willAdd.length} 行)===`);
for (const r of willAdd) console.log(`  ${r.scope} -> ${r.want}   [${r.mhy_label_id}] ${r.mhy_label_name}  (top=${r.mhy_top})`);

if (willRemove.length) {
  console.log(`\n=== 规则说该变 out,但**不动**(${willRemove.length} 行,只加不减)===`);
  for (const r of willRemove.slice(0, 20)) console.log(`  (跳过) ${r.scope} -> ?   [${r.mhy_label_id}] ${r.mhy_label_name}`);
}

if (process.argv.includes('--apply') && willAdd.length) {
  const st = db.prepare(`UPDATE category_map SET scope=?, updated_at=datetime('now') WHERE id=?`);
  db.exec('BEGIN');
  try {
    for (const r of willAdd) st.run(r.want, r.id);
    db.exec('COMMIT');
    console.log(`\n已更新 ${willAdd.length} 行`);
  } catch (e) { db.exec('ROLLBACK'); throw e; }
} else if (willAdd.length) {
  console.log('\n(加 --apply 才会真的写库)');
}
db.close?.();
