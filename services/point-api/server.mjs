// ---------------------------------------------------------------
//  Genshin Real-time Location Tracker / local point API
//  本地 SQLite 同步服务(零依赖:node:http + node:sqlite)
//    node server.mjs            默认 http://127.0.0.1:8787
//    YSMAP_PORT / YSMAP_DB      端口 / 数据库文件
//  仅监听回环地址,不对外网开放。
// ---------------------------------------------------------------
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, DB_FILE, stats, upsertMhyPoints, upsertV3Points, upsertMarks, upsertMarkIds, upsertLinks, autoLink, readOnlyQuery, buildCategoryMap, setMhyDesc, mhyNeedDesc, descStats, descProgress, linkByDescription, upsertMhySpots, linkSpotsToPoints, spotStats, applyMarkState, nearbyPoints, marksSnapshot, marksByKeys } from './db.mjs';
import { crawlMhy, crawlV3, mhyLabelTree, crawlMhyPointInfo, fetchMhyPointInfo } from './crawler.mjs';
import { createDescAuto } from './descauto.mjs';

/** 米哈游分类 → 一级大类 的映射(用于分类对照表兜底) */
async function mhyLabelTops(db, mapId = '2') {
  const { flat } = await mhyLabelTree(Number(mapId));
  return new Map(flat.map((l) => [l.id, l.path[0] || l.name]));
}

/** v3 归一分类的 CASE 表达式(与 schema.sql 里的 v3_point_cat 视图保持一致,用 t. 前缀) */
const V3_CAT_SQL = `CASE
  WHEN t.title LIKE '%宝箱%' THEN '宝箱类'
  WHEN t.type_name IS NOT NULL THEN t.type_name
  WHEN t.title LIKE '%击败魔物%' OR t.title LIKE '%直接开启%' OR t.title LIKE '%特殊方式%'
    OR t.title LIKE '%束缚%' OR t.title LIKE '%击碎%' OR t.title LIKE '%挖掘%' THEN '宝箱类'
  WHEN t.title LIKE '%仙灵%' OR t.title LIKE '%挑战%' OR t.title LIKE '%机关%'
    OR t.title LIKE '%石碑%' OR t.title LIKE '%方碑%' OR t.title LIKE '%种子%'
    OR t.title LIKE '%谜%' THEN '解谜类'
  ELSE '无type' END`;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.YSMAP_PORT || 8787);
const HOST = '127.0.0.1';

const db = openDb();
const startedAt = new Date().toISOString();

const T = {
  mhy_point: 'mhy_point',
  v3_point: 'v3_point',
  my_mark: 'my_mark',
  point_map: 'point_map',
};

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    // 关键:Chrome 的「本地网络访问」检查(PNA)要求回环地址显式放行,
    // 否则 https 页面(act.mihoyo.com / v3.yuanshen.site)直连 127.0.0.1 会被拦。
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store',
  });
  res.end(body);
};

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 64 * 1024 * 1024) { reject(new Error('请求体过大(>64MB)')); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return resolve({});
    try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON 解析失败:' + e.message)); }
  });
  req.on('error', reject);
});

const toCsv = (rows) => {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
};

const rowsOf = (sql, params = []) => db.prepare(sql).all(...params);

// ---------------------------------------------------------------
// ---------------------------------------------------------------
// 同步模式中继:两个地图页来自不同源(act.mihoyo.com / v3.yuanshen.site),
// BroadcastChannel / localStorage 都跨不过去,所以用本地服务当转发枢纽。
// 纯内存环形缓冲,不落库。
// ---------------------------------------------------------------
const relays = new Map(); // channel -> { seq, events: [] }
const RELAY_KEEP = 60;

// 描述爬取任务(单例,后台跑,可查询进度/停止)
let infoJob = { running: false, done: 0, failed: 0, withContent: 0, lastMsg: '未开始' };

// 「顺手补描述」:查附近点位时,把还没抓过描述的点位丢进低优先级后台队列。
// 手动全量爬虫在跑时让路(见 descauto.mjs 开头的取舍说明)。
const descAuto = createDescAuto({
  db, fetchInfo: fetchMhyPointInfo, setMhyDesc,
  busy: () => infoJob.running,
  log: (m) => console.log(m),
});

// ---------------------------------------------------------------
// 标记版本号 + 增量变更日志
//   两个网页端(act.mihoyo.com / v3.yuanshen.site)跨不了源,只能靠本地服务中转:
//   它们带着自己已同步到的 rev 来问 /api/marks/since?rev=N,只拿 N 之后那几条。
//   (全量快照 3415 条约 615KB;一次「已完成」的增量只有 2 条、约 0.5KB。)
//
//   一次写入操作(哪怕改了 500 行)共用同一个 rev —— 客户端只要 rev>N 的全部条目即可,
//   不需要服务端做逐条游标。日志满了就按「整批」丢,保证不会只丢半批导致漏同步。
// ---------------------------------------------------------------
const CLOG_MAX = 4000;        // 超过就丢最老的整批
const CLOG_BIGOP = 1000;      // 单次操作超过这么多行,干脆作废日志(让客户端拉一次全量)
let markRev = 1;
let markRevAt = Date.now();
let markRevWhy = null;
let changelog = [];           // [{rev, source, point_id, title, cat, lat, lng, a, b, state, at}]
let clogMin = 0;              // 日志能覆盖到的最小 rev(0 = 空,客户端必须拉全量)

