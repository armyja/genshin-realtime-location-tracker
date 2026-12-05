// ---------------------------------------------------------------
//  Genshin Real-time Location Tracker / local point API database
//  SQLite 数据层(node:sqlite 内置,无需任何 npm 依赖)
//  统一坐标口径换算集中在此文件
// ---------------------------------------------------------------
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ===== 坐标换算常量(两锚点最小二乘拟合,残差 ≤ 0.06) =====
export const S = 0.7496743260476404;
export const C_LAT = 2938.704591228009;
export const C_LNG = -1145.8587890335093;

/** 米哈游原生(x_pos=东西 / y_pos=南北) → v3 原生(a / b) */
export const mhyToV3 = (x_pos, y_pos) => ({ a_v3: (x_pos - C_LNG) / S, b_v3: (y_pos - C_LAT) / S });
/** v3 原生(a / b) → 米哈游原生(x_pos / y_pos),同时就是游戏 X/Z */
export const v3ToMhy = (a_v3, b_v3) => ({ x_pos: S * a_v3 + C_LNG, y_pos: S * b_v3 + C_LAT });

// ===== 霜月(map 40):**另一套相似变换**,上面那组对它无效 =====
// 米哈游把霜月做成了独立地图(map_id=40, 10240x8192, origin [2617,4155]),点位不在 map 2 的平面里。
// 拿两边都有的 74 颗「月神瞳」(mihoyo label 694 在 map 40 上正好 74 个,
// v3 area_name='霜月' 也正好 74 个)做复数最小二乘拟合:
//     配对 74/74,残差中位 1.38px、最大 3.77px(1 单位 = 1 像素)
//     尺度 0.5739585(不是 map 2 的 0.7496743)、旋转 -0.0095°(可忽略)
// 若错用 map 2 那组,霜月点位到最近的 map 40 点平均偏 1154px、最大 2387px。
// 推导脚本:fit_region40.mjs(可重跑,结论抄在这里)
export const S40 = 0.573958538;
export const ROT40 = -0.000166;                 // 弧度,-0.0095°
export const T40 = [-443.6168, 904.6915];       // map 40 平面上的平移

/** v3 原生(a / b) → 霜月 map 40 的原生坐标(x_pos / y_pos) */
export const v3ToMhy40 = (a_v3, b_v3) => {
  const c = Math.cos(ROT40), s = Math.sin(ROT40);
  return { x_pos: S40 * (c * a_v3 - s * b_v3) + T40[0], y_pos: S40 * (s * a_v3 + c * b_v3) + T40[1] };
};
/** 霜月 map 40 原生坐标 → v3 原生(a / b) */
export const mhy40ToV3 = (x_pos, y_pos) => {
  const c = Math.cos(ROT40), s = Math.sin(ROT40);
  const u = (x_pos - T40[0]) / S40, v = (y_pos - T40[1]) / S40;
  // 2026-09-24 修符号:正变换是 z_m = S·e^{iθ}·z_v,逆变换必须乘 e^{-iθ}(即 R(-θ))。
  // 上一版两向都乘 R(+θ),来回转 2θ —— ROT40≈-0.000166 rad 太小,最大偏差约 2.3 单位
  // (≈1.3 v3 像素),一直淹在 1.4px 拟合残差里没被发现。现按标准逆旋转写。
  return { a_v3: c * u + s * v, b_v3: -s * u + c * v };
};

// ===== 远古圣山(map 36):又一套(2026-09-24 拟合) =====
// map 36(远古圣山,4096×4096、origin [2200,1823])2026-09-24 才第一次爬进 mhy_point
// (808 点:火神瞳 22 / 传送锚点 19),v3 侧 area_name='远古圣山' 1537 点(瞳 22 / 锚 19,
// 数量 1:1)。按类别约束 1:1 指派后复数最小二乘:尺度 0.501226(map2=0.7497、霜月=0.574)、
// 旋转 -0.18241°,41 对残差中位 4.58px 最大 15.82px;把全部 1537 点投过去,离最近 map36 点
// 中位 7.6px,错用 map2 那组常数做对照平均偏 684px。推导脚本 fit_region36.mjs(可重跑)。
export const S36 = 0.501226496;
export const ROT36 = -0.00318366;              // 弧度,-0.18241°
export const T36 = [-412.6087, 1326.6600];      // map 36 平面上的平移

/** v3 原生(a / b) → 远古圣山 map 36 原生坐标(x_pos / y_pos) */
export const v3ToMhy36 = (a_v3, b_v3) => {
  const c = Math.cos(ROT36), s = Math.sin(ROT36);
  return { x_pos: S36 * (c * a_v3 - s * b_v3) + T36[0], y_pos: S36 * (s * a_v3 + c * b_v3) + T36[1] };
};
/** 远古圣山 map 36 原生坐标 → v3 原生(a / b)(标准逆旋转 R(-θ)) */
export const mhy36ToV3 = (x_pos, y_pos) => {
  const c = Math.cos(ROT36), s = Math.sin(ROT36);
  const u = (x_pos - T36[0]) / S36, v = (y_pos - T36[1]) / S36;
  return { a_v3: c * u + s * v, b_v3: -s * u + c * v };
};
/** 哪些 v3 地区用的是"独立平面"。area_name -> {map_id, name, note}
 *  依据:该地区 v3 点换算到 map 2 平面后"到最近米哈游点的中位距离" —— 见 README「地图平面」。
 *  ⚠ 判据是**中位距离**,不是"有没有独立瓦片":空之神殿自己有 map 37,但点位仍与 map 2 同平面(32 m)。
 *  只有这里列出的地区才需要换换算;其余一律走 map 2 那一组常数。
 *  openDb() 会把这张表 seed 到 SQLite 的 region_map 里,给 Python 侧(locate.py)读。 */
export const REGION_MAPS = [
  { map_id: '40', area_name: '霜月', name: '霜月',
    s: S40, rot: ROT40, tx: T40[0], ty: T40[1],
    note: '实测偏 3065 m;74 颗月神瞳拟合出独立换算,残差 1.4 px' },
  // 以下地区也验证出"不在 map 2 平面",但**还没有自己的换算**(要先爬对应的米哈游地图再拟合):
  //   渊下宫 1820 点(偏 774 m,对应 map 7)、琉形蜃境(3.8) 1571 点(601 m)、
  //   三界路飨祭(2.5) 625 点(442 m,渊下宫活动图)。**暂时不要填进来** —— 填了但没有
  //   对应的 v3ToMhyXX(),位置只会更错。
  // 远古圣山(map 36)2026-09-24 已拟合出换算(v3ToMhy36/mhy36ToV3,见上),但**故意
  // 不进这张表**:它在 v3 画布上和龙脊雪山/璃月点位交错(采样点到最近异地区点的中位距离
  // 只有 14 px,像地下矿区那种叠层),region_map 喂的是 region_of 的"最近点投票",在
  // 交错区会误判;它的定位走 mhy 模式(mhy_where + cache_region 那行),不靠投票。
];
/** area_name -> map_id 的查询表(只含已确认的) */
export const AREA_TO_MAP = Object.fromEntries(REGION_MAPS.map((r) => [r.area_name, r.map_id]));
/** map_id -> area_name(link_region.mjs 用) */
export const V3_REGION_MAPS = Object.fromEntries(REGION_MAPS.map((r) => [r.map_id, r.area_name]));

