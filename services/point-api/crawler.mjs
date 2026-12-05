// ---------------------------------------------------------------
//  Genshin Real-time Location Tracker / local point API data importer
//  从两个站点公开接口抓取全量点位(纯 node,无需登录/浏览器)
//    · 米哈游: waf-api-takumi.mihoyo.com/common/map_user/ys_obc   (公开 GET)
//    · 空荧 v3: cloud.yuanshen.site (oauth client_credentials 客户端凭证, 公开)
// ---------------------------------------------------------------
import { mhyToV3, v3ToMhy } from './db.mjs';

const MHY_BASE = 'https://waf-api-takumi.mihoyo.com/common/map_user/ys_obc';
const MHY_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  Referer: 'https://act.mihoyo.com/',
};
const V3_BASE = 'https://cloud.yuanshen.site';
const V3_BASIC = 'Basic Y2xpZW50OnNlY3JldA=='; // client:secret

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQUEST_INTERVAL_MS = Math.max(500, Number(process.env.YSWB_REQUEST_INTERVAL_MS || 500));
let lastRequestAt = 0;

export class AcquisitionStoppedError extends Error {
  constructor(source, status, reason = '') {
    super(`${source} denied or rate-limited the request (HTTP ${status})${reason ? `: ${reason}` : ''}; stopped without retry`);
    this.name = 'AcquisitionStoppedError';
    this.stopCrawl = true;
  }
}

async function sourceFetch(url, options, source) {
  const wait = REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (wait > 0) await sleep(wait);
  let response;
  try {
    response = await fetch(url, options);
  } finally {
    lastRequestAt = Date.now();
  }
  if ([401, 403, 429].includes(response.status)) {
    throw new AcquisitionStoppedError(source, response.status);
  }
  return response;
}

/** 简易并发池 */
async function pool(items, limit, worker) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await worker(items[idx], idx);
    }
  }));
  return out;
}

// ===============================================================
//  米哈游
// ===============================================================
async function mhyGet(pathname, { cookie } = {}) {
  const url = MHY_BASE + pathname + (pathname.includes('?') ? '&' : '?') + 'app_sn=ys_obc&lang=zh-cn';
  const headers = { ...MHY_HEADERS };
  if (cookie) headers.Cookie = cookie;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await sourceFetch(url, { headers }, 'MiHoYo');
    if (!r.ok) throw new Error(`MiHoYo HTTP ${r.status} :: ${pathname}`);
    const j = await r.json().catch(() => null);
    if (j && j.retcode === 0) return j.data;
    if (j && j.retcode === -2004) throw new AcquisitionStoppedError('MiHoYo', 401, j.message);
    if (attempt === 2) throw new Error(`米哈游接口失败 ${r.status} retcode=${j && j.retcode} ${j && j.message} :: ${pathname}`);
    await sleep(600 * (attempt + 1));
  }
}

/** 拉取米哈游地图分类树(含每个分类的点位数量) */
export async function mhyLabelTree(mapId = 2) {
  const d = await mhyGet(`/v2/map/label/tree?map_id=${mapId}`);
  const flat = [];
  const walk = (n, path) => {
    const label = { id: n.id, name: n.name, parent_id: n.parent_id, depth: n.depth, point_count: n.point_count || 0, path: [...path, n.name] };
    flat.push(label);
    for (const c of n.children || []) walk(c, label.path);
  };
  for (const t of d.tree || []) walk(t, []);
  return { tree: d.tree || [], flat };
}

/**
 * 抓取米哈游全量点位
 * @param {object} o
 * @param {number} o.mapId  地图 id,默认 2(提瓦特)
 * @param {number[]} [o.labelIds]  只抓指定的一级分类,默认全部
 * @param {string} [o.cookie]  传入登录 Cookie 可额外拿到玩家标注昵称
 */
