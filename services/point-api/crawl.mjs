// ---------------------------------------------------------------
//  Genshin Real-time Location Tracker / point API / crawl.mjs
//  命令行抓取/维护工具
//    node crawl.mjs all                 # 抓两站全量点位
//    node crawl.mjs mhy                 # 只抓米哈游(约 8.8 万点)
//    node crawl.mjs mhy --labels 13,186 # 只抓指定一级分类(露天宝箱/解谜宝箱)
//    MHY_COOKIE=... node crawl.mjs mhy # 可选读取账号可见的官方点位名称
//    node crawl.mjs v3  --areas 6,1     # 只抓指定叶子地区 id
//    node crawl.mjs link --tol 8        # 自动生成两站点位映射
//    node crawl.mjs stats               # 打印统计
//    node crawl.mjs mhy-info             # 抓米哈游点位描述(免登录,约 8.8 万条,可中断续跑)
//    node crawl.mjs link-desc            # 用「描述相似度+距离」补匹配(--apply 才写库)
//    node crawl.mjs backfill-desc       # 给历史标注回填描述快照
//    node crawl.mjs desc-raw 56          # 看某点位存的原始详情响应
//    node crawl.mjs slim                # 丢弃 raw_json 并 VACUUM(库体积约减半)
//    node crawl.mjs export mhy_point csv > mhy.csv
// ---------------------------------------------------------------
import { openDb, DB_FILE, stats, upsertMhyPoints, upsertV3Points, autoLink, linkByDescription, mhyNeedDesc, setMhyDesc, descProgress } from './db.mjs';
import { crawlMhy, crawlV3, crawlMhyPointInfo } from './crawler.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'stats';
const flag = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};
const db = openDb();
const log = (m) => console.log(m);