// ===== 缓存坐标 -> v3 原生坐标,按"缓存簇"分地区(2026-09-13) =====
// 背景:cvAutoTrack 的关键点缓存不是一个统一坐标系,而是**按地图分成互不相连的簇**
// (提瓦特主体一堆、稻妻一堆、旧日之海一堆、霜月一堆…),所以:
//   ① 用 v3 坐标去"找最近地区"判地区,对这些独立地图地区全是错的;
//   ② 正确顺序是:匹配给的缓存坐标 → 看落在哪一簇 → 用该簇自己的换算。
//
// 换算来源:用户在旧日之海里站到 5 个传送锚点上各点了一次悬浮球,
// 服务端记下当时的 cache 坐标;再和 v3 里 area_name='旧日之海' 的 17 个传送锚点
// 做形状拟合(暴力搜相似变换)。5 个锚点全部解释得通,其中 3 个残差 < 0.5 v3 单位(≈0.4 米)。
// 交叉验证:把旧日之海全部 773 个 v3 点用这组换算投回缓存坐标 →
//   x 3460..4677  y 1774..2420,正好落在用户做锚点的那一簇(簇#6);
//   而用原来那条 v3→map2→cache 的链 → x -1044..282,落在提瓦特主体的簇#1。对不上。
// 拟合脚本与过程见 README「地图平面」一节。
//
// ===== cache_box 的来源(2026-09-15 改) =====
// 以前是**手填**的目测框,结果霜月那个左边窄了:x0=5600,而实测霜月有 70 个 v3 点
// (6.2%)落在 x 2421..2847 —— 那些位置旁边 1~2 像素就有缓存关键点(还有好几个传送锚点),
// 说明那儿真有地形。落在框外的人会**静默退回"提瓦特全局"链**,坐标直接错到另一块大陆。
//
// 现在改成**从上游 metadata.json 算出来**:cvAutoTrack 生成缓存时每块瓦片带 rect,
// 且靠 layers[].fullname 最长前缀匹配知道属于哪个 map;MapMapperManager::computeBounds()
// 按 map 分组取瓦片 rect 并集、再 + map_mapper.offset,就是这张图在缓存空间里的范围。
// 我离线跑了一遍那个算法,再在四边各留 60 缓存像素(≈100 米)余量:
//   旧日之海  MAP:SeaOfBygoneEras(map_id=3)  [4276, 5275, 1816, 2283] -> +60
//   霜月      MAP:FrostMoon(map_id=6)        [2246, 9200, -3900, -400] -> +60
// 余量的必要性:上游 bbox 是**瓦片范围**,而 v3 有 2 个点(0.2%)在霜月 bbox 上沿外 24 单位。
// 宁可大不可小 —— 大了还有"CACHE_REGION_MAX"那道门兜底(离该地区最近的点 >500 缓存像素
// 就不认),小了连门都没机会出手。实测四边留到 200 像素,4000 个提瓦特点仍然零误判。
export const CACHE_REGIONS = [
  { area: '旧日之海', map_id: '34', cache_box: [4216, 5335, 1756, 2343],
    // cache -> v3:  a = wr*cx - wi*cy + tr ;  b = wi*cx + wr*cy + ti
    // ⚠ 2026-09-13 重标过一次。上一版是 (2.3194, +18.31°),**是错的** ——
    //   那是拿"用户标了5个传送锚点"时记录器抓的缓存坐标,和 v3 的 17 个传送锚点做形状拟合
    //   凑出来的一个 3 点吻合解,纯属巧合(7 个缓存位置 × 17 个候选锚点,凑 3 个对齐太容易)。
    //   实测把 v3 的 773 个点投回去,离最近缓存关键点中位 105.8 像素(≈180 米),而且用户实测
    //   站在 #68604 上却被报到 1.3 公里外的 #68612。
    //   这一版是用户逐个报出"我在官方地图的这个锚点"之后重标的:6 对真值最小二乘,
    //   残差最大 17.6 v3 单位(13 米);投回去离最近关键点中位 2.4 像素(≈4 米)。
    w_re: 3.469833387, w_im: -0.008826292, t_re: -18120.6403, t_im: -11265.1554,
    scale: 3.469845, rot_deg: -0.1457,
    // v3 -> 米哈游 map34 原生坐标(用 17 个传送锚点 1:1 指派后最小二乘,中位残差 5.7 单位 ≈8.5 米)
    mw_re: 0.499694010, mw_im: 0.001121417, mt_re: 662.6822, mt_im: 2106.8248,
    note: '5 个传送锚点标定 cache->v3(3 个残差 <0.5 单位);17 个传送锚点标定 v3->map34' },
  { area: '霜月', map_id: '40', cache_box: [2186, 9260, -3960, -340],
    w_re: 1.703352722, w_im: -0.001042362, t_re: -3345.9149, t_im: 1748.4242,
    scale: 1.703353, rot_deg: -0.0351,
    // v3 -> map40:就是 REGION_MAPS 里那组 S40/ROT40/T40
    mw_re: S40 * Math.cos(ROT40), mw_im: S40 * Math.sin(ROT40), mt_re: T40[0], mt_im: T40[1],
    note: '7 个传送锚点标定(残差 ≤8.5 米),旋转≈0;尺度 1.703 与提瓦特的 2.274 差 33% —— ' +
          'v3 各地区画布尺度不同,这正是"一套全局换算对所有独立地图都会错"的原因' },
  { area: '远古圣山', map_id: '36',
    // cv 缓存侧(w/t/box)没标定过 —— cvAutoTrack 还没有这块的缓存真值。**留空是有意的**:
    // locate.py 的 cache_regions() 只要 mw/mt 有效就收这行(mhy 模式只用 mw/mt);
    // cv 模式的 region_of_cache / map_to_cache 看到 box/w 为空会跳过,不会拿假数硬算。
    cache_box: [null, null, null, null],
    w_re: null, w_im: null, t_re: null, t_im: null,
    // v3 -> map36 原生:就是上面那组 S36/ROT36/T36(fit_region36.mjs,2026-09-24)
    mw_re: S36 * Math.cos(ROT36), mw_im: S36 * Math.sin(ROT36), mt_re: T36[0], mt_im: T36[1],
    rot_deg: -0.18241,
    note: '2026-09-24 fit_region36:22 火瞳 + 19 锚点类别约束 1:1 拟合(41 对,残差中位 4.58px;' +
          '全 1537 点交叉验证中位 7.6px,对照组 684px);cv 缓存(w/t/box)未标定,只喂 mhy 模式' },
  // ===== 2026-09-25:三张"图占了槽、换算却缺行"的图(fit_region.mjs 一键拟合) =====
  // mhy 图像缓存 7 个槽位里,渊下宫/地下矿区/空之神殿各占一个(slot 1/2/5),mhy 模式在
  // 这些图上定位就会报 map 7/9/37 —— 而 cache_region 没有对应行,mhy_to_v3 直接返 NaN,
  // 和 map36 那次崩溃同一条路径。2026-09-25 一次性爬齐米哈游侧(7:1657 / 9:1151 / 37:807 点)
  // 并按类别约束拟合。cv 侧(w/t/box)与 36 同理:没标定,留空只喂 mhy 模式。
  { area: '渊下宫', map_id: '7',
    cache_box: [null, null, null, null],
    w_re: null, w_im: null, t_re: null, t_im: null,
    mw_re: 0.250267073, mw_im: 0.000041419, mt_re: -958.2875, mt_im: -207.3084,
    rot_deg: 0.00948,
    note: '2026-09-25 fit_region:锚24+键纹59+遗迹机兵41+昼夜机关41(两侧数量全等)164 对,' +
          '残差中位 3.13px;全 1820 点交叉验证中位 3.5px,错用 map2 对照 3081px;cv 未标定,只喂 mhy' },
  { area: '地下矿区', map_id: '9',
    cache_box: [null, null, null, null],
    w_re: null, w_im: null, t_re: null, t_im: null,
    mw_re: 0.249811739, mw_im: 0.000471265, mt_re: -611.6273, mt_im: 126.9478,
    rot_deg: 0.10809,
    note: '2026-09-25 fit_region:锚15+水晶矿86+星蕈68+流明晶石80 = 248 对,残差中位 3.90px;' +
          '全 1229 点交叉验证中位 4.1px,错用 map2 对照 1879px;cv 未标定,只喂 mhy' },
  { area: '空之神殿', map_id: '37',
    cache_box: [null, null, null, null],
    w_re: null, w_im: null, t_re: null, t_im: null,
    mw_re: 0.479275199, mw_im: -0.000857548, mt_re: 334.9573, mt_im: 1602.4237,
    rot_deg: -0.10252,
    note: '2026-09-25 fit_region:锚20+空羽蛾51+技忆团块29 = 100 对,残差中位 4.18px;' +
          '全 1236 点交叉验证中位 4.0px,错用 map2 对照 1039px;cv 未标定,只喂 mhy。' +
          '⚠ 三界路飨祭(2.5)/琉形蜃境(3.8) 不进表:活动地图米哈游已下线(现行 7 张瓦片图里没有),' +
          '三界对 map7 拟合收敛失败(交叉验证 13px、点位多为活动限定内容,现行游戏不存在),' +
          '没有可信真值,保持 map 2 现状' },
];

// map_id -> 「该图原生 -> v3 原生」的换算:cache_region 的 mw/mt 是 v3 -> 该图原生,
// 取复数倒数即反向。没登记的 map(2 及活动图…)默认走 map2 那套 mhyToV3。
// 2026-09-24 收拢:以前 upsertMhyPoints 只特判 '40',map 34/36 重爬会被按 map2 常数写错
// (尺度 0.7497 vs 实际 0.4997/0.5012,差 30%+)—— 迁移脚本能洗回来,但根子在这。
const MHY_TO_V3_BY_MAP = new Map(CACHE_REGIONS.filter((r) => r.mw_re != null).map(
  (r) => [r.map_id, (x_pos, y_pos) => {
    const d = r.mw_re * r.mw_re + r.mw_im * r.mw_im;          // |mw|²
    const dx = x_pos - r.mt_re, dy = y_pos - r.mt_im;
    return { a_v3: (dx * r.mw_re + dy * r.mw_im) / d,
             b_v3: (dy * r.mw_re - dx * r.mw_im) / d };
  }]));
// v3 侧按 area_name 归位用的表:爬虫把 v3 点的 map_id 写死 '2'(v3 站是全局画布),
// upsertV3Points 靠这张表把独立平面地区的行放回自己的 map,详见函数内注释。
const CACHE_REGION_BY_AREA = new Map(CACHE_REGIONS.map((r) => [r.area, r]));

/** 把某地区 v3 点上的标注迁到目标 map_id(migrate_cache_region/migrate_region 共用)。
 *  ⚠ 裸 UPDATE SET map_id 会撞 UNIQUE(source,map_id,point_id):上一次迁移之后,
 *  客户端 2026-09-15 一次批量同步又按默认 map_id='2' 给同一批点补写了行(实测 12 行,
 *  state 全空、同一时间戳),目标行已存在 → 整个事务被顶回滚,一个字段都落不下。
 *  合并规则:state 非空的当准(NULL 是批量同步产物,读时按 done 理解但丢具体状态);
 *  两边 state 同为空/非空则 mark_time 新的当准;准行覆盖目标行后删掉重复行。
 *  返回 {moved, merged}:直接迁移的行数 / 撞行合并掉的行数。 */
export function moveV3Marks(db, mapId, area) {
  const dupOld = db.prepare(`SELECT id, point_id, marked, state, mark_time, note, desc_text
    FROM my_mark WHERE source='v3' AND map_id<>?
    AND point_id IN (SELECT id FROM v3_point WHERE area_name=?)`);
  const dupTgt = db.prepare(`SELECT id, marked, state, mark_time FROM my_mark
    WHERE source='v3' AND map_id=? AND point_id=?`);
  const moveMark = db.prepare('UPDATE my_mark SET map_id=? WHERE id=?');
  const fillTgt = db.prepare(`UPDATE my_mark SET marked=?, state=?, mark_time=?,
    note=COALESCE(note,?), desc_text=COALESCE(desc_text,?) WHERE id=?`);
  const delMark = db.prepare('DELETE FROM my_mark WHERE id=?');
  let moved = 0, merged = 0;
  for (const m of dupOld.all(mapId, area)) {
    const t = dupTgt.get(mapId, m.point_id);
    if (!t) { moveMark.run(mapId, m.id); moved++; continue; }
    const oldWins = ((m.state != null) !== (t.state != null))
      ? m.state != null
      : String(m.mark_time || '') > String(t.mark_time || '');
    if (oldWins) fillTgt.run(m.marked, m.state, m.mark_time, m.note, m.desc_text, t.id);
    delMark.run(m.id); merged++;
  }
  return { moved, merged };
}

export const DB_FILE = process.env.YSMAP_DB || path.join(HERE, 'data', 'ysmap.db');

/** 打开(必要时创建)数据库并应用 schema.sql */
export function openDb(file = DB_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(fs.readFileSync(path.join(HERE, 'schema.sql'), 'utf8'));
  migrate(db);
  return db;
}

/** 轻量迁移:给已存在的库补上后加的列 */
function migrate(db) {
  const addCol = (table, col, decl) => {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!have.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  };
  addCol('category_map', 'scope', "TEXT NOT NULL DEFAULT 'out'");
  addCol('mhy_point', 'desc_text', 'TEXT');   // 点位描述(需登录调单点详情接口逐条抓)
  addCol('mhy_point', 'desc_at', 'TEXT');
  addCol('mhy_point', 'desc_raw', 'TEXT');    // 取不到正文时的原始响应(排查字段结构用)
  // region_map 一开始只有 (area_name,map_id,name),后来把换算常数也放进来了 —— 老库要补列
  addCol('region_map', 's', 'REAL');
  addCol('region_map', 'rot', 'REAL');
  addCol('region_map', 'tx', 'REAL');
  addCol('region_map', 'ty', 'REAL');
  // 地区 → 米哈游 map_id(见 REGION_MAPS)。Python 侧直接读这张表,避免两边各写一份。
  const st = db.prepare(`INSERT INTO region_map (area_name,map_id,name,s,rot,tx,ty,note,updated_at)
    VALUES (?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(area_name) DO UPDATE SET map_id=excluded.map_id, name=excluded.name,
      s=excluded.s, rot=excluded.rot, tx=excluded.tx, ty=excluded.ty,
      note=excluded.note, updated_at=datetime('now')`);
  for (const r of REGION_MAPS) st.run(r.area_name, r.map_id, r.name ?? null,
    r.s ?? null, r.rot ?? null, r.tx ?? null, r.ty ?? null, r.note ?? null);
  // 缓存簇 → 地区 + 该地区自己的两套换算(见 CACHE_REGIONS)
  const stc = db.prepare(`INSERT INTO cache_region
    (area_name,map_id,cx0,cx1,cy0,cy1,w_re,w_im,t_re,t_im,mw_re,mw_im,mt_re,mt_im,scale,rot_deg,note,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(area_name) DO UPDATE SET map_id=excluded.map_id,
      cx0=excluded.cx0, cx1=excluded.cx1, cy0=excluded.cy0, cy1=excluded.cy1,
      w_re=excluded.w_re, w_im=excluded.w_im, t_re=excluded.t_re, t_im=excluded.t_im,
      mw_re=excluded.mw_re, mw_im=excluded.mw_im, mt_re=excluded.mt_re, mt_im=excluded.mt_im,
      scale=excluded.scale, rot_deg=excluded.rot_deg, note=excluded.note, updated_at=datetime('now')`);
  for (const r of CACHE_REGIONS) {
    const [cx0, cx1, cy0, cy1] = r.cache_box;
    stc.run(r.area, r.map_id, cx0, cx1, cy0, cy1,
      r.w_re, r.w_im, r.t_re, r.t_im, r.mw_re, r.mw_im, r.mt_re, r.mt_im,
      r.scale ?? null, r.rot_deg ?? null, r.note ?? null);
  }
  addCol('mhy_point', 'desc_img', 'TEXT');    // 详情配图 URL
  addCol('mhy_point', 'spot_id', 'INTEGER');  // 对应「标点」id(按坐标精确匹配)
  addCol('mhy_point', 'spot_name', 'TEXT');   // 标点名称(比分类名更具体)
  addCol('mhy_point', 'spot_nick', 'TEXT');   // 标点玩家昵称
  addCol('my_mark', 'desc_text', 'TEXT');     // 标注时的描述快照
  addCol('my_mark', 'state', 'TEXT');         // done=已完成 / none=取消 / doing=进行中(2026-09-25 停用) / NULL=旧数据(按 done 读)
}