export async function crawlMhy({ mapId = 2, labelIds, cookie, log = () => {} } = {}) {
  const { tree, flat } = await mhyLabelTree(mapId);
  const labelName = new Map(flat.map((l) => [l.id, l.name]));
  const tops = (labelIds && labelIds.length ? tree.filter((t) => labelIds.includes(t.id)) : tree).filter((t) => t.id !== 113 && t.id !== 143);

  log(`米哈游:${tops.length} 个一级分类`);

  // 1) 点位主体
  const lists = await pool(tops, 1, async (t) => {
    const d = await mhyGet(`/v3/map/point/list?map_id=${mapId}&label_ids=${t.id}`);
    log(`  分类 ${t.name}(${t.id}) → ${(d.point_list || []).length} 点`);
    return d.point_list || [];
  });
  const byId = new Map();
  for (const p of lists.flat()) if (!byId.has(p.id)) byId.set(p.id, p);

  // 2) 点位分组 / 地下分层:point_id → group/floor
  const groupOf = new Map();
  try {
    const g = await mhyGet(`/v2/map/point_group?map_id=${mapId}`);
    for (const grp of g.list || []) {
      for (const f of grp.floors || []) {
        for (const pid of f.point_ids || []) groupOf.set(pid, { group_id: grp.id, floor_id: f.id, floor_name: f.floor_name || f.floor_name_short || '' });
      }
    }
    log(`  分组/分层覆盖 ${groupOf.size} 个点位`);
  } catch (e) {
    if (e.stopCrawl) throw e;
    log('  点位分组拉取失败:' + e.message);
  }

  // 3) 归一化
  const points = [];
  for (const p of byId.values()) {
    const g = groupOf.get(p.id) || {};
    const name = labelName.get(p.label_id) || null;
    points.push({
      id: p.id,
      map_id: String(mapId),
      label_id: p.label_id,
      label_name: name,
      area_id: p.area_id,
      group_id: g.group_id ?? p.point_group?.group_id ?? null,
      floor_id: g.floor_id ?? p.point_group?.floor_id ?? null,
      floor_name: g.floor_name ?? null,
      title: name,
      x_pos: p.x_pos,
      y_pos: p.y_pos,
      z_level: p.z_level,
      icon_sign: p.icon_sign,
      display_state: p.display_state,
      special_serial: p.special_serial,
      author_name: p.author_name,
      ctime: p.ctime,
      raw_json: JSON.stringify(p),
    });
  }

  // 4) 可选:带 Cookie 时补点位真实名称(官方点位名称来自 spot 接口)
  if (cookie) {
    try { await enrichMhySpotNames(points, { mapId, cookie, log }); } catch (e) { log('  spot 名称补充失败:' + e.message); }
  }
  return points;
}

/** 用 spot 接口按分类补 name / nick_name / kind_id(需登录 Cookie) */
export async function enrichMhySpotNames(points, { mapId = 2, cookie, kindIds, log = () => {} } = {}) {
  const kinds = kindIds && kindIds.length ? kindIds : [...new Set(points.map((p) => p.kind_id).filter(Boolean))];
  if (!kinds.length) {
    // 没有 kind 线索时,用分类 id 当 kind 试探(官方 spot 接口的 kind_id 与 label_id 多数一致)
    const labels = [...new Set(points.map((p) => p.label_id).filter(Boolean))];
    kinds.push(...labels);
  }
  const url = MHY_BASE + '/v1/map/spot/get_map_spots_by_kinds';
  const r = await sourceFetch(url, {
    method: 'POST',
    headers: { ...MHY_HEADERS, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ map_id: String(mapId), kind_ids: kinds, app_sn: 'ys_obc', lang: 'zh-cn' }),
  }, 'MiHoYo');
  if (!r.ok) throw new Error(`MiHoYo HTTP ${r.status}`);
  const j = await r.json();
  if (j.retcode === -2004) throw new AcquisitionStoppedError('MiHoYo', 401, j.message);
  if (j.retcode !== 0) throw new Error(`retcode=${j.retcode} ${j.message}`);
  const map = new Map(points.map((p) => [p.id, p]));
  let hit = 0;
  for (const [kindId, group] of Object.entries(j.data?.spots || {})) {
    for (const s of group.list || []) {
      const p = map.get(s.id);
      if (!p) continue;
      if (s.name) p.title = s.name;
      if (s.nick_name) p.nick_name = s.nick_name;
      p.kind_id = Number(kindId);
      hit++;
    }
  }
  log(`  spot 接口命中 ${hit} 个点位名称(分类 ${kinds.length} 个)`);
  return hit;
}

