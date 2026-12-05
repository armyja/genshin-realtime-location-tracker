-- ============================================================
--  原神双图工作台 · 本地 SQLite 结构
--  node:sqlite 兼容(不使用 WAL pragma 之外的扩展);首次启动自动执行。
--  统一坐标口径(所有表共用):
--    lat_m / lng_m  = 米哈游官方地图 CRS 坐标(与游戏 X/Z 等价)
--    a_v3  / b_v3   = 空荧酒馆 v3 原生坐标
--    换算: lat_m = 0.7496743260476404 * b_v3 + 2938.704591228009
--          lng_m = 0.7496743260476404 * a_v3 - 1145.8587890335093
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- 表 1: mhy_point —— 米哈游官方地图点位
--   来源: /common/map_user/ys_obc/v3/map/point/list (公开)
--         /common/map_user/ys_obc/v1/map/spot/get_map_spots_by_kinds (需登录, 带 name)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mhy_point (
  id            INTEGER PRIMARY KEY,            -- 官方点位 id
  map_id        TEXT    NOT NULL DEFAULT '2',   -- 2 = 提瓦特大地图
  label_id      INTEGER,                        -- 分类 id(3=传送锚点 …)
  label_name    TEXT,                           -- 分类名
  area_id       INTEGER,                        -- 地区 id
  area_name     TEXT,
  group_id      INTEGER,                        -- 点位分组 id(地下分层组)
  floor_id      INTEGER,                        -- 分层 id
  floor_name    TEXT,                           -- 分层名, 如「曾为无忧的庭院」
  title         TEXT,                           -- 展示名(通常 = label_name 或 layer/floor 名)
  nick_name     TEXT,                           -- 玩家标注昵称(spot 接口返回)
  kind_id       INTEGER,                        -- spot 接口的分类 id(如 17490)
  x_pos         REAL    NOT NULL,               -- 原生 X(东西)
  y_pos         REAL    NOT NULL,               -- 原生 Y(南北)
  lat_m         REAL    NOT NULL,               -- 统一口径(= y_pos)
  lng_m         REAL    NOT NULL,               -- 统一口径(= x_pos)
  a_v3          REAL,                           -- 换算到 v3 口径
  b_v3          REAL,
  z_level       INTEGER DEFAULT 0,
  icon_sign     INTEGER,
  display_state INTEGER,
  special_serial INTEGER,
  author_name   TEXT,
  ctime         TEXT,
  desc_text     TEXT,                           -- 点位描述(单点详情接口 get_map_spot_detail 的 info.content)
  desc_at       TEXT,                           -- 描述抓取时间
  raw_json      TEXT,                           -- 原始记录, 便于回溯
  fetched_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mhy_point_label  ON mhy_point(map_id, label_id);
CREATE INDEX IF NOT EXISTS idx_mhy_point_area   ON mhy_point(map_id, area_id);
CREATE INDEX IF NOT EXISTS idx_mhy_point_xy     ON mhy_point(x_pos, y_pos);
CREATE INDEX IF NOT EXISTS idx_mhy_point_title  ON mhy_point(title);

-- ------------------------------------------------------------
-- 表 2: v3_point —— 空荧酒馆 v3 点位
--   来源: cloud.yuanshen.site /api/marker/get/list_byinfo (客户端凭证, 免登录)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS v3_point (
  id            INTEGER PRIMARY KEY,            -- marker id
  map_id        TEXT    NOT NULL DEFAULT '2',
  area_id       INTEGER,                        -- area id(area/get/list)
  area_name     TEXT,
  item_id       INTEGER,                        -- 主物品 id(首项)
  item_name     TEXT,
  type_id       INTEGER,                        -- item_type id(宝箱/神瞳 …)
  type_name     TEXT,
  title         TEXT,                           -- markerTitle
  marker_stamp  TEXT,                           -- 如 26_819
  content       TEXT,                           -- 备注正文
  linkage_id    TEXT,
  a_v3          REAL    NOT NULL,               -- 原生 a(position 第一个数)
  b_v3          REAL    NOT NULL,               -- 原生 b(position 第二个数)
  lat_m         REAL    NOT NULL,               -- 统一口径
  lng_m         REAL    NOT NULL,
  refresh_time  INTEGER DEFAULT 0,
  hidden_flag   INTEGER DEFAULT 0,
  extra_json    TEXT,
  raw_json      TEXT,
  fetched_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_v3_point_area  ON v3_point(map_id, area_id);
CREATE INDEX IF NOT EXISTS idx_v3_point_type  ON v3_point(type_id);
CREATE INDEX IF NOT EXISTS idx_v3_point_ab    ON v3_point(a_v3, b_v3);
CREATE INDEX IF NOT EXISTS idx_v3_point_lat   ON v3_point(lat_m, lng_m);  -- 视野内取点位(统一口径)
CREATE INDEX IF NOT EXISTS idx_v3_point_title ON v3_point(title);

-- ------------------------------------------------------------
-- 表 3: my_mark —— 我自己的标注 / 已确认清单
--   mhy: /v1/map/point/mark_map_point_list (需登录 Cookie)
--   v3 : localStorage.marked_layers / marked_timelayers + gitee 云存档
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS my_mark (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT    NOT NULL CHECK (source IN ('mhy','v3')),
  map_id      TEXT    NOT NULL DEFAULT '2',
  point_id    INTEGER,                          -- 源站 point id(可空 = 纯坐标备注)
  title       TEXT,
  label_id    INTEGER,
  label_name  TEXT,
  lat_m       REAL,
  lng_m       REAL,
  x_pos       REAL,                             -- mhy 口径快照
  y_pos       REAL,
  a_v3        REAL,                             -- v3 口径快照
  b_v3        REAL,
  marked      INTEGER NOT NULL DEFAULT 1,       -- 1=已标注/已确认, 0=已取消(保留历史)
  state       TEXT,                             -- 处理状态:doing=进行中 / done=已完成 / NULL(旧数据按 done 读)
  mark_time   TEXT,
  desc_text   TEXT,                             -- 当时该点位的描述快照(v3 取自 content,米哈游取自 desc_text)
  note        TEXT,
  raw_json    TEXT,
  synced_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, map_id, point_id)
);
CREATE INDEX IF NOT EXISTS idx_my_mark_src   ON my_mark(source, marked);
CREATE INDEX IF NOT EXISTS idx_my_mark_point ON my_mark(point_id);
CREATE INDEX IF NOT EXISTS idx_my_mark_xy    ON my_mark(lat_m, lng_m);

-- ------------------------------------------------------------
-- 表 4: point_map —— 两站点位映射(同一实体的对齐关系)
--   用于:双图对照、合并去重、按 mhy 点找 v3 点(反之亦然)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS point_map (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  map_id        TEXT    NOT NULL DEFAULT '2',
  mhy_point_id  INTEGER REFERENCES mhy_point(id) ON DELETE CASCADE,
  v3_point_id   INTEGER REFERENCES v3_point(id)  ON DELETE CASCADE,
  lat_m         REAL,                           -- 对齐后的统一坐标
  lng_m         REAL,
  distance      REAL,                           -- 两点距离(统一口径单位)
  confidence    REAL,                           -- 匹配置信度 0~1
  match_type    TEXT    NOT NULL DEFAULT 'coord' CHECK (match_type IN ('coord','title','manual','import')),
  verified      INTEGER NOT NULL DEFAULT 0,     -- 1=人工确认过
  note          TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (mhy_point_id, v3_point_id)
);
CREATE INDEX IF NOT EXISTS idx_point_map_mhy ON point_map(mhy_point_id);
CREATE INDEX IF NOT EXISTS idx_point_map_v3  ON point_map(v3_point_id);
CREATE INDEX IF NOT EXISTS idx_point_map_xy  ON point_map(lat_m, lng_m);

-- ------------------------------------------------------------
-- 表 5(字典表):category_map —— 两站分类对照
--   米哈游分类很细(792 个叶子标签),v3 很粗(8 个 type),
--   且 v3 有 1 万多个「无 type」的点(宝箱/机关提示类),
--   所以先归一到一个可判定的分类空间,再据此做配对门控。
--   v3 分类空间 = 8 个 type + 「宝箱类」+「解谜类」+「无type」
--   source: name(名称投票) / near(近邻证据) / top(一级大类默认) / manual
--   mhy_label_id IS NULL 的行 = 该一级大类的默认规则
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS category_map (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  map_id        TEXT    NOT NULL DEFAULT '2',
  mhy_label_id  INTEGER,                      -- NULL = 一级大类默认
  mhy_label_name TEXT,
  mhy_top       TEXT,                         -- 米哈游一级大类
  v3_cat        TEXT    NOT NULL,             -- 8 个 type / 宝箱类 / 解谜类 / 无type
  scope         TEXT    NOT NULL DEFAULT 'out', -- 关注范围:chest / challenge / oculus / out
  relation      TEXT    NOT NULL DEFAULT 'allow' CHECK (relation IN ('allow','deny')),
  source        TEXT    NOT NULL DEFAULT 'near',
  evidence_name INTEGER NOT NULL DEFAULT 0,   -- 名称投票票数(与坐标无关的独立证据)
  evidence_near INTEGER NOT NULL DEFAULT 0,   -- 距离 < 1 的配对证据数
  near_share    REAL,                         -- 近邻证据中该分类占比
  note          TEXT,
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (mhy_label_id, v3_cat)
);
CREATE INDEX IF NOT EXISTS idx_category_map_label ON category_map(mhy_label_id);
CREATE INDEX IF NOT EXISTS idx_category_map_top   ON category_map(mhy_top, v3_cat);

-- v3 点位的归一分类(8 个 type 之外再补标题推断)
CREATE VIEW IF NOT EXISTS v3_point_cat AS
  SELECT p.*,
    CASE
      WHEN p.type_name IS NOT NULL THEN p.type_name
      WHEN p.title LIKE '%宝箱%' OR p.title LIKE '%击败魔物%' OR p.title LIKE '%直接开启%'
        OR p.title LIKE '%特殊方式%' OR p.title LIKE '%束缚%' OR p.title LIKE '%击碎%'
        OR p.title LIKE '%挖掘%' THEN '宝箱类'
      WHEN p.title LIKE '%仙灵%' OR p.title LIKE '%挑战%' OR p.title LIKE '%机关%'
        OR p.title LIKE '%石碑%' OR p.title LIKE '%方碑%' OR p.title LIKE '%种子%'
        OR p.title LIKE '%谜%' THEN '解谜类'
      ELSE '无type'
    END AS v3_cat
  FROM v3_point p;

-- ------------------------------------------------------------
-- 表 6: mhy_spot —— 米哈游「标点」(spot)
--   与 mhy_point(官方点位)是两套东西:
--     · mhy_point  来自 /v3/map/point/list,是官方铺在地图上的点位(无描述文本)
--     · mhy_spot   来自 /v1/map/spot/get_map_spots_by_kinds,才带 name / nick_name / content
--       其中 is_from_game=1 是游戏内同步的标点(只有 name),=0 是玩家自建(有 content 备注)
--   都需要登录,按 kind 批量拉,不是单点查。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mhy_spot (
  id            INTEGER PRIMARY KEY,            -- spot id(单点详情接口要的就是它)
  map_id        TEXT    NOT NULL DEFAULT '2',
  kind_id       INTEGER,
  kind_name     TEXT,
  name          TEXT,
  nick_name     TEXT,
  content       TEXT,                           -- 玩家自建标点的备注(真正的“长文本描述”)
  x_pos         REAL,
  y_pos         REAL,
  lat_m         REAL,
  lng_m         REAL,
  avatar_url    TEXT,
  status        INTEGER,
  is_from_game  INTEGER,
  icon_id       INTEGER,
  spot_icon     TEXT,
  point_group_id INTEGER,
  point_group_floor_id INTEGER,
  raw_json      TEXT,
  fetched_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mhy_spot_kind ON mhy_spot(map_id, kind_id);
CREATE INDEX IF NOT EXISTS idx_mhy_spot_xy   ON mhy_spot(x_pos, y_pos);
CREATE INDEX IF NOT EXISTS idx_mhy_spot_name ON mhy_spot(name);

-- ------------------------------------------------------------
-- 可选视图(便于分析;不占表位)
-- ------------------------------------------------------------
CREATE VIEW IF NOT EXISTS v_all_point AS
  SELECT 'mhy' AS source, id, map_id, label_name AS category, title,
         lat_m, lng_m, x_pos AS native_x, y_pos AS native_y, NULL AS extra
    FROM mhy_point
  UNION ALL
  SELECT 'v3' AS source, id, map_id, type_name AS category, title,
         lat_m, lng_m, a_v3 AS native_x, b_v3 AS native_y, item_name AS extra
    FROM v3_point;

CREATE VIEW IF NOT EXISTS v_paired AS
  SELECT pm.id AS link_id, pm.map_id, pm.match_type, pm.verified,
         m.id AS mhy_id, m.label_name AS mhy_category, m.title AS mhy_title,
         v.id AS v3_id,  v.type_name  AS v3_category,  v.title AS v3_title,
         pm.lat_m, pm.lng_m, pm.distance,
         COALESCE(mk.marked, 0) AS mhy_marked,
         COALESCE(vk.marked, 0) AS v3_marked
    FROM point_map pm
    LEFT JOIN mhy_point m ON m.id = pm.mhy_point_id
    LEFT JOIN v3_point  v ON v.id = pm.v3_point_id
    LEFT JOIN my_mark  mk ON mk.source = 'mhy' AND mk.point_id = pm.mhy_point_id AND mk.map_id = pm.map_id
    LEFT JOIN my_mark  vk ON vk.source = 'v3'  AND vk.point_id = pm.v3_point_id  AND vk.map_id = pm.map_id;

-- ------------------------------------------------------------
-- 表 6: region_map —— v3 地区名 → 米哈游 map_id
--   米哈游有 7 张独立瓦片的地图(map 2/7/9/34/36/37/40),其中**只有一部分**
--   用的是和 map 2 不同的坐标平面(实测:霜月偏 3065 m、渊下宫 774 m;
--   而空之神殿有自己的 map 37 却只偏 32 m,仍在 map 2 平面里)。
--   所以"该用哪张图"必须按地区显式给,不能看有没有独立瓦片。
--   数据来源:db.mjs 的 REGION_MAPS(openDb 时 seed 进来);
--   Python 侧(locate.py / tracker_server.py)直接读这张表,避免两边各写一份。
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS region_map (
  area_name TEXT PRIMARY KEY,          -- v3_point.area_name
  map_id    TEXT NOT NULL,             -- 米哈游 map_id
  name      TEXT,                      -- 米哈游那边的地图名
  s         REAL,                      -- v3(a,b) -> 该图原生(x,y) 的缩放
  rot       REAL,                      -- 旋转(弧度,实测接近 0)
  tx        REAL,                      -- 平移
  ty        REAL,
  note      TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- 表 7: cache_region —— "缓存簇 → 地区" + 该地区自己的两套换算
--   起因:cvAutoTrack 的关键点缓存不是一个统一坐标系,而是**按地图分块**的
--   (提瓦特主体一块、稻妻一块、旧日之海一块、霜月一块…),每块可以用不同的
--   缩放+旋转+平移。只用一套全局换算去套,这些独立地图地区会整体飞掉
--   (实测霜月差 4.8 km、旧日之海直接跑到另一块大陆上)。
--   所以定位后的正确顺序是:缓存坐标 → 判落在哪一簇 → 用该簇自己的换算。
--   数据来源:db.mjs 的 CACHE_REGIONS(openDb 时 seed);Python 侧只读这张表。
--   w_*  = 缓存坐标 -> v3 原生坐标 的复数相似变换
--   mw_* = v3 原生坐标 -> 该米哈游地图原生坐标
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cache_region (
  area_name TEXT PRIMARY KEY,
  map_id    TEXT NOT NULL,
  cx0 REAL, cx1 REAL, cy0 REAL, cy1 REAL,   -- 缓存坐标包围盒(粗筛)
  w_re REAL, w_im REAL, t_re REAL, t_im REAL,          -- 缓存 -> v3
  mw_re REAL, mw_im REAL, mt_re REAL, mt_im REAL,      -- v3 -> 该图原生
  scale REAL, rot_deg REAL, note TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