/** 回写米哈游点位描述(由浏览器端登录后逐条抓取,支持分批断点续跑)
 *  raw:详情接口的原始响应(默认每次都存,便于回看 video / 纠错名单 / 更新时间等字段);
 *       单条截断到 MAX_DESC_RAW 字符,不需要时用 `crawl.mjs slim` 清掉。 */
export const MAX_DESC_RAW = 8000;
export function setMhyDesc(db, items) {
  const st = db.prepare(`UPDATE mhy_point SET desc_text=?, desc_img=?, desc_at=COALESCE(?, datetime('now')), desc_raw=?
    WHERE id=?`);
  return tx(db, () => {
    let n = 0;
    for (const it of items) {
      const id = Number(it.id ?? it.point_id);
      if (!Number.isFinite(id)) continue;
      const raw = it.raw == null ? null : String(it.raw).slice(0, MAX_DESC_RAW);
      n += st.run(it.desc == null ? null : String(it.desc), it.img == null ? null : String(it.img),
        it.at ?? null, raw, id).changes;
    }
    return n;
  });
}

/** 描述抓取进度 */
export function descProgress(db, map_id = '2') {
  const r = db.prepare(`SELECT COUNT(*) total,
      SUM(CASE WHEN desc_at IS NULL THEN 1 ELSE 0 END) pending,
      SUM(CASE WHEN desc_at IS NOT NULL THEN 1 ELSE 0 END) done,
      SUM(CASE WHEN desc_at IS NOT NULL AND desc_text IS NOT NULL AND TRIM(desc_text)<>'' THEN 1 ELSE 0 END) with_content,
      SUM(CASE WHEN desc_img IS NOT NULL AND TRIM(desc_img)<>'' THEN 1 ELSE 0 END) with_img
    FROM mhy_point WHERE map_id=?`).get(String(map_id));
  return r;
}

/** 还缺描述的点位(浏览器端拿来分批抓)
 *  判重依据是 desc_at(尝试过的时间)而不是 desc_text 是否为空 ——
 *  否则“接口成功但本来就没有正文”的点位会每次都被重抓,白白浪费请求。
 *  includeEmpty=true 时连“试过但没拿到正文”的也返回(用于人工重试)。 */
export function mhyNeedDesc(db, { map_id = '2', scopes = ['chest', 'challenge', 'oculus'], limit = 100, markedOnly = false, includeEmpty = false, unmatchedOnly = false } = {}) {
  const ph = scopes.map(() => '?').join(',');
  const scopeCond = scopes.length
    ? `AND EXISTS (SELECT 1 FROM category_map c WHERE c.mhy_label_id = p.label_id AND c.scope IN (${ph}))`
    : '';
  const markCond = markedOnly
    ? `AND EXISTS (SELECT 1 FROM my_mark k WHERE k.source='mhy' AND k.point_id = p.id AND k.marked=1)`
    : '';
  // 只在“两站没配上对”的点位上先抓(这类最需要描述来人工判断)
  const unmatchCond = unmatchedOnly
    ? `AND NOT EXISTS (SELECT 1 FROM point_map pm WHERE pm.mhy_point_id = p.id)`
    : '';
  const descCond = includeEmpty
    ? `AND (p.desc_at IS NULL OR p.desc_text IS NULL OR TRIM(p.desc_text) = '')`
    : `AND p.desc_at IS NULL`;
  return db.prepare(`SELECT p.id, p.title, p.label_name, p.x_pos, p.y_pos
      FROM mhy_point p
     WHERE p.map_id = ? ${descCond}
     ${scopeCond} ${markCond} ${unmatchCond}
     ORDER BY p.id LIMIT ?`).all(String(map_id), ...scopes, Math.min(Number(limit) || 100, 2000));
}

/** 描述覆盖率(细分:未尝试 / 试过有正文 / 试过无正文)+ 原始响应占用 */
export function descStats(db, map_id = '2') {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const hasText = "desc_text IS NOT NULL AND TRIM(desc_text) <> ''";
  return {
    mhy: one(`SELECT COUNT(*) total,
        SUM(CASE WHEN desc_at IS NULL THEN 1 ELSE 0 END) untouched,
        SUM(CASE WHEN desc_at IS NOT NULL AND ${hasText} THEN 1 ELSE 0 END) has_desc,
        SUM(CASE WHEN desc_at IS NOT NULL AND NOT (${hasText}) THEN 1 ELSE 0 END) tried_empty,
        SUM(CASE WHEN desc_raw IS NOT NULL THEN 1 ELSE 0 END) raw_count,
        COALESCE(SUM(LENGTH(desc_raw)), 0) raw_chars
      FROM mhy_point WHERE map_id=?`, String(map_id)),
    v3: one(`SELECT COUNT(*) total,
        SUM(CASE WHEN content IS NOT NULL AND TRIM(content)<>'' THEN 1 ELSE 0 END) has_desc
      FROM v3_point WHERE map_id=?`, String(map_id)),
  };
}

// ---------------------------------------------------------------
// 关注范围(scope):只关心 宝箱 / 挑战机关 / 神瞳类
//   其余分类(动物、素材、肉、垂钓、木材、矿物…)一律 scope='out',不参与配对
// ---------------------------------------------------------------
export const SCOPE_RULES = [
  ['oculus', /神瞳|玉髓|流明石|净光翎|旋曜玉帛|圣章石|影生翼滴|苍灵鲤/],
  ['chest', /宝箱|藏物箱|地灵龛|宝匣/],
  // 兰那罗 = 须弥那些要找到并帮忙的兰那罗(米哈游 label 395「兰那罗1」/ 424「兰那罗2」,
  // v3 那边 title=兰那罗,type=见闻)。归到 challenge:和「仙灵」一样是"找到并互动"的点。
  ['challenge', /挑战|机关|解谜|谜|仙灵|火炬|立方|方碑|石碑|试炼|兰那罗/],
];

// 「机关」这两个字既指解谜装置(压力机关 / 火炬机关 / 机关立方 / 风车机关…),
// 也出现在怪物名字里 —— 「发条机关」四个字连起来就是一个怪物的名字(枫丹/挪德卡莱的机械怪),
// 跟宝箱、神瞳那类"去收集的点"毫无关系。下面两条是给这类怪兜底用的。
//
//   1) 米哈游自己的「敌人」一级大类里的一切都不是待收集点(label 494 发条机关 327 个点、
//      204 恒常机关阵列)。以前只按名字判,会被 /机关/ 捞进 challenge —— 用户就是这么看到
//      一堆「发条机关」的。
//   2) 有些机械怪被米哈游挂错了大类(label 530~533/558 维护机关·*、665 秘源机关·巡戒使
//      的 top 居然是「垂钓」),一级大类兜不住,再按名字显式排一次。
export const SCOPE_DENY = /发条机关|维护机关|秘源机关|恒常机关阵列/;

/** 按米哈游分类名 + 一级大类判定关注范围 */
export function scopeOf(labelName, mhyTop) {
  const s = String(labelName || '');
  if (String(mhyTop || '') === '敌人') return 'out';
  if (SCOPE_DENY.test(s)) return 'out';
  for (const [scope, re] of SCOPE_RULES) if (re.test(s)) return scope;
  // 米哈游「解谜宝箱」这个大类的子类都是“达成条件才出箱”的点(仙灵/碎石/篷篷果/雷灵…),
  // 归到 challenge,而不是按大类一律算宝箱
  if (mhyTop === '解谜宝箱') return 'challenge';
  return 'out';
}

const tx = (db, fn) => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
};

// ---------------------------------------------------------------
// 写入:mhy 点位
// ---------------------------------------------------------------
const MHY_UPSERT = `
INSERT INTO mhy_point
 (id,map_id,label_id,label_name,area_id,area_name,group_id,floor_id,floor_name,title,nick_name,kind_id,
  x_pos,y_pos,lat_m,lng_m,a_v3,b_v3,z_level,icon_sign,display_state,special_serial,author_name,ctime,raw_json,updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
ON CONFLICT(id) DO UPDATE SET
  map_id=excluded.map_id, label_id=excluded.label_id, label_name=excluded.label_name,
  area_id=excluded.area_id, area_name=COALESCE(excluded.area_name, mhy_point.area_name),
  group_id=excluded.group_id, floor_id=excluded.floor_id, floor_name=excluded.floor_name,
  title=COALESCE(excluded.title, mhy_point.title),
  nick_name=COALESCE(excluded.nick_name, mhy_point.nick_name),
  kind_id=COALESCE(excluded.kind_id, mhy_point.kind_id),
  x_pos=excluded.x_pos, y_pos=excluded.y_pos, lat_m=excluded.lat_m, lng_m=excluded.lng_m,
  a_v3=excluded.a_v3, b_v3=excluded.b_v3, z_level=excluded.z_level, icon_sign=excluded.icon_sign,
  display_state=excluded.display_state, special_serial=excluded.special_serial,
  author_name=excluded.author_name, ctime=excluded.ctime, raw_json=excluded.raw_json,
  updated_at=datetime('now')`;

export function upsertMhyPoints(db, pts) {
  const st = db.prepare(MHY_UPSERT);
  return tx(db, () => {
    let n = 0;
    for (const p of pts) {
      // a_v3/b_v3 是"v3 原生坐标"这个统一口径。独立平面地区(map 34/40/36)必须用
      // 自己那组换算,否则按 map2 常数反算出来是错的(尺度就差 30%+)。
      // 2026-09-24 改成查表(见 MHY_TO_V3_BY_MAP):以前只特判 '40',map 34/36 重爬写错。
      const mid = String(p.map_id ?? '2');
      const { a_v3, b_v3 } = (MHY_TO_V3_BY_MAP.get(mid) ?? mhyToV3)(p.x_pos, p.y_pos);
      st.run(
        p.id, mid, p.label_id ?? null, p.label_name ?? null,
        p.area_id ?? null, p.area_name ?? null, p.group_id ?? null, p.floor_id ?? null, p.floor_name ?? null,
        p.title ?? null, p.nick_name ?? null, p.kind_id ?? null,
        p.x_pos, p.y_pos, p.y_pos, p.x_pos, a_v3, b_v3,
        p.z_level ?? 0, p.icon_sign ?? null, p.display_state ?? null, p.special_serial ?? null,
        p.author_name ?? null, p.ctime ?? null, p.raw_json ?? null,
      );
      n++;
    }
    return n;
  });
}

// ---------------------------------------------------------------
// 写入:v3 点位
// ---------------------------------------------------------------
const V3_UPSERT = `
INSERT INTO v3_point
 (id,map_id,area_id,area_name,item_id,item_name,type_id,type_name,title,marker_stamp,content,linkage_id,
  a_v3,b_v3,lat_m,lng_m,refresh_time,hidden_flag,extra_json,raw_json,updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
ON CONFLICT(id) DO UPDATE SET
  map_id=excluded.map_id, area_id=COALESCE(excluded.area_id, v3_point.area_id),
  area_name=COALESCE(excluded.area_name, v3_point.area_name),
  item_id=COALESCE(excluded.item_id, v3_point.item_id),
  item_name=COALESCE(excluded.item_name, v3_point.item_name),
  type_id=COALESCE(excluded.type_id, v3_point.type_id),
  type_name=COALESCE(excluded.type_name, v3_point.type_name),
  title=excluded.title, marker_stamp=excluded.marker_stamp, content=excluded.content,
  linkage_id=excluded.linkage_id, a_v3=excluded.a_v3, b_v3=excluded.b_v3,
  lat_m=excluded.lat_m, lng_m=excluded.lng_m, refresh_time=excluded.refresh_time,
  hidden_flag=excluded.hidden_flag, extra_json=excluded.extra_json, raw_json=excluded.raw_json,
  updated_at=datetime('now')`;