/** 记一次标记写入:pairs = ['mhy:31326', 'v3:25584', …] */
function pushMarkChanges(db, pairs, why, map_id = '2') {
  markRev++;
  markRevAt = Date.now();
  markRevWhy = why || null;
  const keys = [...new Set((pairs || []).filter((k) => k != null && k !== '').map(String))];
  if (!keys.length) { changelog = []; clogMin = markRev; return markRev; }
  const rows = marksByKeys(db, keys, map_id);
  if (rows.length > CLOG_BIGOP) { changelog = []; clogMin = markRev; return markRev; }
  for (const r of rows) changelog.push({ rev: markRev, map_id: String(map_id), ...r });
  while (changelog.length > CLOG_MAX) {          // 整批整批地丢
    const r0 = changelog[0].rev;
    while (changelog.length && changelog[0].rev === r0) changelog.shift();
  }
  clogMin = changelog.length ? changelog[0].rev : markRev;
  return markRev;
}

/** 作废日志(清库之类) */
const resetChangelog = (why) => {
  markRev++; markRevAt = Date.now(); markRevWhy = why || null;
  changelog = []; clogMin = markRev;
};

const getRelay = (channel) => {
  if (!relays.has(channel)) relays.set(channel, { seq: 0, events: [] });
  return relays.get(channel);
};