if (cmd === 'stats') {
  console.log(JSON.stringify(stats(db), null, 1));
} else if (cmd === 'mhy') {
  const labels = flag('labels');
  const t0 = Date.now();
  const pts = await crawlMhy({
    mapId: Number(flag('map', 2)),
    labelIds: labels && labels !== true ? String(labels).split(',').map(Number) : undefined,
    cookie: process.env.MHY_COOKIE || undefined,
    log,
  });
  const n = upsertMhyPoints(db, pts);
  console.log(`米哈游点位写入 ${n} 条,耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} else if (cmd === 'v3') {
  const areas = flag('areas');
  const t0 = Date.now();
  const pts = await crawlV3({
    areaIds: areas && areas !== true ? String(areas).split(',').map(Number) : undefined,
    log,
  });
  const n = upsertV3Points(db, pts);
  console.log(`v3 点位写入 ${n} 条,耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} else if (cmd === 'all') {
  const t0 = Date.now();
  const m = await crawlMhy({ log });
  console.log(`米哈游写入 ${upsertMhyPoints(db, m)} 条`);
  const v = await crawlV3({ log });
  console.log(`v3 写入 ${upsertV3Points(db, v)} 条`);
  console.log(`合计耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} else if (cmd === 'link') {
  console.log(JSON.stringify(autoLink(db, {
    map_id: String(flag('map', 2)),
    tol: Number(flag('tol', 10)),
    requireTitle: flag('title-only', false) === true,
    overwrite: flag('overwrite', false) === true,
  }), null, 1));
} else if (cmd === 'link-desc') {
  // 用「描述相似度 + 距离」补匹配:node crawl.mjs link-desc [--tol 30] [--min-sim 0.35] [--apply]
  const r = linkByDescription(db, {
    map_id: '2',
    tol: Number(flag('tol', 30)),
    minSim: Number(flag('min-sim', 0.35)),
    nameMaxDist: Number(flag('name-max-dist', 6)),
    scopes: flag('scopes') ? (String(flag('scopes')) === 'all' ? [] : String(flag('scopes')).split(',')) : ['chest', 'challenge', 'oculus'],
    onlyUnmatched: flag('all', false) !== true,
    apply: flag('apply', false) === true,
  });
  console.log(`扫描 ${r.scannedMhy} 个有描述的米哈游点(库内 v3 ${r.scannedV3})`);
  console.log(`候选配对 ${r.candidates} 条 = sim≥0.55 有 ${r.bySim} + sim 0.35~0.55 有 ${r.bySim35} + 纯同名(≤${Number(flag('name-max-dist', 6))}单位)有 ${r.byNameOnly}`);
  console.log(r.written ? `已写入 ${r.written} 条到 point_map` : '(dry-run,未写库;加 --apply 才写)');
  for (const s of r.samples) console.log(`  mhy#${s.mhy} ↔ v3#${s.v3}  d=${s.d} conf=${s.conf} ${s.note}`);
} else if (cmd === 'mhy-info') {
  // 抓米哈游点位描述(免登录):node crawl.mjs mhy-info [--delay 250] [--limit 1000] [--scopes all]
  const delay = Math.max(500, Number(flag('delay', 500)));
  const limit = Number(flag('limit', 0)) || 0;
  const scopes = flag('scopes') ? (String(flag('scopes')) === 'all' ? [] : String(flag('scopes')).split(',')) : ['chest', 'challenge', 'oculus'];
  let done = 0, failed = 0, withContent = 0;
  const t0 = Date.now();
  for (;;) {
    if (limit && done >= limit) break;
    const need = mhyNeedDesc(db, { map_id: '2', scopes, limit: Math.min(500, limit ? Math.max(20, limit - done) : 200) });
    if (!need.length) break;
    let buffer = [];
    await crawlMhyPointInfo(need.map((r) => r.id), {
      delay, log,
      shouldStop: () => limit > 0 && done >= limit,
      onItem: (r) => {
        buffer.push({ id: r.id, desc: r.content, img: r.img, at: new Date().toISOString(), raw: r.raw });
        if (r.failed) failed++;
        else { done++; if (r.content && r.content.trim()) withContent++; }
        if (buffer.length >= 25) { setMhyDesc(db, buffer); buffer = []; }
      },
    });
    if (buffer.length) setMhyDesc(db, buffer);
    const p = descProgress(db);
    console.log(`已抓 ${done}(有描述 ${withContent} · 失败 ${failed})· 剩余 ${p.pending} · 用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
  const p = descProgress(db);
  console.log(`完成:本次 ${done} 条(有描述 ${withContent},失败 ${failed});总计 ${p.done}/${p.total} 已抓,其中 ${p.with_content} 有描述、${p.with_img} 有配图`);
} else if (cmd === 'backfill-desc') {
  // 给历史标注回填描述快照(v3 取 v3_point.content,米哈游取 mhy_point.desc_text)
  const a = db.prepare(`UPDATE my_mark SET desc_text = (
      SELECT v.content FROM v3_point v WHERE v.id = my_mark.point_id AND v.map_id = my_mark.map_id)
    WHERE source='v3' AND (desc_text IS NULL OR TRIM(desc_text)='')
      AND EXISTS (SELECT 1 FROM v3_point v WHERE v.id = my_mark.point_id AND v.map_id = my_mark.map_id)`).run().changes;
  const b = db.prepare(`UPDATE my_mark SET desc_text = (
      SELECT p.desc_text FROM mhy_point p WHERE p.id = my_mark.point_id AND p.map_id = my_mark.map_id)
    WHERE source='mhy' AND (desc_text IS NULL OR TRIM(desc_text)='')
      AND EXISTS (SELECT 1 FROM mhy_point p WHERE p.id = my_mark.point_id AND p.map_id = my_mark.map_id
                    AND p.desc_text IS NOT NULL AND TRIM(p.desc_text)<>'')`).run().changes;
  const st = db.prepare(`SELECT source, COUNT(*) n,
      SUM(CASE WHEN desc_text IS NOT NULL AND TRIM(desc_text)<>'' THEN 1 ELSE 0 END) has_desc
    FROM my_mark GROUP BY source`).all();
  console.log(`回填完成:v3 ${a} 条、mhy ${b} 条`);
  console.log('标注描述覆盖:', JSON.stringify(st));
} else if (cmd === 'slim') {
  // 丢弃原始 JSON(占库一半以上体积),保留所有结构化字段
  db.exec('UPDATE mhy_point SET raw_json=NULL; UPDATE v3_point SET raw_json=NULL; UPDATE mhy_point SET desc_raw=NULL;');
  db.exec('VACUUM');
  console.log('已清理 raw_json / desc_raw 并 VACUUM,当前统计:');
  console.log(JSON.stringify(stats(db).counts));
} else if (cmd === 'desc-raw') {
  // 看某个点位的原始详情响应:node crawl.mjs desc-raw 56
  const id = Number(argv[1]);
  const r = db.prepare('SELECT id, title, desc_at, desc_text, desc_raw FROM mhy_point WHERE id=?').get(id);
  if (!r) console.log('没有这个点位:', id);
  else {
    console.log(`#${r.id} ${r.title}  desc_at=${r.desc_at}`);
    console.log('desc_text:', JSON.stringify(r.desc_text));
    console.log('desc_raw :', r.desc_raw || '(空)');
  }
} else if (cmd === 'export') {
  const table = argv[1];
  const fmt = argv[2] || 'json';
  const rows = db.prepare(`SELECT * FROM ${table}`).all();
  if (fmt === 'csv') {
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    console.log([cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n'));
  } else console.log(JSON.stringify(rows, null, 1));
} else {
  console.log('用法:node crawl.mjs [all|mhy|v3|link|stats|slim|export <表> [csv]]  (db=' + DB_FILE + ')');
}