export function upsertV3Points(db, pts) {
  const st = db.prepare(V3_UPSERT);
  return tx(db, () => {
    let n = 0;
    for (const p of pts) {
      // 独立平面地区(旧日之海/霜月/远古圣山)按 area_name 归位:map_id 用该地区的,
      // lat/lng 用它的 mw/mt(v3 -> 该图原生)。2026-09-24 修:以前无脑 map2 常数 +
      // 调用方的 map_id(爬虫写死 '2'),v3 重爬会把已迁移的行打回错误平面 ——
      // 远古圣山那 1537 行按 map2 算出的 lat/lng 落在璃月/龙脊雪山,会污染
      // /api/nearby?map_id=2(实测 22 颗火瞳投过去离最近 map2 点中位 15px,全是薄荷/史莱姆
      // 这类随机点)。归位后与 migrate_cache_region.mjs 的结果逐字节一致(同一组 mw/mt)。
      const reg = CACHE_REGION_BY_AREA.get(p.area_name || '');
      const mid = reg ? reg.map_id : String(p.map_id ?? '2');
      const { x_pos, y_pos } = (reg && reg.mw_re != null)
        ? { x_pos: reg.mw_re * p.a_v3 - reg.mw_im * p.b_v3 + reg.mt_re,
            y_pos: reg.mw_im * p.a_v3 + reg.mw_re * p.b_v3 + reg.mt_im }
        : v3ToMhy(p.a_v3, p.b_v3);
      st.run(
        p.id, mid, p.area_id ?? null, p.area_name ?? null,
        p.item_id ?? null, p.item_name ?? null, p.type_id ?? null, p.type_name ?? null,
        p.title ?? null, p.marker_stamp ?? null, p.content ?? null, p.linkage_id ?? null,
        p.a_v3, p.b_v3, y_pos, x_pos,
        p.refresh_time ?? 0, p.hidden_flag ?? 0,
        p.extra_json ?? null, p.raw_json ?? null,
      );
      n++;
    }
    return n;
  });
}

// ---------------------------------------------------------------
// 写入:我的标注
// ---------------------------------------------------------------
const MARK_UPSERT = `
INSERT INTO my_mark
 (source,map_id,point_id,title,label_id,label_name,lat_m,lng_m,x_pos,y_pos,a_v3,b_v3,marked,state,mark_time,desc_text,note,raw_json,synced_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
ON CONFLICT(source,map_id,point_id) DO UPDATE SET
  title=COALESCE(excluded.title, my_mark.title),
  label_id=COALESCE(excluded.label_id, my_mark.label_id),
  label_name=COALESCE(excluded.label_name, my_mark.label_name),
  lat_m=COALESCE(excluded.lat_m, my_mark.lat_m), lng_m=COALESCE(excluded.lng_m, my_mark.lng_m),
  x_pos=COALESCE(excluded.x_pos, my_mark.x_pos), y_pos=COALESCE(excluded.y_pos, my_mark.y_pos),
  a_v3=COALESCE(excluded.a_v3, my_mark.a_v3), b_v3=COALESCE(excluded.b_v3, my_mark.b_v3),
  marked=excluded.marked,
  state=COALESCE(excluded.state, my_mark.state),
  mark_time=COALESCE(excluded.mark_time, my_mark.mark_time),
  desc_text=COALESCE(excluded.desc_text, my_mark.desc_text),
  note=COALESCE(excluded.note, my_mark.note),
  raw_json=COALESCE(excluded.raw_json, my_mark.raw_json),
  synced_at=datetime('now')`;

export function upsertMarks(db, marks) {
  const st = db.prepare(MARK_UPSERT);
  return tx(db, () => {
    let n = 0;
    for (const m of marks) {
      const src = m.source;
      const inM = m.lat_m != null && m.lng_m != null ? { lat_m: m.lat_m, lng_m: m.lng_m } : null;
      const conv = src === 'v3' && m.a_v3 != null ? v3ToMhy(m.a_v3, m.b_v3) : null;
      const lat_m = inM ? inM.lat_m : m.y_pos ?? (conv ? conv.y_pos : null);
      const lng_m = inM ? inM.lng_m : m.x_pos ?? (conv ? conv.x_pos : null);
      st.run(
        src, String(m.map_id ?? '2'), m.point_id ?? null, m.title ?? null,
        m.label_id ?? null, m.label_name ?? null,
        lat_m, lng_m,
        m.x_pos ?? conv?.x_pos ?? null, m.y_pos ?? conv?.y_pos ?? null,
        m.a_v3 ?? (lng_m != null ? mhyToV3(lng_m, lat_m).a_v3 : null),
        m.b_v3 ?? (lat_m != null ? mhyToV3(lng_m, lat_m).b_v3 : null),
        m.marked ? 1 : 0, m.state ?? null, m.mark_time ?? null, m.desc_text ?? null, m.note ?? null, m.raw_json ?? null,
      );
      n++;
    }
    return n;
  });
}

/**
 * 只给 id/条目的轻量同步:坐标/标题从点位表补齐
 * 浏览器端只需把接口/localStorage 里的 id 数组发过来即可。
 * items 形态(米哈游标注接口的条目就是这三个字段):
 *   [{ point_id, mark_id, label_id }]  —— 注意 point_id 才是官方点位 id,id 是“标注 id”
 * 库里没有该点位时(例如玩家自定义标点)仍保留这条标注,只是坐标/标题留空。
 */
export function upsertMarkIds(db, { source, ids, items, map_id = '2', marked = 1, markTimes = null, note = null } = {}) {
  if (source !== 'mhy' && source !== 'v3') throw new Error('source 必须是 mhy / v3');
  const rows = [];
  if (Array.isArray(items) && items.length) {
    for (const it of items) {
      const pid = Number(it.point_id ?? it.pointId ?? it.id);
      if (!Number.isFinite(pid)) continue;
      rows.push({ point_id: pid, mark_id: it.mark_id ?? it.markId ?? null, label_id: it.label_id ?? null });
    }
  } else if (Array.isArray(ids)) {
    for (const id of ids) rows.push({ point_id: Number(id), mark_id: null, label_id: null });
  } else {
    throw new Error('需要 ids 数组或 items 数组');
  }

  const table = source === 'mhy' ? 'mhy_point' : 'v3_point';
  const get = db.prepare(`SELECT * FROM ${table} WHERE id = ?`);
  const marks = [];
  let unknown = 0;
  for (const r of rows) {
    const given = markTimes && markTimes[r.point_id] ? String(markTimes[r.point_id]) : null;
    // 标记(1)时没给时间就自己打一个,便于以后看“什么时候标的”
    const mt = given || (marked === 1 ? new Date().toISOString() : null);
    const p = get.get(r.point_id);
    if (!p) {
      unknown++;
      marks.push({
        source, map_id, point_id: r.point_id, title: null,
        label_id: r.label_id ?? null, label_name: null,
        marked, mark_time: mt, note,
        raw_json: JSON.stringify({ src: 'id-list', missing_point: true, mark_id: r.mark_id, label_id: r.label_id }),
      });
      continue;
    }
    marks.push(source === 'mhy'
      ? {
        source, map_id, point_id: p.id, title: p.title, label_id: r.label_id ?? p.label_id, label_name: p.label_name,
        x_pos: p.x_pos, y_pos: p.y_pos, lat_m: p.lat_m, lng_m: p.lng_m, a_v3: p.a_v3, b_v3: p.b_v3,
        marked, mark_time: mt, note, desc_text: p.desc_text ?? null,
        raw_json: JSON.stringify({ src: 'id-list', mark_id: r.mark_id, label_id: r.label_id ?? p.label_id }),
      }
      : {
        source, map_id, point_id: p.id, title: p.title, label_id: p.type_id, label_name: p.type_name,
        a_v3: p.a_v3, b_v3: p.b_v3, lat_m: p.lat_m, lng_m: p.lng_m,
        marked, mark_time: mt, note, desc_text: p.content ?? null,
        raw_json: JSON.stringify({ src: 'id-list', mark_id: r.mark_id }),
      });
  }
  return { written: upsertMarks(db, marks), unknown };
}

// ---------------------------------------------------------------
// 处理状态(done 已完成 / none 取消;doing 已停用)+ 附近点位
//   state 语义:
//     · my_mark.state = 'done',marked=1
//     · 取消 = marked=0(保留历史行)
//     · 站点原生同步过来的标记不带 state(NULL)→ 读取时按 done 算,
//       并且 COALESCE 保住 App 里显式设过的状态,不会被网页端覆盖
//     · doing 2026-09-25 停用:stateOfRow / mergeState 仍认它(读存量),
//       写入一律归一化成 none(见 applyMarkState),存量跑 migrate_doing.mjs
// ---------------------------------------------------------------
export const MARK_STATES = ['doing', 'done', 'none'];
export const stateOfRow = (marked, state) =>
  (state === 'doing' ? 'doing' : (marked ? 'done' : 'none'));

/** 把某个点(v3 侧 / mhy 侧,任一侧或两侧)设为某个状态,两侧一起写 */
export function applyMarkState(db, { map_id = '2', state, v3_id = null, mhy_id = null, note = null } = {}) {
  let st = String(state ?? '').toLowerCase();
  // 2026-09-25 进行中状态停用:doing 一律按未完成(marked=0 / state='none')写。
  // 旧版 APK(versionCode ≤39)的「→ 进行中」按钮还在发 doing,归一化后它只会
  // 产生 none 行 —— 库里不再新增 doing;存量由 migrate_doing.mjs 清掉。
  if (st === 'doing') st = 'none';
  if (!MARK_STATES.includes(st)) throw new Error('state 必须是 done / none(doing 已停用)');
  const vid = v3_id == null || v3_id === '' ? null : Number(v3_id);
  const mid = mhy_id == null || mhy_id === '' ? null : Number(mhy_id);
  if (vid == null && mid == null) throw new Error('需要 v3_id 或 mhy_id');
  const marked = st === 'none' ? 0 : 1;
  const now = new Date().toISOString();
  const marks = [];
  if (mid != null) {
    const p = db.prepare('SELECT * FROM mhy_point WHERE id=?').get(mid);
    if (p) marks.push({
      source: 'mhy', map_id, point_id: p.id, title: p.title,
      label_id: p.label_id, label_name: p.label_name,
      x_pos: p.x_pos, y_pos: p.y_pos, lat_m: p.lat_m, lng_m: p.lng_m, a_v3: p.a_v3, b_v3: p.b_v3,
      marked, state: st, mark_time: marked ? now : null, note,
      desc_text: p.desc_text ?? null, raw_json: JSON.stringify({ src: 'app', state: st }),
    });
  }
  if (vid != null) {
    const p = db.prepare('SELECT * FROM v3_point WHERE id=?').get(vid);
    if (p) marks.push({
      source: 'v3', map_id, point_id: p.id, title: p.title,
      label_id: p.type_id, label_name: p.type_name,
      a_v3: p.a_v3, b_v3: p.b_v3, lat_m: p.lat_m, lng_m: p.lng_m,
      marked, state: st, mark_time: marked ? now : null, note,
      desc_text: p.content ?? null, raw_json: JSON.stringify({ src: 'app', state: st }),
    });
  }
  if (!marks.length) throw new Error('点位在库里找不到(mhy_id/v3_id 都不存在)');
  return { written: upsertMarks(db, marks), state: st, marked, applied: marks.map((m) => ({ source: m.source, point_id: m.point_id })) };
}