const routes = {
  // ===== 同步模式(两页联动)中继 =====
  'POST /api/relay/publish': async (q, body) => {
    const r = getRelay(body.channel || 'default');
    const ev = {
      seq: ++r.seq,
      from: body.from || null,
      t: Date.now(),
      kind: body.kind || 'view',
      x: body.x ?? null,       // 米哈游口径 X(= 游戏 X / 官方 x_pos)
      z: body.z ?? null,       // 米哈游口径 Z(= 游戏 Z / 官方 y_pos)
      zoom: body.zoom ?? null, // 归一后的缩放(mhy 口径)
    };
    r.events.push(ev);
    if (r.events.length > RELAY_KEEP) r.events.shift();
    return { seq: ev.seq };
  },

  'GET /api/relay/poll': (q) => {
    const r = getRelay(q.channel || 'default');
    const since = Number(q.since) || 0;
    // since=0 表示“刚打开同步”:只对齐序号,不回放历史,避免刚开就被拖走
    if (since <= 0) return { seq: r.seq, events: [] };
    const events = r.events.filter((e) => e.seq > since && e.from !== q.from);
    return { seq: r.seq, events, clients: r.events.length ? r.events[r.events.length - 1].from : null };
  },

  'GET /api/health': () => ({
    ok: true,
    service: 'genshin-realtime-location-tracker local point api',
    version: '1.0.0',
    db: DB_FILE,
    startedAt,
    now: new Date().toISOString(),
    tables: T,
  }),

  'GET /api/stats': () => stats(db),

  // ===== 点位:mhy =====
  'GET /api/points/mhy': (q) => {
    const where = ['map_id = ?'];
    const params = [q.map_id || '2'];
    if (q.label_id) { where.push('label_id = ?'); params.push(Number(q.label_id)); }
    if (q.area_id) { where.push('area_id = ?'); params.push(Number(q.area_id)); }
    if (q.q) { where.push('(title LIKE ? OR floor_name LIKE ?)'); params.push(`%${q.q}%`, `%${q.q}%`); }
    if (q.bbox) {
      const [x1, y1, x2, y2] = q.bbox.split(',').map(Number);
      where.push('x_pos BETWEEN ? AND ? AND y_pos BETWEEN ? AND ?');
      params.push(Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2));
    }
    const limit = Math.min(Number(q.limit) || 1000, 50000);
    const offset = Number(q.offset) || 0;
    const rows = rowsOf(`SELECT id,map_id,label_id,label_name,area_id,floor_id,floor_name,title,nick_name,
        x_pos,y_pos,lat_m,lng_m,a_v3,b_v3,z_level,author_name,ctime
      FROM mhy_point WHERE ${where.join(' AND ')} ORDER BY id LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = db.prepare(`SELECT COUNT(*) c FROM mhy_point WHERE ${where.join(' AND ')}`).get(...params).c;
    return { total, limit, offset, rows };
  },

  // ===== 点位:v3 =====
  'GET /api/points/v3': (q) => {
    const where = ['map_id = ?'];
    const params = [q.map_id || '2'];
    if (q.type_id) { where.push('type_id = ?'); params.push(Number(q.type_id)); }
    if (q.area_id) { where.push('area_id = ?'); params.push(Number(q.area_id)); }
    if (q.q) { where.push('(title LIKE ? OR item_name LIKE ?)'); params.push(`%${q.q}%`, `%${q.q}%`); }
    const limit = Math.min(Number(q.limit) || 1000, 50000);
    const offset = Number(q.offset) || 0;
    const rows = rowsOf(`SELECT id,map_id,area_id,area_name,item_id,item_name,type_id,type_name,title,marker_stamp,
        a_v3,b_v3,lat_m,lng_m,refresh_time,hidden_flag
      FROM v3_point WHERE ${where.join(' AND ')} ORDER BY id LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = db.prepare(`SELECT COUNT(*) c FROM v3_point WHERE ${where.join(' AND ')}`).get(...params).c;
    return { total, limit, offset, rows };
  },

  // 视野内的点位 ID 标签(地图上直接显示 mhy id / v3 id)
  //   bbox 用米哈游统一口径 x1,y1,x2,y2 —— 两张表都有 lat_m/lng_m,可直接比较
  //   site=mhy → 以米哈游点位为准并带出配对的 v3 id;site=v3 反之
  'GET /api/labels': (q) => {
    const mapId = q.map_id || '2';
    const site = q.site === 'v3' ? 'v3' : 'mhy';
    const bb = String(q.bbox || '').split(',').map(Number);
    if (bb.length !== 4 || bb.some((v) => !isFinite(v))) throw new Error('bbox 需要 x1,y1,x2,y2');
    const x1 = Math.min(bb[0], bb[2]), x2 = Math.max(bb[0], bb[2]);
    const y1 = Math.min(bb[1], bb[3]), y2 = Math.max(bb[1], bb[3]);
    const limit = Math.min(Number(q.limit) || 800, 5000);
    const scopes = q.scopes && q.scopes !== 'all' ? String(q.scopes).split(',') : null;
    const ph = scopes ? scopes.map(() => '?').join(',') : '';
    const scopeFilterMhy = scopes
      ? `AND EXISTS (SELECT 1 FROM category_map c WHERE c.mhy_label_id = t.label_id
           AND c.scope IN (${ph}))`
      : '';
    // v3 侧:要么已配到关注范围内的米哈游点,要么自身就是宝箱类/解谜类
    // (不用“对手分类并集”,那样 见闻/矿石 之类会把一切都放进来,等于不过滤)
    const scopeFilterV3 = scopes
      ? `AND (
           v3cat IN ('宝箱类','解谜类')
           OR EXISTS (SELECT 1 FROM mhy_point m JOIN category_map c2 ON c2.mhy_label_id = m.label_id
                       WHERE m.id = mhy_id AND c2.scope IN (${ph}))
         )`
      : '';
    const params = scopes ? [...scopes] : [];            // 米哈游侧:一条 EXISTS
    const paramsV3 = scopes ? [...scopes] : [];          // v3 侧:一条 EXISTS

    const rows = site === 'mhy'
      ? rowsOf(`SELECT t.id AS mhy_id, pm.v3_point_id AS v3_id, t.y_pos AS lat, t.x_pos AS lng,
             t.lat_m, t.lng_m, t.title, t.label_name AS cat
           FROM mhy_point t LEFT JOIN point_map pm ON pm.mhy_point_id = t.id
          WHERE t.map_id = ? AND t.lng_m BETWEEN ? AND ? AND t.lat_m BETWEEN ? AND ?
          ${scopeFilterMhy} LIMIT ?`,
      [mapId, x1, x2, y1, y2, ...params, limit])
      : rowsOf(`SELECT id AS v3_id, mhy_id, lat, lng, lat_m, lng_m, title, cat FROM (
             SELECT t.id, pm.mhy_point_id AS mhy_id, t.a_v3 AS lat, t.b_v3 AS lng,
                    t.lat_m, t.lng_m, t.title, t.type_name AS cat,
                    ${V3_CAT_SQL} AS v3cat
               FROM v3_point t LEFT JOIN point_map pm ON pm.v3_point_id = t.id
              WHERE t.map_id = ? AND t.lng_m BETWEEN ? AND ? AND t.lat_m BETWEEN ? AND ?
           ) WHERE 1=1 ${scopeFilterV3} LIMIT ?`,
      [mapId, x1, x2, y1, y2, ...paramsV3, limit]);
    return { site, bbox: [x1, y1, x2, y2], count: rows.length, limit, rows };
  },

  // 用「描述相似度 + 距离」再匹配一轮(dry-run 默认不写库)
  'POST /api/link/desc': async (q, body) => linkByDescription(db, {
    map_id: body.map_id || '2',
    tol: Number(body.tol ?? 30),
    minSim: Number(body.minSim ?? 0.35),
    scopes: body.scopes === 'all' ? [] : (Array.isArray(body.scopes) ? body.scopes : ['chest', 'challenge', 'oculus']),
    onlyUnmatched: body.onlyUnmatched !== false,
    apply: body.apply === true,
    limit: Number(body.limit || 0),
  }),

  // ===== 米哈游点位描述:服务端后台爬(免登录,走 /v1/map/point/info)=====
  'POST /api/points/mhy/desc-crawl': async (q, body) => {
    if (infoJob.running) return { job: infoJob, note: '已在跑' };
    const delay = Math.max(80, Number(body.delay ?? 250));
    const limit = Math.max(0, Number(body.limit ?? 0));       // 0 = 不限,一直跑到没有再待抓的
    const batch = Math.min(500, Math.max(20, Number(body.batch ?? 200)));
    // 优先级:默认先抓“两站没配上对的宝箱”——这类最需要描述来人工判断
    const PRIO = {
      'chest-unmatched': { scopes: ['chest'], unmatchedOnly: true },
      unmatched: { scopes: ['chest', 'challenge', 'oculus'], unmatchedOnly: true },
      scoped: { scopes: ['chest', 'challenge', 'oculus'], unmatchedOnly: false },
      all: { scopes: [], unmatchedOnly: false },
    };
    const prio = PRIO[body.priority] ? body.priority : (body.priority ? 'scoped' : 'chest-unmatched');
    const cfg = PRIO[prio];
    const scopes = Array.isArray(body.scopes) ? body.scopes : cfg.scopes;
    const unmatchedOnly = body.unmatched === undefined ? cfg.unmatchedOnly : !!body.unmatched;
    infoJob = {
      running: true, startedAt: new Date().toISOString(), delay, limit, scopes, unmatchedOnly, priority: prio,
      done: 0, failed: 0, withContent: 0, stop: false, lastMsg: '启动中…',
    };
    (async () => {
      const log = (m) => { infoJob.lastMsg = m; };
      let buffer = [];
      const flush = () => { if (buffer.length) { setMhyDesc(db, buffer); buffer = []; } };
      try {
        while (!infoJob.stop) {
          if (limit && infoJob.done >= limit) break;
          // 每批不超过剩余额度,否则 limit 要等整批跑完才生效
          const want = limit ? Math.min(batch, limit - infoJob.done) : batch;
          const need = mhyNeedDesc(db, { map_id: '2', scopes, unmatchedOnly, limit: want });
          if (!need.length) break;
          await crawlMhyPointInfo(need.map((r) => r.id), {
            delay, log,
            shouldStop: () => infoJob.stop || (limit > 0 && infoJob.done >= limit),
            onItem: (r) => {                       // 抓一条记一条:进度实时,每 25 条落一次库
              buffer.push({ id: r.id, desc: r.content, img: r.img, at: new Date().toISOString(), raw: r.raw });
              if (r.failed) infoJob.failed++;
              else {
                infoJob.done++;
                if (r.content && r.content.trim()) infoJob.withContent++;
              }
              if (buffer.length >= 25) flush();
              const p = descProgress(db);
              infoJob.progress = p;
              log(`已抓 ${infoJob.done} · 有描述 ${infoJob.withContent} · 失败 ${infoJob.failed} · 剩余 ${p.pending - buffer.length}`);
            },
          });
          flush();
          infoJob.progress = descProgress(db);
        }
        infoJob.running = false;
        infoJob.finishedAt = new Date().toISOString();
        infoJob.lastMsg = infoJob.stop ? '已停止(再点一次可继续)' : '全部完成';
      } catch (e) {
        infoJob.running = false;
        infoJob.error = e.message;
        infoJob.lastMsg = '出错中止:' + e.message;
      }
    })();
    return { job: infoJob };
  },

  'GET /api/points/mhy/desc-crawl': () => ({ job: infoJob, progress: descProgress(db, '2') }),

  'POST /api/points/mhy/desc-crawl/stop': () => {
    if (infoJob.running) { infoJob.stop = true; return { stopping: true, job: infoJob }; }
    return { job: infoJob, note: '当前没有在跑' };
  },

  'GET /api/desc/progress': (q) => descProgress(db, q.map_id || '2'),

  // ===== 米哈游「标点」(spot):名称/昵称/备注,按 kind 批量抓 =====
  'POST /api/spots/import': async (q, body) => {
    const spots = body.spots || [];
    if (!Array.isArray(spots) || !spots.length) throw new Error('需要 spots 数组');
    const written = upsertMhySpots(db, spots.map((s) => ({ ...s, map_id: s.map_id ?? body.map_id ?? '2' })));
    const link = body.link === false ? null : linkSpotsToPoints(db, { map_id: body.map_id || '2' });
    return { written, linked: link ? link.linked : 0, stats: spotStats(db, body.map_id || '2') };
  },

  'GET /api/spots': (q) => {
    const where = ['map_id = ?'];
    const params = [q.map_id || '2'];
    if (q.kind_id) { where.push('kind_id = ?'); params.push(Number(q.kind_id)); }
    if (q.q) { where.push('(name LIKE ? OR nick_name LIKE ? OR content LIKE ?)'); params.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`); }
    if (q.with_content === '1') where.push("content IS NOT NULL AND TRIM(content) <> ''");
    const limit = Math.min(Number(q.limit) || 200, 5000);
    const rows = rowsOf(`SELECT id, kind_id, kind_name, name, nick_name, content, x_pos, y_pos,
        avatar_url, status, is_from_game FROM mhy_spot WHERE ${where.join(' AND ')}
      ORDER BY (content IS NOT NULL AND TRIM(content)<>'') DESC, id LIMIT ?`, [...params, limit]);
    return { count: rows.length, rows, stats: spotStats(db, q.map_id || '2') };
  },

  'GET /api/spots/stats': (q) => spotStats(db, q.map_id || '2'),

  'POST /api/spots/link': async (q, body) => linkSpotsToPoints(db, { map_id: body.map_id || '2' }),

  // ===== 米哈游点位描述(浏览器端登录后逐条抓,分批回写) =====
  'GET /api/points/mhy/need-desc': (q) => {
    const scopes = q.scopes === 'all' ? [] : String(q.scopes || 'chest,challenge,oculus').split(',');
    const rows = mhyNeedDesc(db, {
      map_id: q.map_id || '2',
      scopes,
      limit: Number(q.limit) || 100,
      markedOnly: q.marked === '1',
      unmatchedOnly: q.unmatched === '1',
      includeEmpty: q.retry === '1',      // retry=1:连“试过但没拿到正文”的也再抓一遍
    });
    const st = descStats(db, q.map_id || '2');
    return { rows, count: rows.length, stats: st, scopes: q.scopes === 'all' ? 'all' : scopes, retry: q.retry === '1' };
  },

  'POST /api/points/mhy/desc': async (q, body) => {
    const items = body.items || (body.id != null ? [body] : []);
    if (!Array.isArray(items) || !items.length) throw new Error('需要 items 数组');
    return { updated: setMhyDesc(db, items) };
  },

  'GET /api/desc/stats': (q) => descStats(db, q.map_id || '2'),

  // ===== 我的标注 =====
  'GET /api/marks': (q) => {    const where = ['1=1'];
    const params = [];
    if (q.source) { where.push('source = ?'); params.push(q.source); }
    if (q.marked != null && q.marked !== '') { where.push('marked = ?'); params.push(Number(q.marked)); }
    if (q.map_id) { where.push('map_id = ?'); params.push(q.map_id); }
    const limit = Math.min(Number(q.limit) || 5000, 50000);
    const rows = rowsOf(`SELECT * FROM my_mark WHERE ${where.join(' AND ')} ORDER BY mark_time DESC, id LIMIT ?`, [...params, limit]);
    return { total: rows.length, rows };
  },

  // ===== 附近点位 / 处理状态(安卓悬浮框 + 两个网页端共用)=====
  /* 附近未处理点位
       lat/lng 用米哈游统一口径(= 游戏 Z / X),r 单位就是米。
       includeDone=1 时连已完成的也返回(悬浮框里翻历史用)。
       返回里同时带 v3_id 与 mhy_id,所以悬浮框上一次操作能同时落到两站。

       附近查询默认不启动后台抓取。用户显式开启 POST /api/desc/auto {on:true}
       后，查询才会把缺失描述放入队列；?auto=0 可单次跳过。 */
  'GET /api/nearby': (q) => {
    const scopes = q.scopes === 'all' ? [] : String(q.scopes || 'chest,challenge,oculus').split(',').filter(Boolean);
    const mapId = q.map_id || '2';
    const out = nearbyPoints(db, {
      map_id: mapId,
      lng: Number(q.lng ?? q.x),
      lat: Number(q.lat ?? q.y),
      r: Number(q.r || 150),
      limit: Number(q.limit || 60),
      scopes,
      includeDone: q.done === '1' || q.includeDone === '1',
      doneOnly: q.done === 'only',
      includeMora: q.mora === '1' || q.includeMora === '1',
    });
    const auto = (q.auto === '0' || q.auto === 'false' || !descAuto.status().on)
      ? { queued: 0, pending: 0, off: true }
      : descAuto.want(out.rows, mapId);
    return { ...out, rev: markRev, scopes, desc_auto: auto };
  },

  /* 「顺手补描述」队列状态 / 开关 */
  'GET /api/desc/auto': () => descAuto.status(),
  'POST /api/desc/auto': (q, body) => {
    if (body && body.on !== undefined) return descAuto.set(body.on);
    if (body && body.reset) return descAuto.reset();
    return descAuto.status();
  },

  /* 标记快照:两个网页端首次对齐 / 落后太多时用(全量,约 615KB) */
  'GET /api/marks/snapshot': (q) => ({
    rev: markRev, at: markRevAt, why: markRevWhy,
    map_id: q.map_id || '2',
    marks: marksSnapshot(db, { map_id: q.map_id || '2' }),
  }),

  /* 增量同步(网页端主用):带上自己已同步到的 rev,只拿之后变的几条。
     返回 full=true 时表示日志覆盖不到(服务重启过 / 掉队太久 / 单次操作太大),要改用 marks 全量。 */
  'GET /api/marks/since': (q) => {
    const mapId = q.map_id || '2';
    const since = Number(q.rev);
    const head = { rev: markRev, at: markRevAt, why: markRevWhy, map_id: mapId };
    if (!Number.isFinite(since) || since <= 0 || since < clogMin - 1) {
      return { ...head, full: true, marks: marksSnapshot(db, { map_id: mapId }) };
    }
    if (since >= markRev) return { ...head, full: false, changes: [] };
    // ⚠ 变更日志和 rev 都是**全局**的(一次写入共用同一个 rev),但每张图只看自己那张的变更 ——
    //    否则在旧日之海(map 34)会收到提瓦特(map 2)的改动,自绘状态层就会串图。
    //    没有 map_id 的老条目按 map 2 处理(它们只可能来自 map 2 那会儿)。
    return { ...head, full: false,
      changes: changelog.filter((c) => c.rev > since && String(c.map_id || '2') === mapId) };
  },

  /* 版本号(只要数字的轻量轮询;内容请用 /api/marks/since) */
  'GET /api/marks/rev': () => ({ rev: markRev, at: markRevAt, why: markRevWhy }),

  /* 设置处理状态:done 已完成 / none 取消(doing 已停用,服务端收到按 none 写)
     传 v3_id / mhy_id 任意组合 —— 两个都传就两边一起改(配对点位上双图同步)。 */
  'POST /api/mark/set': async (q, body) => {
    const mapId = body.map_id || q.map_id || '2';
    const r = applyMarkState(db, {
      map_id: mapId,
      state: body.state,
      v3_id: body.v3_id ?? null,
      mhy_id: body.mhy_id ?? null,
      note: body.note ?? null,
    });
    const keys = r.applied.map((a) => a.source + ':' + a.point_id);
    pushMarkChanges(db, keys, 'app:' + r.state, mapId);
    return { ...r, rev: markRev };
  },

  // ===== 映射 =====
  'GET /api/links': (q) => {    const limit = Math.min(Number(q.limit) || 2000, 50000);
    const where = ['pm.map_id = ?'];
    const params = [q.map_id || '2'];
    if (q.verified) { where.push('pm.verified = 1'); }
    const rows = rowsOf(`SELECT pm.*, m.title AS mhy_title, m.label_name AS mhy_category,
        v.title AS v3_title, v.type_name AS v3_category
      FROM point_map pm
      LEFT JOIN mhy_point m ON m.id = pm.mhy_point_id
      LEFT JOIN v3_point v ON v.id = pm.v3_point_id
      WHERE ${where.join(' AND ')} ORDER BY pm.distance LIMIT ?`, [...params, limit]);
    return { rows };
  },

  // ===== 写库 =====
  'POST /api/points/mhy': async (q, body) => {
    const pts = body.points || body;
    if (!Array.isArray(pts)) throw new Error('需要 points 数组');
    return { written: upsertMhyPoints(db, pts.map((p) => ({ ...p, map_id: p.map_id ?? body.map_id ?? '2' }))) };
  },

  'POST /api/points/v3': async (q, body) => {
    const pts = body.points || body;
    if (!Array.isArray(pts)) throw new Error('需要 points 数组');
    return { written: upsertV3Points(db, pts.map((p) => ({ ...p, map_id: p.map_id ?? body.map_id ?? '2' }))) };
  },

  'POST /api/marks': async (q, body) => {
    const marks = body.marks || body.items || [];
    if (!Array.isArray(marks)) throw new Error('需要 marks 数组');
    const mapId = body.map_id || '2';
    const written = upsertMarks(db, marks.map((m) => ({ ...m, map_id: m.map_id ?? mapId })));
    pushMarkChanges(db, marks.map((m) => m.source + ':' + m.point_id), 'api/marks', mapId);
    return { written, rev: markRev };
  },

  // 库里现有的标注 id —— 客户端做“镜像同步”用:本地已没有的就要置为取消
  'GET /api/marks/ids': (q) => {
    const source = q.source;
    if (source !== 'mhy' && source !== 'v3') throw new Error('source 必须是 mhy / v3');
    const marked = q.marked === '0' ? 0 : 1;
    const rows = rowsOf(`SELECT point_id FROM my_mark
      WHERE source = ? AND map_id = ? AND marked = ? AND point_id IS NOT NULL`,
    [source, q.map_id || '2', marked]);
    return { source, marked, count: rows.length, ids: rows.map((r) => r.point_id) };
  },

  // 只传 id 列表的轻量同步(浏览器端最省事):坐标/标题由服务端从点位表补齐
  'POST /api/marks/ids': async (q, body) => {
    const mapId = body.map_id || '2';
    const r = upsertMarkIds(db, {
      source: body.source,
      ids: body.ids,
      map_id: mapId,
      marked: body.marked === 0 ? 0 : 1,
      markTimes: body.markTimes || null,
      note: body.note || null,
    });
    const list = Array.isArray(body.items) ? body.items.map((it) => it.point_id ?? it.pointId ?? it.id)
      : (Array.isArray(body.ids) ? body.ids : []);
    pushMarkChanges(db, list.map((id) => body.source + ':' + id), 'marks/ids:' + body.source, mapId);
    return { ...r, rev: markRev };
  },

  'POST /api/links': async (q, body) => {
    const links = body.links || [];
    if (!Array.isArray(links)) throw new Error('需要 links 数组');
    return { written: upsertLinks(db, links) };
  },

  // ===== 服务端抓取(公开接口,不需要登录) =====
  'POST /api/crawl/mhy': async (q, body) => {
    const logs = [];
    const pts = await crawlMhy({
      mapId: Number(body.mapId || q.map_id || 2),
      labelIds: body.labelIds,
      cookie: body.cookie,
      log: (m) => logs.push(m),
    });
    const written = upsertMhyPoints(db, pts);
    return { written, logs };
  },

  'POST /api/crawl/v3': async (q, body) => {
    const logs = [];
    const pts = await crawlV3({ areaIds: body.areaIds, log: (m) => logs.push(m) });
    const written = upsertV3Points(db, pts);
    return { written, logs };
  },

  'POST /api/link/auto': async (q, body) => autoLink(db, {
    map_id: body.map_id || q.map_id || '2',
    tol: Number(body.tol ?? q.tol ?? 10),
    requireTitle: body.requireTitle === true,
    overwrite: body.overwrite === true,
    gate: body.gate === true,
    gateStrict: body.gateStrict === true,
    oneToOne: body.oneToOne !== false,
    strongDist: Number(body.strongDist ?? 6),
    // 默认只做 宝箱/挑战/神瞳;传 scopes:[] 或 scopes:"all" 表示不限
    scopes: body.scopes === undefined ? (q.scopes ? String(q.scopes).split(',') : ['chest', 'challenge', 'oculus'])
      : (Array.isArray(body.scopes) && body.scopes.length ? body.scopes : (body.scopes === 'all' ? null : null)),
  }),

  // 待核对清单:按关注范围拉出配对,给逐处核对用
  //   order=default 同名优先 + 距离升序(默认) / scope 按范围分组 / suspect 只出可疑的
  'GET /api/worklist': (q) => {
    const mapId = q.map_id || '2';
    const scopes = (q.scopes || 'chest,challenge,oculus').split(',');
    const limit = Math.min(Number(q.limit) || 500, 20000);
    const offset = Number(q.offset) || 0;
    const order = q.order || 'default';
    const ph = scopes.map(() => '?').join(',');
    const base = `FROM point_map pm
      JOIN mhy_point m ON m.id = pm.mhy_point_id
      JOIN v3_point  v ON v.id = pm.v3_point_id
      JOIN (SELECT DISTINCT mhy_label_id, scope FROM category_map WHERE mhy_label_id IS NOT NULL) c
        ON c.mhy_label_id = m.label_id
     WHERE pm.map_id = ? AND c.scope IN (${ph})`;
    const orderSql = order === 'scope'
      ? 'ORDER BY c.scope, (pm.match_type = \'title\') DESC, pm.distance'
      : order === 'suspect'
        ? "AND (pm.match_type <> 'title' OR pm.distance > 3) ORDER BY pm.distance DESC"
        : "ORDER BY (pm.match_type = 'title') DESC, pm.distance";
    const params = [mapId, ...scopes];
    const total = db.prepare(`SELECT COUNT(*) c ${base}${order === 'suspect' ? ' AND (pm.match_type <> \'title\' OR pm.distance > 3)' : ''}`).get(...params).c;
    const rows = rowsOf(`SELECT c.scope, m.id AS mhy_id, m.title AS mhy_title, m.label_name AS mhy_label,
        m.x_pos, m.y_pos, v.id AS v3_id, v.title AS v3_title, v.item_name AS v3_item,
        v.a_v3, v.b_v3, pm.distance, pm.match_type
      ${base} ${orderSql} LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const byScope = db.prepare(`SELECT c.scope, COUNT(*) n ${base} GROUP BY c.scope`).all(...params);
    const byMatch = db.prepare(`SELECT CASE WHEN pm.match_type='title' THEN 'same-name' ELSE 'coord-only' END k,
        COUNT(*) n, ROUND(AVG(pm.distance),2) avg_d ${base} GROUP BY k`).all(...params);
    return { total, limit, offset, order, scopes, rows, byScope, byMatch };
  },

  /* 我的标注差集清单(给油猴面板一键生成逐跳清单用)
     type=unlinked  : mhy 已标注,但没有任何 v3 关联 → 坐标走米哈游口径,前端自动换算
     type=v3missing : mhy 已标注且已关联 v3 点位,但 v3 侧没有标记 → 带 v3_id 便于核对 */
  'GET /api/marks/diff': (q) => {
    const mapId = String(q.map_id || '2');
    const scopes = (q.scopes || 'chest,challenge,oculus').split(',').filter(Boolean);
    const limit = Math.min(Number(q.limit) || 2000, 20000);
    const type = q.type === 'v3missing' ? 'v3missing' : 'unlinked';
    const ph = scopes.map(() => '?').join(',');
    const catJoin = `LEFT JOIN (SELECT DISTINCT mhy_label_id, scope FROM category_map WHERE mhy_label_id IS NOT NULL) c
        ON c.mhy_label_id = m.label_id`;
    const scopeWhere = scopes.length ? ` AND c.scope IN (${ph})` : '';

    if (type === 'unlinked') {
      const base = `FROM my_mark m
        LEFT JOIN point_map pm ON pm.mhy_point_id = m.point_id AND pm.map_id = m.map_id
        ${catJoin}
       WHERE m.source='mhy' AND m.marked=1 AND m.map_id=? AND pm.mhy_point_id IS NULL${scopeWhere}`;
      const params = [mapId, ...scopes];
      const total = db.prepare(`SELECT COUNT(*) c ${base}`).get(...params).c;
      const rows = rowsOf(`SELECT c.scope, m.point_id AS mhy_id, m.title AS mhy_title, m.label_name AS mhy_label,
          m.x_pos, m.y_pos, m.a_v3, m.b_v3
        ${base} ORDER BY c.scope, m.point_id LIMIT ?`, [...params, limit]);
      return { type, total, limit, scopes, rows };
    }

    const base = `FROM my_mark m
        JOIN point_map pm ON pm.mhy_point_id = m.point_id AND pm.map_id = m.map_id
        JOIN v3_point v ON v.id = pm.v3_point_id
        LEFT JOIN my_mark vm ON vm.source='v3' AND vm.point_id = v.id AND vm.marked=1
        ${catJoin}
       WHERE m.source='mhy' AND m.marked=1 AND m.map_id=? AND vm.point_id IS NULL${scopeWhere}`;
    const params = [mapId, ...scopes];
    const total = db.prepare(`SELECT COUNT(*) c ${base}`).get(...params).c;
    const rows = rowsOf(`SELECT c.scope, m.point_id AS mhy_id, m.title AS mhy_title, m.label_name AS mhy_label,
        v.id AS v3_id, v.title AS v3_title, v.item_name AS v3_item,
        m.x_pos, m.y_pos, v.a_v3, v.b_v3, pm.distance, pm.match_type
      ${base} ORDER BY c.scope, pm.distance LIMIT ?`, [...params, limit]);
    return { type, total, limit, scopes, rows };
  },

  // 关注范围内有哪些米哈游分类
  'GET /api/scope': (q) => {
    const scopes = (q.scopes || 'chest,challenge,oculus').split(',');
    const rows = rowsOf(`SELECT c.scope, c.mhy_label_name, c.mhy_top, COUNT(p.id) points
        FROM category_map c JOIN mhy_point p ON p.label_id = c.mhy_label_id
       WHERE c.map_id=? AND c.mhy_label_id IS NOT NULL AND c.scope IN (${scopes.map(() => '?').join(',')})
       GROUP BY c.scope, c.mhy_label_name, c.mhy_top ORDER BY c.scope, points DESC`, [String(q.map_id || '2'), ...scopes]);
    const totals = db.prepare(`SELECT c.scope, COUNT(DISTINCT c.mhy_label_id) labels, COUNT(p.id) points
        FROM category_map c JOIN mhy_point p ON p.label_id = c.mhy_label_id
       WHERE c.map_id=? AND c.mhy_label_id IS NOT NULL GROUP BY c.scope ORDER BY points DESC`).all(String(q.map_id || '2'));
    return { rows, totals };
  },

  // ===== 分类对照表 =====
  'POST /api/category/build': async (q, body) => buildCategoryMap(db, {
    map_id: body.map_id || q.map_id || '2',
    nearTol: Number(body.nearTol ?? q.nearTol ?? 1),
    tops: await mhyLabelTops(db, body.map_id || q.map_id || '2'),
  }),

  'GET /api/categories': (q) => {
    const mapId = q.map_id || '2';
    if (q.top) {
      const rows = rowsOf(`SELECT mhy_top, v3_cat, SUM(evidence_name) en, SUM(evidence_near) ev
        FROM category_map WHERE map_id=? AND mhy_label_id IS NULL GROUP BY mhy_top, v3_cat ORDER BY mhy_top, ev DESC`, [mapId]);
      return { rows };
    }
    const rows = rowsOf(`SELECT mhy_label_id, mhy_label_name, mhy_top, v3_cat, relation, source,
        evidence_name, evidence_near, near_share, note
      FROM category_map WHERE map_id=? AND mhy_label_id IS NOT NULL
      ORDER BY mhy_top, (evidence_name+evidence_near) DESC, mhy_label_name LIMIT ?`, [mapId, Math.min(Number(q.limit) || 500, 5000)]);
    const summary = db.prepare(`SELECT mhy_top, COUNT(DISTINCT mhy_label_id) labels, COUNT(*) rules
      FROM category_map WHERE map_id=? AND mhy_label_id IS NOT NULL GROUP BY mhy_top ORDER BY labels DESC`).all(mapId);
    return { rows, summary };
  },

  // 某分类当前配对情况:用来看“门控前后”的差别
  'GET /api/category/check': (q) => {
    const rows = rowsOf(`SELECT p.label_name AS mhy_label, v.v3_cat, COUNT(*) n, ROUND(AVG(pm.distance),2) avg_d
      FROM point_map pm
      JOIN mhy_point p ON p.id = pm.mhy_point_id
      JOIN (SELECT id, CASE WHEN type_name IS NOT NULL THEN type_name
              WHEN title LIKE '%宝箱%' OR title LIKE '%击败魔物%' OR title LIKE '%直接开启%'
                OR title LIKE '%特殊方式%' OR title LIKE '%束缚%' OR title LIKE '%击碎%'
                OR title LIKE '%挖掘%' THEN '宝箱类'
              WHEN title LIKE '%仙灵%' OR title LIKE '%挑战%' OR title LIKE '%机关%'
                OR title LIKE '%石碑%' OR title LIKE '%方碑%' OR title LIKE '%种子%'
                OR title LIKE '%谜%' THEN '解谜类'
              ELSE '无type' END AS v3_cat FROM v3_point) v ON v.id = pm.v3_point_id
      ${q.label ? 'WHERE p.label_name = ?' : ''}
      GROUP BY p.label_name, v.v3_cat ORDER BY n DESC LIMIT ?`,
    [...(q.label ? [q.label] : []), Math.min(Number(q.limit) || 60, 2000)]);
    return { rows };
  },

  // ===== 只读分析查询(方便后续做处理) =====
  'POST /api/query': async (q, body) => {
    const rows = readOnlyQuery(db, body.sql, body.params || []);
    return { rows, count: rows.length };
  },

  // ===== 导出 / 清空 =====
  'GET /api/export': async (q, res) => {
    const table = T[q.table];
    if (!table) throw new Error('table 必须是 ' + Object.keys(T).join(' / '));
    const rows = rowsOf(`SELECT * FROM ${table} LIMIT ?`, [Math.min(Number(q.limit) || 200000, 500000)]);
    if ((q.format || 'json') === 'csv') {
      const body = toCsv(rows);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${table}.csv"`,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Private-Network': 'true',
      });
      res.end('\ufeff' + body);
      return null; // 已响应
    }
    return { table, count: rows.length, rows };
  },

  'POST /api/clear': async (q, body) => {
    const tables = body.table ? [body.table] : Object.keys(T);
    let n = 0;
    for (const t of tables) {
      if (!T[t]) throw new Error('未知表:' + t);
      n += db.prepare(`DELETE FROM ${T[t]}`).run().changes;
    }
    if (tables.includes('my_mark')) resetChangelog('clear:my_mark');
    return { deleted: n, tables, rev: markRev };
  },
};

// ---------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const key = `${req.method} ${url.pathname}`;
  const handler = routes[key];
  if (!handler) return json(res, 404, { ok: false, error: '未知接口 ' + key });
  try {
    const q = Object.fromEntries(url.searchParams);
    const body = req.method === 'POST' ? await readBody(req) : {};
    const out = await handler(q, body, res);
    if (out !== null && !res.writableEnded) json(res, 200, { ok: true, ...(out || {}) });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  const s = stats(db);
  console.log(`[ysmap-sync] http://${HOST}:${PORT}  db=${DB_FILE}`);
  console.log(`[ysmap-sync] 表: mhy_point=${s.counts.mhy_point} v3_point=${s.counts.v3_point} my_mark=${s.counts.my_mark} point_map=${s.counts.point_map}`);
  console.log('[ysmap-sync] 浏览器打开 http://127.0.0.1:' + PORT + '/api/stats 可自检');
});
