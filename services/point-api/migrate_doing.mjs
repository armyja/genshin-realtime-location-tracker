// 进行中(doing)状态停用(2026-09-25 反馈:「进行中的状态不需要了」):
//   my_mark.state='doing' 的行整体改成「未完成」—— 和没标过的点一样
//   (marked=0 / state='none' / mark_time=NULL,与 applyMarkState('none') 的落库口径一致)。
//   附近点位的「未完成」口径是 state !== 'done',所以这些点仍会被列出、仍计入
//   「附近 N 处未完成」,只是不再有中间态。
// 写入侧已归一化(applyMarkState 收到 doing 按 none 写,旧版 APK 的按钮不会再产生
// doing 行),本脚本只清存量。可重入:跑过一遍后 WHERE 恒 0 行。
// 不可逆 —— 原 mark_time 不留(状态本身已废弃,行本身保留)。
//
// 用法: node migrate_doing.mjs [--apply]
import { openDb } from './db.mjs';

const apply = process.argv.includes('--apply');
const db = openDb();

const rows = db.prepare(`SELECT id, source, map_id, point_id, title, marked, mark_time
  FROM my_mark WHERE state='doing'`).all();
console.log(`doing 存量 ${rows.length} 行`);
for (const r of rows) {
  console.log(`  #${r.id} ${r.source}:${r.map_id}/${r.point_id} ${r.title ?? ''}`
    + ` marked=${r.marked} ${r.mark_time ?? ''}`);
}
if (!apply) { console.log('(预览;--apply 才写库)'); process.exit(0); }
if (rows.length === 0) { console.log('(没有存量,无需迁移)'); process.exit(0); }

const r = db.prepare(`UPDATE my_mark SET marked=0, state='none', mark_time=NULL
  WHERE state='doing'`).run();
console.log(`已迁移 ${r.changes} 行 -> 未完成 (marked=0 / state='none')`);
const left = db.prepare(`SELECT COUNT(*) c FROM my_mark WHERE state='doing'`).get().c;
console.log(`复核:剩 doing ${left} 行`);