/** 一行 my_mark → 网页端要的最小结构 */
export const markRowToSnap = (r) => ({
  source: r.source, point_id: r.point_id, title: r.title, cat: r.label_name,
  lat: r.lat_m, lng: r.lng_m, a: r.a_v3, b: r.b_v3,
  state: stateOfRow(r.marked, r.state), at: r.mark_time,
});

/** 标记快照:给两个网页端做"实时同步"用(只要坐标 + 状态)
 *  注意「已取消」的行也要发出去(marked=0 / state='none')——
 *  否则网页端只知道“要标什么”,不知道“要取消什么”,取消就同步不过去。 */
export function marksSnapshot(db, { map_id = '2' } = {}) {
  const rows = db.prepare(`SELECT source, point_id, title, label_name, lat_m, lng_m, a_v3, b_v3, marked, state, mark_time
      FROM my_mark WHERE map_id=?`).all(String(map_id));
  return rows.map(markRowToSnap);
}

/** 按 'source:point_id' 取若干行 —— 增量同步只回这几条,不用回 615KB 全量 */
export function marksByKeys(db, keys, map_id = '2') {
  const ks = [...new Set(keys.filter((k) => k != null).map(String))];
  if (!ks.length) return [];
  const out = [];
  for (let i = 0; i < ks.length; i += 400) {          // SQLite 参数上限 999,分批
    const chunk = ks.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    out.push(...db.prepare(`SELECT source, point_id, title, label_name, lat_m, lng_m, a_v3, b_v3, marked, state, mark_time
        FROM my_mark WHERE map_id=? AND (source || ':' || point_id) IN (${ph})`)
      .all(String(map_id), ...chunk).map(markRowToSnap));
  }
  return out;
}

/** 「只有摩拉」的点位(木匣/石堆/摩拉调查点/各种匣…)。
 *  这类点位跑一趟只拿摩拉,找宝箱/神瞳的人可以直接跳过 —— 默认不在附近列表里显示。
 *  判据走正文而不是标题:「沙堆」这种标题里既有给摩拉的、也有「吹散后出现岩蕈兽」的,
 *  按标题一刀切会误伤;而「圣遗物调查点」正文也提摩拉,但它有圣遗物,必须留着。 */
const NON_MORA_REWARD = /原石|圣遗物|神瞳|玉髓|流明石|净光翎|旋曜玉帛|圣章石|影生翼滴|苍灵鲤|图纸|宝箱|武器|命座|突破|经验|仙灵|地灵龛|秘境|深渊/;
export const isMoraOnly = (text) => {
  const t = String(text || '');
  return /摩拉/.test(t) && !NON_MORA_REWARD.test(t);
};

/** 视野/半径内的点位(统一米哈游口径),带处理状态 —— 安卓悬浮框与网页端共用 */
export function nearbyPoints(db, {
  map_id = '2', lng, lat, r = 150, limit = 60,
  scopes = ['chest', 'challenge', 'oculus'], includeDone = false, doneOnly = false, includeMora = false,
} = {}) {
  const LNG = Number(lng), LAT = Number(lat);
  if (!Number.isFinite(LNG) || !Number.isFinite(LAT)) throw new Error('需要 lng / lat(米哈游口径)');
  const R = Math.max(5, Math.min(Number(r) || 150, 3000));
  const lim = Math.max(1, Math.min(Number(limit) || 60, 500));
  const scopeRows = db.prepare('SELECT DISTINCT mhy_label_id, scope FROM category_map WHERE map_id=? AND mhy_label_id IS NOT NULL').all(String(map_id));
  const scopeOfLabel = new Map(scopeRows.map((x) => [x.mhy_label_id, x.scope]));
  const scopeSet = Array.isArray(scopes) && scopes.length ? new Set(scopes) : null;
  const x1 = LNG - R, x2 = LNG + R, y1 = LAT - R, y2 = LAT + R;
  const LIM = Math.min(4000, lim * 30);

  const MHY_OF_V3 = `(SELECT pm.mhy_point_id FROM point_map pm WHERE pm.v3_point_id=v.id AND pm.map_id=v.map_id LIMIT 1)`;
  // v3 那侧的图片在 raw_json.picture 里(玩家上传的实景图,22081 个点有)。
  // 以前只取配对到的 mhy desc_img,所以「没配上对的 v3 点」图片永远是空的 —— 比如 v3:24725。
  // 攻略视频也一样在 v3 侧:raw_json.videoPath(9610 个点有,全是 bilibili 带 ?t=&p= 的
  // 分 P 跳转链接;米哈游那边没有这个字段)。悬浮窗标题右边的「▶ 视频」按钮用它。
  const v3rows = db.prepare(`SELECT v.id AS v3_id, ${MHY_OF_V3} AS mhy_id,
        v.title AS v3_title, v.item_name AS v3_item, v.content AS v3_content,
        v.type_name AS v3_type, v.area_name AS v3_area, v.a_v3, v.b_v3, v.lat_m, v.lng_m,
        NULLIF(json_extract(v.raw_json,'$.picture'), '') AS v3_img,
        NULLIF(json_extract(v.raw_json,'$.videoPath'), '') AS v3_video,
        m.title AS mhy_title, m.label_name AS mhy_label, m.label_id AS mhy_label_id,
        m.desc_text AS mhy_desc, m.desc_img AS mhy_img,
        vk.marked AS v_marked, vk.state AS v_state, mk.marked AS m_marked, mk.state AS m_state
      FROM v3_point v
      LEFT JOIN mhy_point m ON m.id = ${MHY_OF_V3}
      LEFT JOIN my_mark vk ON vk.source='v3' AND vk.point_id=v.id AND vk.map_id=v.map_id
      LEFT JOIN my_mark mk ON mk.source='mhy' AND mk.point_id=m.id AND mk.map_id=v.map_id
     WHERE v.map_id=? AND v.lng_m BETWEEN ? AND ? AND v.lat_m BETWEEN ? AND ?
     ORDER BY (v.lng_m-?)*(v.lng_m-?)+(v.lat_m-?)*(v.lat_m-?) LIMIT ?`)
    .all(String(map_id), x1, x2, y1, y2, LNG, LNG, LAT, LAT, LIM);

  const mrows = db.prepare(`SELECT m.id AS mhy_id, m.title AS mhy_title, m.label_name AS mhy_label,
        m.label_id AS mhy_label_id, m.desc_text AS mhy_desc, m.desc_img AS mhy_img,
        m.x_pos, m.y_pos, m.lat_m, m.lng_m,
        m.a_v3, m.b_v3, k.marked AS m_marked, k.state AS m_state
      FROM mhy_point m
      LEFT JOIN my_mark k ON k.source='mhy' AND k.point_id=m.id AND k.map_id=m.map_id
     WHERE m.map_id=? AND m.lng_m BETWEEN ? AND ? AND m.lat_m BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM point_map pm WHERE pm.mhy_point_id=m.id AND pm.map_id=m.map_id)
     ORDER BY (m.lng_m-?)*(m.lng_m-?)+(m.lat_m-?)*(m.lat_m-?) LIMIT ?`)
    .all(String(map_id), x1, x2, y1, y2, LNG, LNG, LAT, LAT, LIM);

  const all = [];
  for (const v of v3rows) {
    const vDesc = (v.v3_content && v.v3_content.trim()) || v.mhy_desc || '';
    all.push({
      key: 'v3:' + v.v3_id, v3_id: v.v3_id, mhy_id: v.mhy_id,
      title: v.v3_title || v.v3_item || v.mhy_title || ('#' + v.v3_id),
      desc: vDesc, img: v.v3_img || v.mhy_img || null,
      video: v.v3_video || null,
      // 两张都有时:默认显示 v3 的实景图,再给一张米哈游官方的(客户端给两个「＋」分别放大)
      img_tag: v.v3_img ? 'V3' : (v.mhy_img ? '官方' : null),
      img2: (v.v3_img && v.mhy_img) ? v.mhy_img : null,
      img2_tag: (v.v3_img && v.mhy_img) ? '官方' : null,
      cat: v.v3_type || v.mhy_label || '', area: v.v3_area || '',
      lat: v.lat_m, lng: v.lng_m, a: v.a_v3, b: v.b_v3,
      dist: Math.hypot(v.lng_m - LNG, v.lat_m - LAT),
      east: v.lng_m - LNG, north: LAT - v.lat_m,
      state: mergeState(v.m_marked, v.m_state, v.v_marked, v.v_state),
      v3_state: stateOfRow(v.v_marked, v.v_state),
      mhy_state: v.mhy_id != null ? stateOfRow(v.m_marked, v.m_state) : null,
      mora: isMoraOnly(vDesc),
      // 没配对的 v3 点也要先按名字过一遍 SCOPE_RULES —— 否则「兰那罗」这种
      // type=见闻 的点会一律落成 'out' 被过滤掉
      _scope: v.mhy_label_id != null ? (scopeOfLabel.get(v.mhy_label_id) ?? scopeOf(v.mhy_label))
        : (scopeOf(v.v3_title || v.v3_item) !== 'out' ? scopeOf(v.v3_title || v.v3_item)
          : v3CatOf({ type_name: v.v3_type, title: v.v3_title || v.v3_item }) === '宝箱类' ? 'chest'
            : v3CatOf({ type_name: v.v3_type, title: v.v3_title || v.v3_item }) === '解谜类' ? 'challenge' : 'out'),
    });
  }
  for (const m of mrows) {
    all.push({
      key: 'mhy:' + m.mhy_id, v3_id: null, mhy_id: m.mhy_id,
      title: m.mhy_title || m.mhy_label || ('#' + m.mhy_id),
      desc: m.mhy_desc || '', img: m.mhy_img || null,
      video: null,       // 攻略视频只有 v3 侧有(raw_json.videoPath)
      img_tag: m.mhy_img ? '官方' : null,
      img2: null, img2_tag: null,
      cat: m.mhy_label || '', area: '',
      lat: m.lat_m, lng: m.lng_m, a: m.a_v3, b: m.b_v3,
      dist: Math.hypot(m.lng_m - LNG, m.lat_m - LAT),
      east: m.lng_m - LNG, north: LAT - m.lat_m,
      state: mergeState(m.m_marked, m.m_state, 0, null),
      v3_state: null, mhy_state: stateOfRow(m.m_marked, m.m_state),
      mora: isMoraOnly(m.mhy_desc),
      _scope: scopeOfLabel.get(m.mhy_label_id) ?? scopeOf(m.mhy_label),
    });
  }

  let rows = all.filter((x) => x.dist <= R && (!scopeSet || scopeSet.has(x._scope)));
  const total = rows.length;
  const moraSkipped = rows.filter((x) => x.mora).length;
  if (!includeMora) rows = rows.filter((x) => !x.mora);
  const unfinished = rows.filter((x) => x.state !== 'done').length;
  if (doneOnly) rows = rows.filter((x) => x.state === 'done');
  else if (!includeDone) rows = rows.filter((x) => x.state !== 'done');
  rows.sort((p, q) => p.dist - q.dist);
  rows = rows.slice(0, lim).map((x) => {
    const { _scope, mora, ...keep } = x;
    return {
      ...keep,
      dist: Number(x.dist.toFixed(1)),
      north: Number(x.north.toFixed(1)),      // 正 = 北
      east: Number(x.east.toFixed(1)),        // 正 = 东
      dir: dir8(x.north, x.east),
    };
  });
  return { r: R, lng: LNG, lat: LAT, total, unfinished, mora_skipped: moraSkipped, count: rows.length, rows };
}

/** 8 方向中文名。统一口径里 +lat 是南、+lng 是东(拿蒙德 lat=153 / 璃月 lat=1792 验过:
 *  蒙德在璃月北边而 lat 更小),所以 north 要取 lat 的相反数。 */
export function dir8(north, east) {
  if (Math.abs(north) < 0.5 && Math.abs(east) < 0.5) return '脚下';
  let a = Math.atan2(east, north) * 180 / Math.PI;   // 0=正北,顺时针
  if (a < 0) a += 360;
  return ['北', '东北', '东', '东南', '南', '西南', '西', '西北'][Math.round(a / 45) % 8];
}

