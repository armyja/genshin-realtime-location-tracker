// 清理「米哈游上已删除」的过期本地快照(2026-09-26 反馈:油猴写回反复报
// 「❌ 写不进去 1 条:104538」):
//   根因:mhy_point 是爬取快照,upsertMhyPoints 只增改不删;点位被作者删除后
//   (point/info 回 -2010 内容不存在),本地差量每轮都想把它写回账号,米哈游拒绝,
//   面板永久挂着失败。实测 104538=-2010,对照正常点 362=retcode 0。
//   注意:不是「玩家自建点」问题 —— 全库 94531 条都有 author_name(观测枢整张图
//   就是玩家逐条记录的),按作者删等于清空点位库;要删的是「源头已不存在」的点。
// 流程(每个 map_id 各自跑):
//   1) 重新全量爬取 crawlMhy(免登录)→ 当前存在的 id 集合;
//   2) 完整性闸门:爬回条数 < 本地的 90% → 判定爬取不完整,中止(防网络抖动误删);
//   3) 本地 − 当前 = 消失点;逐点再问一次 point/info 复核:
//      -2010 = 确认已删;retcode=0 = 还活着(爬取漏了)→ 中止;
//      其他错误(网络/限流)= 说不准 → 中止。宁可不删,不删错。
//   4) --apply 才删:my_mark(source='mhy') + point_map(mhy_point_id) + mhy_point。
//      v3 侧的配对点和标记不动(物理点位在空荧图上还在)。
// 油猴侧另有运行时兜底(yswb_mhy_gone,2026-09-19 起:写失败 → -2010 → 永久跳过),
// 本脚本是库侧根治;两个都上,面板不会再反复报同一条。
// 可重入:删过一遍后 dry-run 恒 0。
//
// 用法: node prune_mhy.mjs [--apply] [--map 2]
import { openDb } from './db.mjs';
import { crawlMhy, fetchMhyPointInfo } from './crawler.mjs';

const apply = process.argv.includes('--apply');
const mapArg = (() => {
  const i = process.argv.indexOf('--map');
  return i >= 0 && process.argv[i + 1] ? String(process.argv[i + 1]) : null;
})();
const db = openDb();
const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const maps = mapArg
  ? [mapArg]
  : db.prepare(`SELECT DISTINCT map_id FROM mhy_point ORDER BY map_id`).all().map((r) => r.map_id);

for (const mapId of maps) {
  const local = db.prepare(`SELECT id FROM mhy_point WHERE map_id=?`).all(mapId);
  const localIds = new Set(local.map((r) => r.id));
  if (!localIds.size) { console.log(`map ${mapId}: 本地无点,跳过`); continue; }

  console.log(`\n== map ${mapId}:本地 ${localIds.size} 条,重新全量爬取…`);
  const pts = await crawlMhy({ mapId: Number(mapId), log });
  const curIds = new Set(pts.map((p) => p.id));

  // 闸门 1:完整性 —— 爬回的比本地少太多 = 爬取本身出了问题,不是点被删了
  if (curIds.size < localIds.size * 0.9) {
    console.error(`  ✗ 爬回 ${curIds.size} < 本地 ${localIds.size} 的 90%,判定爬取不完整,中止整个脚本`);
    process.exit(1);
  }

  const gone = [...localIds].filter((id) => !curIds.has(id));
  console.log(`  当前存在 ${curIds.size} 条,消失 ${gone.length} 条`);

  // 闸门 2:逐点复核 —— 每条都必须亲耳听到 -2010 才算数
  const confirmed = [];
  for (const id of gone) {
    let alive = false;
    try {
      await fetchMhyPointInfo(id, { mapId: Number(mapId) });
      alive = true;                       // 还活着 → 爬取漏了,不能删
    } catch (e) {
      if (!String(e.message).includes('-2010')) {
        console.error(`  ✗ #${id} 复核拿不准(${e.message}),中止;不删任何东西`);
        process.exit(1);
      }
    }
    if (alive) {
      console.error(`  ✗ #${id} 复核显示还活着(retcode=0),说明爬取有漏,中止;不删任何东西`);
      process.exit(1);
    }
    confirmed.push(id);
    await sleep(150);
  }

  if (!confirmed.length) { console.log('  没有过期点'); continue; }

  const inMarks = db.prepare(
    `SELECT COUNT(*) c FROM my_mark WHERE source='mhy' AND map_id=? AND point_id IN (${confirmed.map(() => '?').join(',')})`
  ).get(mapId, ...confirmed).c;
  console.log(`  确认已删 ${confirmed.length} 条(其中我的标注 ${inMarks} 条,写回差量将不再包含它们)`);
  const sample = db.prepare(
    `SELECT id, title, label_name, author_name, ctime FROM mhy_point
     WHERE map_id=? AND id IN (${confirmed.map(() => '?').join(',')}) LIMIT 30`
  ).all(mapId, ...confirmed);
  for (const r of sample) console.log(`    mhy#${r.id} ${r.title ?? ''} (${r.label_name ?? ''}) 作者 ${r.author_name ?? '?'} 建于 ${r.ctime ?? '?'}`);
  if (confirmed.length > sample.length) console.log(`    …共 ${confirmed.length} 条`);

  if (!apply) { console.log('  (预览;--apply 才写库)'); continue; }

  const delMark = db.prepare(`DELETE FROM my_mark WHERE source='mhy' AND map_id=? AND point_id=?`);
  const delLink = db.prepare(`DELETE FROM point_map WHERE mhy_point_id=?`);
  const delPoint = db.prepare(`DELETE FROM mhy_point WHERE id=? AND map_id=?`);
  db.exec('BEGIN');
  try {
    for (const id of confirmed) {
      delMark.run(mapId, id);
      delLink.run(id);
      delPoint.run(id, mapId);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const left = db.prepare(`SELECT COUNT(*) c FROM mhy_point WHERE map_id=?`).get(mapId).c;
  console.log(`  ✓ 已删 ${confirmed.length} 条 → map ${mapId} 剩 ${left} 条`);
}

console.log('\n完成' + (apply ? '' : '(预览;--apply 才写库)'));