// ===============================================================
//  空荧酒馆 v3
// ===============================================================
let v3Token = null;
let v3TokenExp = 0;

export async function v3Auth() {
  if (v3Token && Date.now() < v3TokenExp) return v3Token;
  const r = await sourceFetch(`${V3_BASE}/oauth/token?refresh_token=all&grant_type=client_credentials`, {
    method: 'POST', headers: { Authorization: V3_BASIC },
  }, 'V3');
  if (r.status === 401) throw new AcquisitionStoppedError('V3', r.status);
  if (!r.ok) throw new Error(`V3 token HTTP ${r.status}`);
  const j = await r.json();
  if (!j.access_token) throw new Error('v3 token 获取失败:' + JSON.stringify(j).slice(0, 200));
  v3Token = j.access_token;
  v3TokenExp = Date.now() + (j.expires_in ? j.expires_in * 1000 : 3600e3) - 60e3;
  return v3Token;
}

async function v3Post(pathname, body) {
  const tok = await v3Auth();
  const r = await sourceFetch(V3_BASE + pathname, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok}`,
      'Content-Type': 'application/json',
      Origin: 'https://v3.yuanshen.site',
      Referer: 'https://v3.yuanshen.site/',
    },
    body: JSON.stringify(body),
  }, 'V3');
  if (r.status === 401) throw new AcquisitionStoppedError('V3', r.status);
  if (!r.ok) throw new Error(`V3 HTTP ${r.status} ${pathname}`);
  const j = await r.json().catch(() => null);
  if (!j || j.error) throw new Error(`v3 ${pathname} 失败:${r.status} ${(j && j.message) || ''}`);
  return j.data;
}

/** 地区树 + 叶子地区 */
export async function v3Areas() {
  const d = await v3Post('/api/area/get/list', { isTraverse: true, parentId: -1 });
  const list = Array.isArray(d) ? d : d.record || [];
  return list;
}

/**
 * 抓取 v3 全量点位
 * @param {object} o
 * @param {number[]} [o.areaIds] 叶子地区 id,默认全部叶子地区
 */
export async function crawlV3({ areaIds, log = () => {} } = {}) {
  const areas = await v3Areas();
  const byId = new Map(areas.map((a) => [a.id, a]));
  const targetIds = areaIds && areaIds.length
    ? areaIds
    : areas.filter((a) => a.isFinal).map((a) => a.id);
  log(`空荧 v3:${targetIds.length} 个地区`);

  // 物品 / 分类 字典(注意:item/get/list 一次只能传 1 个地区 id,多传会 500)
  const types = await v3Post('/api/item_type/get/list/1', { current: 1, typeIdList: [], size: 9999 });
  const typeName = new Map((types.record || []).map((t) => [t.id, t.name]));
  const itemChunks = await pool(targetIds, 1, async (aid) => {
    try {
      const d = await v3Post('/api/item/get/list', { typeIdList: [], areaIdList: [aid], current: 0, size: 9999, sort: ['sortIndex-'] });
      return d.record || [];
    } catch (e) {
      if (e.stopCrawl) throw e;
      log(`  地区 ${aid} 物品字典失败:${e.message}`);
      return [];
    }
  });
  const itemMap = new Map(itemChunks.flat().map((i) => [i.id, i]));
  const itemName = new Map([...itemMap].map(([id, i]) => [id, i.name]));
  log(`  物品 ${itemMap.size} 个 / 分类 ${typeName.size} 个`);

  const lists = await pool(targetIds, 1, async (aid) => {
    const d = await v3Post('/api/marker/get/list_byinfo', { itemIdList: [], areaIdList: [aid], typeIdList: [] });
    const arr = Array.isArray(d) ? d : [];
    log(`  地区 ${byId.get(aid)?.name || aid}(${aid}) → ${arr.length} 点`);
    return arr;
  });

  const points = [];
  for (const m of lists.flat()) {
    const [a, b] = String(m.position || '').split(',').map(Number);
    if (!isFinite(a) || !isFinite(b)) continue;
    const first = (m.itemList || [])[0] || {};
    const it = itemMap.get(first.itemId) || null;
    const typeId = it?.typeIdList?.[0] ?? null;
    const area = (it && byId.get(it.areaId)) || null;
    points.push({
      id: m.id,
      map_id: '2',
      area_id: it?.areaId ?? null,
      area_name: area?.name ?? null,
      item_id: first.itemId ?? null,
      item_name: itemName.get(first.itemId) ?? null,
      type_id: typeId,
      type_name: typeId != null ? typeName.get(typeId) ?? null : null,
      title: m.markerTitle || itemName.get(first.itemId) || null,
      marker_stamp: m.markerStamp ?? null,
      content: m.content ?? null,
      linkage_id: m.linkageId ?? null,
      a_v3: a,
      b_v3: b,
      refresh_time: m.refreshTime ?? 0,
      hidden_flag: m.hiddenFlag ?? 0,
      extra_json: JSON.stringify(m.extra ?? {}),
      raw_json: JSON.stringify(m),
    });
  }
  return points;
}

// ===============================================================
//  米哈游点位「描述 / 图文详情」
//    GET /v1/map/point/info?map_id=2&point_id=<官方点位id>&app_sn=ys_obc&lang=zh-cn
//    —— 免登录(实测两个域名都通),data.info 里有 content / img / author_name /
//       area_id / z_level … 外加 correct_user_list、last_update_time。
//       随机抽样 40 个点位:39 个 retcode=0,其中 20 个(50%)有 content,平均 27 字,
//       29 个带配图;150ms 间隔未被限流。
// ===============================================================
export async function fetchMhyPointInfo(pointId, { mapId = 2 } = {}) {
  const url = `${MHY_BASE}/v1/map/point/info?map_id=${mapId}&point_id=${pointId}&app_sn=ys_obc&lang=zh-cn`;
  const r = await sourceFetch(url, { headers: MHY_HEADERS }, 'MiHoYo');
  if (!r.ok) throw new Error(`MiHoYo HTTP ${r.status}`);
  const j = await r.json().catch(() => null);
  if (!j) throw new Error('响应不是 JSON');
  if (j.retcode === -2004) throw new AcquisitionStoppedError('MiHoYo', 401, j.message);
  if (j.retcode !== 0) throw new Error(`retcode=${j.retcode} ${j.message || ''}`);
  const info = (j.data && j.data.info) || {};
  return {
    id: pointId,
    content: info.content || '',
    img: info.img || '',
    author: info.author_name || '',
    area_id: info.area_id ?? null,
    z_level: info.z_level ?? null,
    label_id: info.label_id ?? null,
    last_update_time: (j.data && j.data.last_update_time) || '',
    corrections: ((j.data && j.data.correct_user_list) || []).length,
    raw: JSON.stringify(j.data),
  };
}

/** 逐条抓描述:带间隔、失败退避、可中断;onItem 每抓完一条就回调(用于实时进度/分段落库) */
export async function crawlMhyPointInfo(ids, { delay = 500, mapId = 2, log = () => {}, shouldStop = () => false, maxBackoff = 30000, onItem = null } = {}) {
  const out = [];
  let wait = delay, streak = 0;
  const push = (item) => { out.push(item); if (onItem) onItem(item); };
  for (const id of ids) {
    if (shouldStop()) break;
    try {
      push(await fetchMhyPointInfo(id, { mapId }));
      streak = 0; wait = delay;
    } catch (e) {
      if (e.stopCrawl) throw e;
      streak++;
      wait = Math.min(Math.round(wait * 1.6), maxBackoff);
      log(`  ⚠ #${id} 失败(${e.message})连续 ${streak} 次,放慢到 ${wait}ms`);
      if (streak >= 20) throw new Error(`连续 20 次失败,已中止:${e.message}`);
      push({ id, content: '', img: '', author: '', raw: JSON.stringify({ error: e.message }), failed: true });
    }
    await new Promise((r) => setTimeout(r, wait));
  }
  return out;
}

// 便于对照:导出换算函数
export { mhyToV3, v3ToMhy };