/** 两侧任一侧为 doing 就算 doing,否则任一侧已标记算 done */
function mergeState(mMarked, mState, vMarked, vState) {
  const a = stateOfRow(mMarked, mState), b = stateOfRow(vMarked, vState);
  if (a === 'doing' || b === 'doing') return 'doing';
  if (a === 'done' || b === 'done') return 'done';
  return 'none';
}

// ---------------------------------------------------------------
// 写入:点位映射
// ---------------------------------------------------------------
export function upsertLinks(db, links) {
  const st = db.prepare(`
    INSERT INTO point_map (map_id,mhy_point_id,v3_point_id,lat_m,lng_m,distance,confidence,match_type,verified,note,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(mhy_point_id,v3_point_id) DO UPDATE SET
      map_id=excluded.map_id,
      lat_m=excluded.lat_m, lng_m=excluded.lng_m, distance=excluded.distance,
      confidence=excluded.confidence, match_type=excluded.match_type,
      verified=excluded.verified, note=COALESCE(excluded.note, point_map.note),
      updated_at=datetime('now')`);
  return tx(db, () => {
    let n = 0;
    for (const l of links) {
      st.run(String(l.map_id ?? '2'), l.mhy_point_id ?? null, l.v3_point_id ?? null,
        l.lat_m ?? null, l.lng_m ?? null, l.distance ?? null, l.confidence ?? null,
        l.match_type ?? 'coord', l.verified ? 1 : 0, l.note ?? null);
      n++;
    }
    return n;
  });
}

// ---------------------------------------------------------------
// 米哈游「标点」(spot):名称/昵称/备注 —— 与官方点位表分开存
// ---------------------------------------------------------------
const SPOT_UPSERT = `
INSERT INTO mhy_spot
 (id,map_id,kind_id,kind_name,name,nick_name,content,x_pos,y_pos,lat_m,lng_m,avatar_url,status,
  is_from_game,icon_id,spot_icon,point_group_id,point_group_floor_id,raw_json,updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
ON CONFLICT(id) DO UPDATE SET
  kind_id=COALESCE(excluded.kind_id, mhy_spot.kind_id),
  kind_name=COALESCE(excluded.kind_name, mhy_spot.kind_name),
  name=COALESCE(excluded.name, mhy_spot.name),
  nick_name=COALESCE(excluded.nick_name, mhy_spot.nick_name),
  content=COALESCE(excluded.content, mhy_spot.content),
  x_pos=COALESCE(excluded.x_pos, mhy_spot.x_pos), y_pos=COALESCE(excluded.y_pos, mhy_spot.y_pos),
  lat_m=COALESCE(excluded.lat_m, mhy_spot.lat_m), lng_m=COALESCE(excluded.lng_m, mhy_spot.lng_m),
  avatar_url=COALESCE(excluded.avatar_url, mhy_spot.avatar_url),
  status=COALESCE(excluded.status, mhy_spot.status),
  is_from_game=COALESCE(excluded.is_from_game, mhy_spot.is_from_game),
  icon_id=COALESCE(excluded.icon_id, mhy_spot.icon_id),
  spot_icon=COALESCE(excluded.spot_icon, mhy_spot.spot_icon),
  point_group_id=COALESCE(excluded.point_group_id, mhy_spot.point_group_id),
  point_group_floor_id=COALESCE(excluded.point_group_floor_id, mhy_spot.point_group_floor_id),
  raw_json=COALESCE(excluded.raw_json, mhy_spot.raw_json),
  updated_at=datetime('now')`;

export function upsertMhySpots(db, spots) {
  const st = db.prepare(SPOT_UPSERT);
  return tx(db, () => {
    let n = 0;
    for (const s of spots) {
      const id = Number(s.id ?? s.spot_id);
      if (!Number.isFinite(id)) continue;
      const x = s.x_pos ?? null, y = s.y_pos ?? null;
      const v = x != null && y != null ? mhyToV3(x, y) : { a_v3: null, b_v3: null };
      st.run(id, String(s.map_id ?? '2'), s.kind_id ?? null, s.kind_name ?? null,
        s.name ?? null, s.nick_name ?? null, s.content ?? null,
        x, y, y, x, s.avatar_url ?? null, s.status ?? null,
        s.is_from_game ?? null, s.icon_id ?? null, s.spot_icon ?? null,
        s.point_group_id ?? null, s.point_group_floor_id ?? null,
        JSON.stringify(s));
      n++;
    }
    return n;
  });
}

/** spot 与官方点位按坐标精确对应(spot 就是地图上那个点) */
export function linkSpotsToPoints(db, { map_id = '2' } = {}) {
  return tx(db, () => {
    const r = db.prepare(`UPDATE mhy_point AS p SET
        spot_id = (SELECT s.id FROM mhy_spot s WHERE s.map_id=p.map_id
                    AND ABS(s.x_pos-p.x_pos) < 0.01 AND ABS(s.y_pos-p.y_pos) < 0.01 LIMIT 1),
        spot_name = (SELECT s.name FROM mhy_spot s WHERE s.map_id=p.map_id
                    AND ABS(s.x_pos-p.x_pos) < 0.01 AND ABS(s.y_pos-p.y_pos) < 0.01 LIMIT 1),
        spot_nick = (SELECT s.nick_name FROM mhy_spot s WHERE s.map_id=p.map_id
                    AND ABS(s.x_pos-p.x_pos) < 0.01 AND ABS(s.y_pos-p.y_pos) < 0.01 LIMIT 1)
      WHERE p.map_id = ? AND EXISTS (
        SELECT 1 FROM mhy_spot s WHERE s.map_id=p.map_id
          AND ABS(s.x_pos-p.x_pos) < 0.01 AND ABS(s.y_pos-p.y_pos) < 0.01)`).run(String(map_id));
    return { linked: r.changes };
  });
}

export function spotStats(db, map_id = '2') {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  return {
    spots: one(`SELECT COUNT(*) total, COUNT(DISTINCT kind_id) kinds,
        SUM(CASE WHEN content IS NOT NULL AND TRIM(content)<>'' THEN 1 ELSE 0 END) with_content,
        SUM(CASE WHEN is_from_game=1 THEN 1 ELSE 0 END) from_game,
        SUM(CASE WHEN is_from_game=0 THEN 1 ELSE 0 END) user_made
      FROM mhy_spot WHERE map_id=?`, String(map_id)),
    linked: one(`SELECT COUNT(*) n FROM mhy_point WHERE map_id=? AND spot_id IS NOT NULL`, String(map_id)),
  };
}

// ---------------------------------------------------------------
// 文本相似度:给“用描述判断两站是否同一物”用
//   中文玩家写的短备注,没有分词器也能算:
//     ① 字符 2-gram Dice —— 措辞相近时有效
//     ② 最长公共子串占比 —— 同一实体的说法常有长串重合(如“与NPC「阿尔秋姆」对话”)
//     ③ 引号内专名(「」【】《》“”)重合 —— 图纸名/NPC 名这类最可靠
//   实测:同一点位的两站描述 Dice 多在 0.2~0.5,专名重合则直接拉到 0.6+
// ---------------------------------------------------------------
const ENT_RE = /[「【《“"][^」】》”"]{1,24}[」】》”"]/g;
const normText = (s) => String(s || '').toLowerCase().replace(/[\s\u3000,，。;；:：、!！?？()()\[\]{}<>~`|/\\-]+/g, '');

function bigramDice(a, b) {
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const ga = grams(a), gb = grams(b);
  let inter = 0, na = 0, nb = 0;
  for (const v of ga.values()) na += v;
  for (const v of gb.values()) nb += v;
  for (const [g, v] of ga) if (gb.has(g)) inter += Math.min(v, gb.get(g));
  return (2 * inter) / (na + nb || 1);
}

function longestCommonSubstr(a, b) {
  if (!a || !b) return 0;
  const A = a.slice(0, 240), B = b.slice(0, 240);
  let prev = new Uint16Array(B.length + 1), cur = new Uint16Array(B.length + 1), best = 0;
  for (let i = 1; i <= A.length; i++) {
    for (let j = 1; j <= B.length; j++) {
      cur[j] = A[i - 1] === B[j - 1] ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    const t = prev; prev = cur; cur = t;
  }
  return best;
}

const entities = (s) => new Set((String(s || '').match(ENT_RE) || []).map((x) => x.replace(/[「【《“"」】》”"]/g, '')));

/** 相似度明细:sim 之外给出 lcs(最长公共子串长度)、entHit(引号专名重合数)、minLen(较短文本长度)。
 *  判“远距离是否可信”必须看后面几个 —— 光看 sim 会被模板化短文本骗到:
 *  实测 mhy「直接开启」(4 字) vs v3「…直接开启【精致的宝箱】」在 29.7 单位外也拿到 sim 0.95,其实不是一个箱子。 */
export function textEvidence(a, b) {
  const A = normText(a), B = normText(b);
  const minLen = Math.min(A.length, B.length);
  if (!A || !B || A.length < 4 || B.length < 4) return { sim: 0, lcs: 0, entHit: 0, minLen };
  const dice = bigramDice(A, B);
  const lcs = longestCommonSubstr(A, B);
  const ea = entities(a), eb = entities(b);
  let entHit = 0;
  for (const x of ea) if (eb.has(x) && normText(x).length >= 2) entHit++;
  const base = Math.max(dice, (lcs / minLen) * 0.95);
  return { sim: Math.min(1, base + (entHit ? Math.min(0.4, 0.2 * entHit) : 0)), lcs, entHit, minLen };
}

/** 0~1 的相似度;两段文本任一为空时返回 0(无从判断) */
export function textSim(a, b) { return textEvidence(a, b).sim; }

// ---------------------------------------------------------------
// 分类空间:把 v3 的 127620 个点归一到可判定的分类
//   8 个 type(见闻/洞天/食材/敌人/矿石/特产/素材/活动)
//   + 宝箱类 / 解谜类 / 无type(标题推断,对应 10215 个没有 type 的点)
// ---------------------------------------------------------------
export function v3CatOf(p) {
  const t = String(p.title || '');
  // v3 的「见闻」是兜底 UI 桶,里面混了宝箱(实测 143 个标题含“宝箱”的点 type=见闻),
  // 所以宝箱/机关类先按标题判定,再看 type
  if (/宝箱/.test(t)) return '宝箱类';
  if (p.type_name) return p.type_name;
  if (/击败魔物|直接开启|特殊方式|束缚|击碎|挖掘/.test(t)) return '宝箱类';
  if (/仙灵|挑战|机关|石碑|方碑|种子|谜/.test(t)) return '解谜类';
  return '无type';
}

/**
 * 生成分类对照表 category_map
 *   证据一(独立于坐标):名称投票 —— v3 物品名包含/等于米哈游分类名时投它所属的 type
 *   证据二:近邻配对(距离 < nearTol)落在哪个分类
 *   兜底:该米哈游一级大类的多数分类(生成 mhy_label_id IS NULL 的默认行)
 */
export function buildCategoryMap(db, { map_id = '2', nearTol = 1, tops = null } = {}) {
  const labels = db.prepare(`SELECT label_id, label_name, COUNT(*) n FROM mhy_point
      WHERE map_id=? AND label_name IS NOT NULL GROUP BY label_id, label_name`).all(String(map_id));
  const v3items = db.prepare(`SELECT item_name, title, type_name, COUNT(*) n FROM v3_point
      WHERE map_id=? GROUP BY item_name, title, type_name`).all(String(map_id));
  const near = db.prepare(`SELECT m.label_id AS lid, v.type_name AS t, v.title AS vt, pm.distance AS d
      FROM point_map pm JOIN mhy_point m ON m.id=pm.mhy_point_id JOIN v3_point v ON v.id=pm.v3_point_id
      WHERE pm.distance < ?`).all(nearTol);

  const norm = (s) => String(s || '').toLowerCase().replace(/[\s「」【】()（）:：,，.。·\-_/（）]/g, '');
  // 名称投票:item_name/title 里包含米哈游分类名
  const nameVote = new Map(); // lid -> Map(cat -> n)
  const labelById = new Map(labels.map((l) => [l.label_id, l]));
  for (const it of v3items) {
    const cat = v3CatOf({ type_name: it.type_name, title: it.title || it.item_name });
    const hay = [norm(it.item_name), norm(it.title)].filter(Boolean);
    if (!hay.length) continue;
    for (const l of labels) {
      const ln = norm(l.label_name);
      if (ln.length < 2) continue;
      if (!hay.some((h) => h === ln || h.includes(ln))) continue;
      if (!nameVote.has(l.label_id)) nameVote.set(l.label_id, new Map());
      const m = nameVote.get(l.label_id);
      m.set(cat, (m.get(cat) || 0) + (it.n || 1));
    }
  }
  const nearVote = new Map();
  for (const p of near) {
    const cat = v3CatOf({ type_name: p.t, title: p.vt });
    if (!nearVote.has(p.lid)) nearVote.set(p.lid, new Map());
    const m = nearVote.get(p.lid);
    m.set(cat, (m.get(cat) || 0) + 1);
  }

  const rows = [];
  const labelTop = new Map();
  for (const l of labels) {
    const top = tops ? (tops.get(l.label_id) || null) : null;
    if (top) labelTop.set(l.label_id, top);
    const nv = nameVote.get(l.label_id) || new Map();
    const rv = nearVote.get(l.label_id) || new Map();
    const nTot = [...nv.values()].reduce((a, b) => a + b, 0);
    const rTot = [...rv.values()].reduce((a, b) => a + b, 0);
    const nTop = [...nv.entries()].sort((a, b) => b[1] - a[1])[0] || [null, 0];
    const rTop = [...rv.entries()].sort((a, b) => b[1] - a[1])[0] || [null, 0];
    const cats = new Set();
    if (nTorr(nTop)) cats.add(nTop[0]);
    // 近邻证据:占比 ≥25% 的都算允许(避免漏掉真实的跨类语义)
    for (const [c, n] of rv) if (rTot && n / rTot >= 0.25) cats.add(c);
    if (!cats.size && rTop[0]) cats.add(rTop[0]);
    if (!cats.size) cats.add('*'); // 无任何证据 → 不门控
    for (const c of cats) {
      const src = nTop[0] === c ? 'name' : (rv.has(c) ? 'near' : 'name');
      rows.push({
        map_id, mhy_label_id: l.label_id, mhy_label_name: l.label_name, mhy_top: top,
        v3_cat: c, scope: scopeOf(l.label_name, top), relation: 'allow', source: src,
        evidence_name: nv.get(c) || 0, evidence_near: rv.get(c) || 0,
        near_share: rTot ? Number(((rv.get(c) || 0) / rTot).toFixed(3)) : null,
        note: nTop[0] === c && rTop[0] === c ? 'name+near 一致' : (rTop[0] === c ? '近邻多数' : '名称投票'),
      });
    }
  }

  // 一级大类默认行:mhy_label_id IS NULL,取该大类下所有叶子允许分类的并集
  const topAgg = new Map();
  for (const r of rows) {
    if (!r.mhy_top) continue;
    if (!topAgg.has(r.mhy_top)) topAgg.set(r.mhy_top, new Map());
    const m = topAgg.get(r.mhy_top);
    m.set(r.v3_cat, (m.get(r.v3_cat) || 0) + (r.evidence_near + r.evidence_name));
  }

  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM category_map WHERE map_id=?').run(String(map_id));
    const st = db.prepare(`INSERT OR REPLACE INTO category_map
      (map_id,mhy_label_id,mhy_label_name,mhy_top,v3_cat,scope,relation,source,evidence_name,evidence_near,near_share,note,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`);
    let n = 0;
    for (const r of rows) {
      st.run(r.map_id, r.mhy_label_id, r.mhy_label_name, r.mhy_top, r.v3_cat, r.scope, r.relation, r.source,
        r.evidence_name, r.evidence_near, r.near_share, r.note);
      n++;
    }
    for (const [top, m] of topAgg) {
      for (const [cat, ev] of m) {
        st.run(String(map_id), null, null, top, cat, 'out', 'allow', 'top', 0, ev, null, '一级大类默认');
        n++;
      }
    }
    db.exec('COMMIT');
    return {
      written: n,
      labels: labels.length,
      labelsWithEvidence: new Set(rows.filter((r) => r.mhy_label_id != null).map((r) => r.mhy_label_id)).size,
      tops: topAgg.size,
    };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
const nTorr = (pair) => !!pair && pair[0] && pair[1] > 0;

/** 读出门控集合:label_id → Set(允许的 v3 分类),一级大类 → Set,以及 label_id → 一级大类 */
export function loadCategoryGate(db, map_id = '2') {
  const rows = db.prepare("SELECT mhy_label_id, mhy_label_name, mhy_top, v3_cat FROM category_map WHERE map_id=? AND relation='allow'").all(String(map_id));
  const byLabel = new Map(); const byTop = new Map(); const labelTop = new Map();
  for (const r of rows) {
    if (r.mhy_label_id != null) {
      if (r.mhy_top) labelTop.set(r.mhy_label_id, r.mhy_top);
      if (!byLabel.has(r.mhy_label_id)) byLabel.set(r.mhy_label_id, new Set());
      byLabel.get(r.mhy_label_id).add(r.v3_cat);
    } else if (r.mhy_top) {
      if (!byTop.has(r.mhy_top)) byTop.set(r.mhy_top, new Set());
      byTop.get(r.mhy_top).add(r.v3_cat);
    }
  }
  return { byLabel, byTop, labelTop };
}

/** 某个米哈游点位允许的 v3 分类;null = 无门控信息(不限制分类) */
export function allowedCatsFor(gate, label_id) {
  const direct = gate.byLabel.get(label_id);
  if (direct && direct.size && !direct.has('*')) return direct;
  // 叶子分类没有有效证据('*')时,退到一级大类的默认规则
  const top = gate.labelTop.get(label_id);
  const byTop = top ? gate.byTop.get(top) : null;
  if (byTop && byTop.size && !byTop.has('*')) return byTop;
  return null;
}

// ---------------------------------------------------------------
// 用「描述相似度 + 距离」再找一轮匹配(专治坐标对不上、名字也不一样的点)
//   规则:
//     · 候选 = 距离 ≤ tol 的 v3 点(默认放宽到 30,比坐标匹配的 10 更大)
//     · 分数 = 0.45×距离分 + 0.35×描述相似度 + 0.20×标题命中
//     · 至少要有「描述相似度 ≥ minSim」或「标题命中」才收,避免纯靠距离乱配
//     · 贪心一对一:按分数从高到低分配,一个 v3 点只被认领一次
//     · 只补“现在还没配上对”的米哈游点(保护已有的坐标匹配结果)
// ---------------------------------------------------------------
export function linkByDescription(db, { map_id = '2', tol = 30, minSim = 0.35, simMaxDist = 12, nameMaxDist = 6, minLen = 12, scopes = ['chest', 'challenge', 'oculus'], onlyUnmatched = true, apply = false, limit = 0 } = {}) {
  const ph = scopes.map(() => '?').join(',');
  const scopeCond = scopes.length
    ? `AND EXISTS (SELECT 1 FROM category_map c WHERE c.mhy_label_id = m.label_id AND c.scope IN (${ph}))`
    : '';
  const mhy = db.prepare(`SELECT m.id, m.title, m.label_name, m.desc_text, m.lat_m, m.lng_m
      FROM mhy_point m
     WHERE m.map_id = ? AND m.desc_text IS NOT NULL AND TRIM(m.desc_text) <> ''
       ${scopeCond}
       ${onlyUnmatched ? 'AND NOT EXISTS (SELECT 1 FROM point_map pm WHERE pm.mhy_point_id = m.id)' : ''}
     ${limit ? 'LIMIT ' + Number(limit) : ''}`).all(String(map_id), ...scopes);
  const v3 = db.prepare(`SELECT id, title, item_name, content, lat_m, lng_m FROM v3_point WHERE map_id = ?`).all(String(map_id));
  const claimed = new Set(
    db.prepare('SELECT v3_point_id FROM point_map WHERE map_id = ?').all(String(map_id)).map((r) => r.v3_point_id)
  );

  // 网格索引
  const cell = Math.max(1, tol);
  const key = (x, y) => Math.floor(x / cell) + ':' + Math.floor(y / cell);
  const grid = new Map();
  for (const v of v3) {
    const k = key(v.lng_m, v.lat_m);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(v);
  }
  const normT = (s) => String(s || '').toLowerCase().replace(/[\s「」【】()（）:：,，.。·\-_/]/g, '');
  const pairName = (a, b) => {
    const x = normT(a), y = normT(b);
    if (!x || !y) return false;
    return x === y || (x.length >= 2 && y.includes(x)) || (y.length >= 2 && x.includes(y));
  };

  const cands = [];
  for (const m of mhy) {
    const cx = Math.floor(m.lng_m / cell), cy = Math.floor(m.lat_m / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = grid.get(cx + dx + ':' + (cy + dy));
        if (!arr) continue;
        for (const v of arr) {
          if (claimed.has(v.id)) continue;
          const d = Math.hypot(v.lng_m - m.lng_m, v.lat_m - m.lat_m);
          if (d > tol) continue;
          const ev = textEvidence(m.desc_text, v.content);
          const sim = ev.sim;
          const nameHit = pairName(m.title || m.label_name, v.title) || pairName(m.title || m.label_name, v.item_name);
          /* 接受条件(实测校准):
               · 描述相似度 ≥ minSim,且文本不能太短(minLen ≥ 12)——
                 「直接开启」这种 4 字模板在 29.7 单位外也能拿到 sim 0.95,必须挡掉
               · 距离 ≤ simMaxDist(默认 12);距离更大时必须**有硬证据**:
                 引号专名重合 或 公共子串 ≥6 字(如「机关·水下勘测型·芒」)
               · 或者标题命中且距离 ≤ nameMaxDist(默认 6)
             高相似度(≥0.55)+ 硬证据时放宽到 tol,可救回坐标匹配够不着的真配对(实测 d=12.8 / 27.9 都对)。 */
          const anchored = ev.entHit > 0 || ev.lcs >= 6;
          const okBySim = sim >= minSim && ev.minLen >= minLen &&
            (d <= simMaxDist || (anchored && d <= tol));
          const okByName = nameHit && d <= nameMaxDist;
          if (!okBySim && !okByName) continue;
          const score = 0.45 * (1 - d / tol) + 0.35 * sim + (nameHit ? 0.2 : 0);
          cands.push({ m, v, d, sim, nameHit, score, anchored, minLen: ev.minLen });
        }
      }
    }
  }
  // 贪心:分数高的先占
  cands.sort((a, b) => b.score - a.score);
  const usedM = new Set(), usedV = new Set();
  const links = [];
  for (const c of cands) {
    if (usedM.has(c.m.id) || usedV.has(c.v.id) || claimed.has(c.v.id)) continue;
    usedM.add(c.m.id); usedV.add(c.v.id);
    links.push({
      map_id, mhy_point_id: c.m.id, v3_point_id: c.v.id,
      lat_m: (c.m.lat_m + c.v.lat_m) / 2, lng_m: (c.m.lng_m + c.v.lng_m) / 2,
      distance: Number(c.d.toFixed(3)), confidence: Number(c.score.toFixed(3)),
      match_type: c.nameHit ? 'title' : 'coord', verified: 0,
      note: `desc-sim=${c.sim.toFixed(3)} dist=${c.d.toFixed(2)}${c.nameHit ? ' name=1' : ''}${c.anchored ? ' anchor=1' : ''}`,
    });
  }
  const written = apply && links.length ? upsertLinks(db, links) : 0;
  const simOf = (l) => Number(l.note.split('desc-sim=')[1].split(' ')[0]);
  return {
    candidates: links.length, written, scannedMhy: mhy.length, scannedV3: v3.length,
    bySim: links.filter((l) => simOf(l) >= 0.55).length,
    bySim35: links.filter((l) => simOf(l) >= 0.35 && simOf(l) < 0.55).length,
    byNameOnly: links.filter((l) => simOf(l) < 0.35).length,
    samples: links.slice(0, 15).map((l) => ({
      mhy: l.mhy_point_id, v3: l.v3_point_id, d: l.distance, conf: l.confidence, note: l.note,
    })),
  };
}

// ---------------------------------------------------------------
// 自动配对:统一坐标下的“最近邻”(距离优先,标题只做近似并列时的裁决)
//
//  选择规则(重要,别再用“标题加权”):
//   1. 候选 = 统一坐标距离 ≤ tol 的所有 v3 点;
//   2. 取距离最小的那个;**距离优先**;
//   3. 只有当次近与最近的距离差 < tieBreak 时,才用“同名”来裁决 ——
//      早期版本把标题当成 2 倍权重乘子,会让 9.9 单位的同名点顶掉 0.01 单位的
//      真正同位点(实测 8.4% 的行因此选错),已废弃。
//  confidence = 1 - 距离/tol,只反映几何一致度;
//  match_type = 'title'(同名) / 'coord'(仅坐标接近)。
//
//  允许“多对一”:v3 一个 marker 常代表 N 个点(count 字段),
//  而米哈游把每个点单列,所以不做强制一对一。
// ---------------------------------------------------------------
const normTitle = (s) => String(s || '').toLowerCase().replace(/[\s「」【】()（）:：,，.。·\-_/]/g, '');
/** 名字是否算“同一个东西”:完全相同,或一方包含另一方(≥2 字)
 *  例:v3「散失的火神瞳」⊃「火神瞳」;v3「燃爆树 - 燃爆木」⊃「燃爆木」 */
const titleMatch = (a, b) => {
  const x = normTitle(a), y = normTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return (x.length >= 2 && y.includes(x)) || (y.length >= 2 && x.includes(y));
};

/** 自动配对。
 *  mhyRows / v3Rows:可选,直接喂进来代替按 map_id 查库。
 *  用途:霜月(map 40)这种**独立坐标平面** —— v3_point 里那些点 map_id 仍是 '2'
 *  (v3 站是一个全局画布),要先把 a_v3/b_v3 用另一个相似变换换算到 map 40 平面上再配对,
 *  见 link_region.mjs。传进来就不会再按 map_id 过滤。 */
export function autoLink(db, { map_id = '2', tol = 10, requireTitle = false, overwrite = false, tieBreak = 0.5,
  gate = false, gateStrict = false, gateKeepTol = 0.2, scopes = null, namePreferTol = 2,
  oneToOne = true, strongDist = 6, mhyRows = null, v3Rows = null, dryRun = false } = {}) {
  const mhy = mhyRows || db.prepare('SELECT id,title,label_name,label_id,lat_m,lng_m FROM mhy_point WHERE map_id=?').all(String(map_id));
  const v3 = v3Rows || db.prepare('SELECT id,title,item_name,type_name,lat_m,lng_m FROM v3_point WHERE map_id=?').all(String(map_id));
  const catGate = gate ? loadCategoryGate(db, map_id) : null;
  const allowedCache = new Map();
  // 关注范围:默认只做 宝箱/挑战/神瞳;传 scopes:null 或 [] 则不限
  const scopeSet = scopes && scopes.length ? new Set(scopes) : null;
  const scopeRows = scopeSet
    ? db.prepare('SELECT DISTINCT mhy_label_id, scope FROM category_map WHERE map_id=? AND mhy_label_id IS NOT NULL').all(String(map_id))
    : [];
  const scopeOfLabel = new Map(scopeRows.map((r) => [r.mhy_label_id, r.scope]));
  const skippedOutOfScope = new Set();

  // 网格索引:cell = tol
  const cell = Math.max(1, tol);
  const grid = new Map();
  const key = (cx, cy) => cx + ':' + cy;
  for (const v of v3) {
    const k = key(Math.floor(v.lng_m / cell), Math.floor(v.lat_m / cell));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(v);
  }

  const links = [];
  const stats = { candidates: 0, titleChosen: 0, gateRejected: 0, ungated: 0, tightBypass: 0, withinTol: 0, farNoName: 0, droppedByOneToOne: 0 };
  const pool = [];   // 全局候选池,最后统一贪心分配
  for (const m of mhy) {
    if (scopeSet) {
      const s = scopeOfLabel.get(m.label_id) ?? scopeOf(m.label_name, null);
      if (!scopeSet.has(s)) { skippedOutOfScope.add(s); continue; }
    }
    const cx = Math.floor(m.lng_m / cell), cy = Math.floor(m.lat_m / cell);
    const mt = normTitle(m.title || m.label_name);
    let allowed = null;
    if (catGate) {
      if (!allowedCache.has(m.label_id)) allowedCache.set(m.label_id, allowedCatsFor(catGate, m.label_id));
      allowed = allowedCache.get(m.label_id);
      if (!allowed) stats.ungated++;
      else if (gateStrict && allowed.size === 0) { continue; }
    }
    const cands = [];
    let rawNearest = null;   // 不分类地看一眼最近点:若近到“几乎重合”则以坐标为准
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const arr = grid.get(key(cx + dx, cy + dy));
        if (!arr) continue;
        for (const v of arr) {
          const d = Math.hypot(v.lng_m - m.lng_m, v.lat_m - m.lat_m);
          if (d > tol) continue;
          if (!rawNearest || d < rawNearest.d) rawNearest = { v, d };
          if (allowed && !allowed.has(v3CatOf(v))) continue;   // 分类门控
          cands.push({ v, d, same: !!mt && (titleMatch(v.title, mt) || titleMatch(v.item_name, mt)) });
        }
      }
    }
    // 分类门控把所有候选都杀光、但存在几乎重合的点时,才以坐标为准(数据缺口的兜底);
    //   注意:门控内还有候选时绝不用它 —— 否则会把 0.14 单位的“青蛙”顶掉 0.18 单位的“宝箱”
    if (!cands.length && rawNearest && rawNearest.d <= gateKeepTol) {
      stats.tightBypass++;
      cands.push({ v: rawNearest.v, d: rawNearest.d, bypass: true, same: !!mt && (titleMatch(rawNearest.v.title, mt) || titleMatch(rawNearest.v.item_name, mt)) });
    }
    if (rawNearest) stats.withinTol++;
    if (!cands.length) { if (rawNearest) stats.gateRejected++; continue; }
    stats.candidates++;
    for (const c of cands) {
      if (requireTitle && !c.same) continue;
      /* 距离超过 strongDist 的必须同名,否则宁可不配 ——
         实测:mhy「珍贵的宝箱」被配到 8.2 单位外的 v3「异色重甲蟹」,就是只按距离收下的后果。 */
      if (c.d > strongDist && !c.same) { stats.farNoName++; continue; }
      pool.push({ m, v: c.v, d: c.d, same: c.same, bypass: c.bypass });
    }
  }

  /* 全局贪心:距离近的、同名的优先;默认一对一(一个 v3 点只被一个 mhy 点认领)——
     允许一对多会出“两个相距 7 单位的米哈游点抢同一个 v3 点”这种明显错配。 */
  pool.sort((A, B) => (A.d - (A.same ? namePreferTol : 0)) - (B.d - (B.same ? namePreferTol : 0)) || A.d - B.d);
  const usedM = new Set(), usedV = new Set();
  for (const c of pool) {
    if (usedM.has(c.m.id)) continue;
    if (oneToOne && usedV.has(c.v.id)) { stats.droppedByOneToOne++; continue; }
    usedM.add(c.m.id); usedV.add(c.v.id);
    if (c.same) stats.titleChosen++;
    links.push({
      map_id, mhy_point_id: c.m.id, v3_point_id: c.v.id,
      lat_m: (c.m.lat_m + c.v.lat_m) / 2, lng_m: (c.m.lng_m + c.v.lng_m) / 2,
      distance: Number(c.d.toFixed(4)),
      confidence: Number(Math.max(0, 1 - c.d / tol).toFixed(4)),
      match_type: c.same ? 'title' : 'coord',
      note: `nearest-first tol=${tol} same=${c.same ? 1 : 0}${gate ? ' gate=' + v3CatOf(c.v) : ''}${c.bypass ? ' tight-bypass' : ''}`,
    });
  }
  // 覆盖重跑时保留“描述+距离”补出来的配对(那些有文本证据,不该被坐标重跑清掉)
  if (overwrite) db.prepare(`DELETE FROM point_map WHERE map_id=? AND match_type<>'manual'
      AND COALESCE(note,'') NOT LIKE 'desc-sim=%'`).run(String(map_id));
  const n = dryRun ? 0 : upsertLinks(db, links);
  return {
    candidates: links.length, written: n, titleMatched: stats.titleChosen, dryRun,
    withinTol: stats.withinTol,        // tol 内本来有候选的米哈游点数
    gateRejected: stats.gateRejected,  // 其中因分类门控被丢弃的
    farNoName: stats.farNoName,        // 距离超 strongDist 又不同名 → 丢弃
    droppedByOneToOne: stats.droppedByOneToOne,   // 因“一个 v3 只配一个”而丢弃
    mhyWithoutLink: mhy.length - links.length,
    ungated: stats.ungated, tightBypass: stats.tightBypass, gate, oneToOne, strongDist,
    scopes: scopes || null, outOfScope: scopeSet ? [...skippedOutOfScope] : null,
  };
}

// ---------------------------------------------------------------
// 查询
// ---------------------------------------------------------------
export function stats(db) {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const counts = {
    mhy_point: one('SELECT COUNT(*) c FROM mhy_point').c,
    v3_point: one('SELECT COUNT(*) c FROM v3_point').c,
    my_mark: one('SELECT COUNT(*) c FROM my_mark').c,
    point_map: one('SELECT COUNT(*) c FROM point_map').c,
  };
  const marks = {
    mhy: one("SELECT COUNT(*) c FROM my_mark WHERE source='mhy' AND marked=1").c,
    v3: one("SELECT COUNT(*) c FROM my_mark WHERE source='v3' AND marked=1").c,
    undone: one('SELECT COUNT(*) c FROM my_mark WHERE marked=0').c,
  };
  const mhyByLabel = db.prepare(`SELECT label_name AS name, COUNT(*) AS c FROM mhy_point
     WHERE map_id='2' AND label_name IS NOT NULL GROUP BY label_name ORDER BY c DESC LIMIT 12`).all();
  const v3ByType = db.prepare(`SELECT type_name AS name, COUNT(*) AS c FROM v3_point
     WHERE map_id='2' AND type_name IS NOT NULL GROUP BY type_name ORDER BY c DESC LIMIT 12`).all();
  return { counts, marks, mhyByLabel, v3ByType, links: { verified: one('SELECT COUNT(*) c FROM point_map WHERE verified=1').c } };
}

/** 只允许单条 SELECT / WITH,防止误写库 */
export function readOnlyQuery(db, sql, params = []) {
  const s = String(sql).trim().replace(/;+\s*$/, '');
  if (!/^(select|with)\b/i.test(s)) throw new Error('只允许 SELECT / WITH 查询');
  if (/;/.test(s)) throw new Error('不允许多语句');
  if (/\b(insert|update|delete|drop|alter|attach|pragma|replace)\b/i.test(s)) throw new Error('查询中不允许写操作');
  return db.prepare(s).all(...params);
}
