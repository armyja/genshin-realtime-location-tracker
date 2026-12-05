"""定位工具:游戏截图(含小地图) -> 米哈游官方地图坐标 + v3 坐标

复刻 cvAutoTrack 的算法(不依赖它的窗口/进程识别,平板、云游戏截图都能用):
  FAST(16, nonmax) + TEBLID(5.0, 256bit),金字塔 scale{1,.666,.5,.333} × 增益{1,1.75,3}
  faiss 二值 HNSW 检索(缓存 cvAutoTrack_Cache.faiss/xml) -> Lowe 0.75
  鲁棒拟合 dst = s*src + d(只有尺度+平移,小地图锁定方向),小地图圆心映射到世界坐标
  缓存坐标系 -> 米哈游口径 -> v3(换算已用三个真值锚点标定)

命令行: python locate.py <截图> [x0 y0 x1 y1]
常驻服务: 见 tracker_server.py(加载一次,单帧 ~50ms)
"""
import json
import os
import sqlite3
import sys
import threading
import time

import cv2
import faiss
import numpy as np

import paths

WORK = os.path.dirname(os.path.abspath(__file__))
# Point API database location is resolved in paths.py; override it with YSMAP_DB.
DB = paths.DB
S_C, C_LAT, C_LNG = 0.7496743260476404, 2938.704591228009, -1145.8587890335093
# 缓存关键点的坐标系不是米哈游口径,而是它的等比缩放:  cache = CACHE_S * mhy + CACHE_T
# 四锚点最小二乘标定(3 张 PC 截图 + 1 个手机端圆心校正后的实测点),
# 并与点云形状相关峰(0.587)互相印证;带旋转模型解出 theta 仅 +0.008 度 -> 旋转不存在。
# 各锚点残差 8.0 / 8.6 / 5.3 / 6.8 米,RMS 7.3 米(旧 3 锚点参数 8.3 米)。
# 剩下的几米是"线性映射的区域起伏",要再压需要更多真值点去拟合弯曲模型。
#
# ⚠ 2026-09-15 试过改成"从上游 metadata.json 推导"(见 docs/PIPELINE.md):
#   上游 MAP:Teyvat 的 map_mapper.scale = 3.41333333,换算关系是
#       native = (CACHE_S * scale) * mhy + ...      (native 是上游自己的输出空间)
#   如果上游那个 native 恰好是米哈游口径的 2 倍,那 CACHE_S 就该 == 2/scale == 0.5859375
#   —— 和我拟合的 0.58666 只差 0.123%,一度以为是"精确可推导"。
#   **但实测换成 0.5859375 再重拟合 CACHE_T,四个锚点的 RMS 从 7.3 米涨到 9.4 米
#   (最大残差 8.7 -> 11.7 米),只用 3 个 PC 锚点也是 7.1 -> 10.0 米。**
#   换个判据(提瓦特 1200 个 v3 点投回缓存,量到最近关键点的中位距离)扫了
#   0.5855~0.5880 全程,中位都在 3.5~3.9 像素之间、没有极小值 —— 那个判据分辨不到
#   0.1% 这一档,只有锚点能分辨。既然锚点说拟合值更好,就保留拟合值。
#   "native = 2*mhy" 这个 2 本来就是从拟合值反推的,不是独立结论。
# 结论:metadata 的 scale 只当**交叉印证**用(两者差 0.12% 说明没跑偏),不当数据源。
CACHE_S, CACHE_T = 0.58666, (1025.39, -765.48)
# 匹配质量闸门:内点数的下限,以及**拟合残差中位数的上限**。
# med 双峰实测见 locate_image 里的注释 —— 3.0 能干净切掉垃圾帧。
MIN_INLIERS, MED_MAX = 12, 3.0
LOWE, SCALES, GAINS = 0.75, (1.0, 0.666, 0.5, 0.333), (1.0, 1.75, 3.0)

# ---------------------------------------------------------------
# 自建缓存(2026-09-16):完全用米哈游官方资源建的,坐标就是米哈游原生口径。
#   **2026-09-17 起是默认**;`YSWB_CACHE_MODE=cv` 可以退回旧缓存。
#   当初立的硬规则是"新缓存必须自带一套新参数才允许开 —— 只要它还在用
#   CACHE_S/CACHE_T 或 region_of_cache() 的 bbox 猜测,就保持关闭"。
#   现在这条已经满足,所以翻默认:
#     · 坐标      -> CACHE_S/CACHE_T 完全不参与(只剩下面 cv 分支里那两处)
#     · 判地区    -> map_id 由 mhy_where() 直接给出,tracker 走独立分支,不碰 region_of_cache
#     · 圆心校正  -> map_to_cache() 也按模式分开(见该函数;修前它把真值套旧标定,
#                    算出过 13109 px 的修正量)
#     · 层        -> mhy_floor.npy + mhy_floors.json,底图一层 + 每张 overlay 一层
#
# 两套缓存的区别:
#   旧(cv): 坐标是 cvAutoTrack 自己的平面  -> 要 CACHE_S/CACHE_T 标定,要按簇判地区
#   新(mhy):坐标就是米哈游的 (lng, lat)     -> 纯减法,map_id 直接给出
#
# ⚠ 匹配算法只有一个"平面"假设,而各张地图的 lng/lat 会**数值重叠**
#   (map2 的 lng 能到 -16581,map34 的在 -1039..1948,落在一起)。
#   所以每张地图在匹配平面上占一个**槽位**:cache_x = lng + 槽位号 * MHY_SLOT。
MHY_DIR = os.path.join(WORK, '_mhycache')
MODE = os.environ.get('YSWB_CACHE_MODE', 'mhy')
MHY_SLOT = 100000.0
_mhy_memo = {}
DEFAULT_BOX = (52, 12, 432, 392)   # 中心 (242,202) = 该 UI 布局下小地图圆心(圆周几何标定)

# ---------------------------------------------------------------
# 玩家箭头闸门:小地图正中那颗亮青色实心三角
#   游戏里只要小地图在显示,中心就一定有它;切到背包/地图/对话、黑屏、加载画面时就没有。
#   没有就别做匹配 —— 拿 UI 面板去匹配缓存必然出一堆假内点,坐标是垃圾。
# 阈值是拿 240 张真机截图标定的(见 arrow_gate.py):
#   162 张判定有箭头:面积 625~946px、38x39 左右、填充率 0.48~0.61、偏移中位 (+2,-4)
#     (偏得最多的 3 张正是手工裁的 PC 图/未校正的手机图,偏移 +40~+75,属于已知的框偏心)
#   78 张判定无箭头:人工抽查全部正确(纯黑、背包界面、"自动"战斗 UI、底部弹窗文字…)
ARROW_H_LO, ARROW_H_HI = 84, 102      # 色相(OpenCV H 0~179,纯青=90)
ARROW_S_MIN, ARROW_V_MIN = 140, 190   # 高饱和 + 高亮
ARROW_FILL_MIN = 0.35                 # 实心三角的填充率 ≈0.5~0.6;放宽到 0.35 是为了容忍
                                      # 箭头和旁边的传送点圆环粘成一个连通域(实测 936px/63x39/0.38)
ARROW_ERODE = 1                       # 先腐蚀 1 次:把上面那种粘连的细脖子切断
ARROW_AREA_FRAC_MIN, ARROW_AREA_FRAC_MAX = 0.0006, 0.060
ARROW_SIDE_FRAC_MIN, ARROW_SIDE_FRAC_MAX = 0.035, 0.320
ARROW_SEARCH_FRAC = 0.68              # 只在中心 68% 方块里找(容忍圆心校正的偏移)
# R/B 交换那条路要更严:交换会把金色 UI 变成青色,背包界面就会误判。实测那次的
# 假阳性是 15x27 / 填充率 0.48 / 偏心 93px,而真箭头一律在中心 ±5px 内。
ARROW_SWAP_NEAR_FRAC = 0.15           # 交换路:箭头中心必须落在中心 15% 方块内
ARROW_SWAP_FILL_MIN = 0.48
ARROW_GATE = True                     # 服务端可用 ?gate=0 临时关掉

# 两套互不相干的"一次性数据"(2026-09-23 拆开)。以前共用一个 _cache,坑得隐蔽:
#   _match  匹配用的(kp / faiss / detector)—— 必须**整份构建完**才可见
#   _memo   旁路的一次性数据(v3 点、region_map、extent)
# 合成一个字典时有俩问题:
#   ① load() 里 `if _cache: return _cache` —— 只要有代码先碰了 _load_v3() /
#      _map_extent(),_cache 就非空,load() 从此返回一个**没有 index** 的字典 -> KeyError
#   ② 服务是 ThreadingHTTPServer,load() 先写 kp 再写 index,中间进来的线程会读到半成品
_match = {}
_memo = {}
_memo_lk = threading.RLock()
_warned = set()


def _warn_once(key, msg):
    """同类错误只喊一声:DB/配置缺失时每个请求都会撞一次,刷屏比漏掉还糟。"""
    if key in _warned:
        return
    _warned.add(key)
    print(msg, flush=True)


def find_player_arrow(img, box=None, fill_min=None, erode=None, near_frac=None):
    """在 img(或 box 区域)中心找玩家箭头。
    返回 {'found':bool, 'cx','cy','dx','dy'(相对画面中心,正=偏右下),'area','w','h','fill'}
    注意:手机端 MediaProjection 的通道序可能是 R/B 反的,调用方要两边都试(见 tracker_server)。
    erode>0 时先腐蚀掩码:箭头旁边常挨着别的青色 UI(传送点圆环),会把两块连成一个
    又宽又瘪的连通域,填充率掉到 0.4 以下;先腐蚀几像素能把那根细连接切断。
    near_frac 不为空时,额外要求箭头中心落在中心 near_frac 比例的方块内(给交换路的严格档用)。"""
    if fill_min is None:
        fill_min = ARROW_FILL_MIN
    if erode is None:
        erode = ARROW_ERODE
    if box is not None:
        x0, y0, x1, y1 = box
        img = img[max(0, y0):y1, max(0, x0):x1]
    if img is None or img.size == 0:
        return {'found': False, 'why': '空图'}
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    h, w = img.shape[:2]
    sw, sh = int(w * ARROW_SEARCH_FRAC), int(h * ARROW_SEARCH_FRAC)
    ox, oy = (w - sw) // 2, (h - sh) // 2
    roi = img[oy:oy + sh, ox:ox + sw]
    hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
    m = cv2.inRange(hsv, (ARROW_H_LO, ARROW_S_MIN, ARROW_V_MIN), (ARROW_H_HI, 255, 255))
    if erode > 0:
        m = cv2.erode(m, np.ones((3, 3), np.uint8), iterations=erode)
    n, lab, st, cen = cv2.connectedComponentsWithStats(m, 8)
    amin = max(60, ARROW_AREA_FRAC_MIN * w * h)
    amax = ARROW_AREA_FRAC_MAX * w * h
    smax = ARROW_SIDE_FRAC_MAX * min(w, h)
    # 腐蚀过就从「短边」上放宽:腐蚀会让小图标整体缩水
    smin = ARROW_SIDE_FRAC_MIN * min(w, h) * (0.6 if erode else 1.0)
    lim = None if near_frac is None else near_frac * min(w, h) / 2.0 + 1
    best = None
    for i in range(1, n):
        area = int(st[i, 4])
        if area < amin or area > amax:
            continue
        bw, bh = int(st[i, 2]), int(st[i, 3])
        if bw < smin or bh < smin or bw > smax or bh > smax:
            continue
        fill = area / float(bw * bh)
        if fill < fill_min:
            continue
        # 贴到搜索区边界 → 基本是水面/天空,不是 UI 图标
        if st[i, 0] <= 0 or st[i, 1] <= 0 or st[i, 0] + bw >= sw or st[i, 1] + bh >= sh:
            continue
        cx, cy = cen[i][0] + ox, cen[i][1] + oy
        if lim is not None and (abs(cx - w / 2.0) > lim or abs(cy - h / 2.0) > lim):
            continue
        if best is None or area > best[0]:
            best = (area, bw, bh, fill, cx, cy)
    if best is None:
        return {'found': False, 'why': '中心区域没有青色实心块', 'cyan_px': int((m > 0).sum())}
    area, bw, bh, fill, cx, cy = best
    return {'found': True, 'area': area, 'w': bw, 'h': bh, 'fill': round(fill, 3),
            'cx': int(round(cx)), 'cy': int(round(cy)),
            'dx': int(round(cx - w / 2.0)), 'dy': int(round(cy - h / 2.0))}


def load():
    """一次性加载(常驻服务只做一次)。整份构建完**再一次赋值**,见 _match 的注释。"""
    if 'kp' in _match:
        return _match
    with _memo_lk:
        if 'kp' in _match:
            return _match
        d = {}
        t0 = time.time()
        if MODE == 'mhy':
            m = mhy_load()
            d['kp'] = m['kp']
            d['index'] = faiss.read_index_binary(os.path.join(MHY_DIR, 'mhy.faiss'))
            d['mode'] = 'mhy'
            d['floor'] = m.get('floor')            # 层号(阶段 2),可能没有
            d['floorinfo'] = m.get('floorinfo') or {}
        else:
            d['kp'] = np.load(os.path.join(WORK, 'cache_kp.npy'))
            d['index'] = faiss.read_index_binary(os.path.join(WORK, 'cvAutoTrack_Cache.faiss'))
            d['mode'] = 'cv'
        # faiss 的 ntotal 必须和 kp 行数对得上。mhycache.build() 是分几个文件写盘的,
        # 中断在 np.save 之后、write_index_binary 之前就会错位 —— 那时 c['kp'][cidx]
        # 要么越界要么张冠李戴,而且要跑到运行时才炸。floor 那个长度检查同理。
        if int(d['index'].ntotal) != len(d['kp']):
            raise RuntimeError(
                '缓存不一致: faiss ntotal=%d,但关键点有 %d 行 —— 多半是 mhycache.py '
                'build 写到一半被中断,重跑一次 `python mhycache.py build`。'
                % (d['index'].ntotal, len(d['kp'])))
        d['teblid'] = cv2.xfeatures2d.TEBLID_create(5.0, cv2.xfeatures2d.TEBLID_SIZE_256_BITS)
        d['fast'] = cv2.FastFeatureDetector_create(threshold=16, nonmaxSuppression=True)
        d['load_s'] = time.time() - t0
        _match.update(d)
    return _match


def mhy_load():
    """自建缓存:关键点 + 槽位 + 层号 + 两张字典。每张地图挪到自己的槽位,避免经纬度数值重叠。"""
    if 'd' not in _mhy_memo:
        kp = np.load(os.path.join(MHY_DIR, 'mhy_kp.npy')).astype(np.float32)
        lay = np.load(os.path.join(MHY_DIR, 'mhy_layer.npy')).astype(np.int16)
        info = json.load(open(os.path.join(MHY_DIR, 'mhy_layers.json'), encoding='utf-8'))
        # 层号(阶段 2):底图一层 + 每张 overlay 一层。老版本只有底图,没有这个文件。
        fl_path = os.path.join(MHY_DIR, 'mhy_floor.npy')
        flj_path = os.path.join(MHY_DIR, 'mhy_floors.json')
        flr = np.load(fl_path).astype(np.int16) if os.path.exists(fl_path) else None
        flinfo = json.load(open(flj_path, encoding='utf-8'))['floors'] \
            if os.path.exists(flj_path) else {}
        if flr is not None and len(flr) != len(kp):
            flr = None                    # 层数组和关键点对不上(重新构建到一半),当没有
        # 层号 = 地图序号(底图阶段)。槽位把每张地图的 lng/lat 推到互不相交的区间
        kp = kp + np.stack([lay.astype(np.float32) * MHY_SLOT,
                            np.zeros(len(lay), np.float32)], axis=1)
        by_map = {}
        for k, v in info['layers'].items():
            by_map[str(v['map_id'])] = v
        _mhy_memo['d'] = {'kp': kp, 'layer': lay, 'layers': info['layers'],
                          'slots': sorted(int(k) for k in info['layers']),
                          'by_map': by_map, 'meta': info,
                          'floor': flr, 'floorinfo': flinfo}
    return _mhy_memo['d']


def mhy_where(wx, wy):
    """匹配平面上的一点 -> (map_id, [lng, lat], 地区名, 槽位号)。
    槽位隔得很开,所以判哪张图是**精确**的,不用像旧模式那样猜 bbox。

    ⚠ 槽位号**不保证连续**:mhycache.build() 里"没配置"/"没关键点"的图直接 continue
      (见 mhycache.py 的 `跳过 map %s` / `没有关键点,跳过`),于是 layers 可能是
      {0,2,3,4,5,6} —— 而 n=len(layers)=6。
      所以**绝不能**先 `min(n-1, lid)`:slot 6 会被截成 5,接着 `str(5) in layers`
      为真、就近兜底那行根本走不到,于是静默报出**错的地图**。
      先判存在性,不存在再就近取。"""
    m = mhy_load()
    slots = m['slots']
    if not slots:
        raise RuntimeError('mhy_layers.json 里一张可用图都没有')
    lid = int(round(wx / MHY_SLOT))
    if lid not in slots:
        lid = min(slots, key=lambda k: abs(k - lid))
    info = m['layers'][str(lid)]
    return str(info['map_id']), [float(wx - lid * MHY_SLOT), float(wy)], info.get('name'), lid


def mhy_to_v3(lng, lat, map_id):
    """某张图的 (lng, lat) -> v3 画布坐标。map 2 用全局那套;独立地图读 cache_region 的换算。"""
    mid = str(map_id)
    if mid == '2':
        return float((lng - C_LNG) / S_C), float((lat - C_LAT) / S_C)
    for reg in cache_regions():
        if str(reg['map_id']) != mid or abs(reg.get('mw') or 0) < 1e-9:
            continue
        v3 = (complex(lng, lat) - reg['mt']) / reg['mw']
        return float(v3.real), float(v3.imag)
    return float('nan'), float('nan')


def mhy_vote(c, idx, top=4):
    """内点按**层号**投票 —— 阶段 2 的产物,回答"玩家在哪一层"。

    ⚠ 闸门 2 还没定,所以这里**只读**:只统计、只上报,不剔除跨层点、不重拟合、
      不改坐标。等 corpus + 真机数据出来再决定要不要让它影响结果。

    返回 {floor, floor_kind, floor_name, floor_short, floor_frac, floor_top}
    """
    flr = c.get('floor')
    info = c.get('floorinfo') or {}
    if flr is None or idx is None or not len(idx):
        return {}
    lay = flr[idx]
    vals, cnt = np.unique(lay, return_counts=True)
    order = np.argsort(-cnt)
    n = int(cnt.sum())
    win = int(vals[order[0]])
    w = info.get(str(win)) or {}
    return {'floor': win,
            'floor_kind': w.get('kind', '?'),
            'floor_name': w.get('name') or '',
            'floor_short': w.get('short') or '',
            'floor_frac': round(float(cnt[order[0]]) / n, 3),
            'floor_top': [[int(vals[i]), int(cnt[i]),
                           (info.get(str(int(vals[i]))) or {}).get('name', '')]
                          for i in order[:top]]}


def _extract(gray):
    c = load()
    kps, descs = [], []
    for s in SCALES:
        for g in GAINS:
            w = cv2.resize(gray, None, fx=s, fy=s, interpolation=cv2.INTER_AREA) if s != 1.0 else gray.copy()
            if min(w.shape[:2]) < 16:
                continue
            if g != 1.0:
                w = cv2.convertScaleAbs(w, alpha=g, beta=0)
            ks = c['fast'].detect(w, None)
            if not ks:
                continue
            for k in ks:
                k.size, k.angle, k.octave, k.class_id = 7.0, -1.0, 0, -1
            _, d = c['teblid'].compute(w, ks)
            if d is None or len(d) == 0:
                continue
            for k in ks:
                k.pt = (k.pt[0] / s, k.pt[1] / s)
            kps.extend(ks)
            descs.append(d)
    if not descs:
        return [], None
    return kps, np.vstack(descs)


def _fit_ls(src, dst):
    A = np.zeros((2 * len(src), 3))
    b = np.zeros(2 * len(src))
    A[0::2, 0] = src[:, 0]; A[0::2, 1] = 1; b[0::2] = dst[:, 0]
    A[1::2, 0] = src[:, 1]; A[1::2, 2] = 1; b[1::2] = dst[:, 1]
    s, dx, dy = np.linalg.lstsq(A, b, rcond=None)[0]
    return float(s), float(dx), float(dy)


def _fit_robust(src, dst, thresh=4.0):
    """RANSAC 交给 OpenCV(C++),再用内点做无旋转最小二乘 —— 比纯 Python 抽样快 50 倍。
    同时把 OpenCV 相似变换解出的旋转角带回去:小地图若是"跟随视角"模式,这个角会明显非零。"""
    if len(src) < 6:
        return None
    mask = None
    rot = 0.0
    try:
        M, inl = cv2.estimateAffinePartial2D(src.astype(np.float32), dst.astype(np.float32),
                                             method=cv2.RANSAC, ransacReprojThreshold=thresh,
                                             maxIters=2000, confidence=0.999)
        if M is not None:
            rot = float(np.degrees(np.arctan2(M[1, 0], M[0, 0])))
        if inl is not None:
            mask = inl.ravel().astype(bool)
    except cv2.error:
        mask = None
    if mask is None or mask.sum() < 6:
        mask = np.ones(len(src), bool)
    s, dx, dy = _fit_ls(src[mask], dst[mask])
    for _ in range(2):
        r = np.abs(dst[:, 0] - (s * src[:, 0] + dx)) + np.abs(dst[:, 1] - (s * src[:, 1] + dy))
        m = r < thresh
        if m.sum() < 6:
            break
        mask = m
        s, dx, dy = _fit_ls(src[mask], dst[mask])
    return s, dx, dy, mask, rot


def locate_image(img, box=DEFAULT_BOX, t_read=None, gate=ARROW_GATE,
                 corr_dx=0.0, corr_dy=0.0, arrow=None):
    """img: BGR ndarray(整张截图)。返回定位结果 dict。
    gate=True 时先看小地图正中有没有玩家箭头,没有就直接跳过(不做匹配)。

    arrow:调用方**已经检过**的玩家箭头就原样传进来,不传才自己检 ——
      tracker_server 为了定通道序本来就得先检一次,以前这里无条件再检一遍,
      通道交换那条路还要第三遍(见 locate_raw)。

    corr_dx / corr_dy:坐标修正量(截图像素)。**只参与坐标计算,绝不改截图** ——
      玩家位置 = 框心 + (corr_dx, corr_dy) = (cx + corr_dx, cy + corr_dy)
    这是"缓存坐标系→米哈游坐标系"线性拟合的区域起伏带来的系统误差(见文件头的常数注释),
    安卓端把上一次校正出来的值原样回传,默认 0 则 PC 面板 / 油猴脚本等调用方行为不变。

    返回的 center_px **始终是未修正的框心** —— 校正接口正是用它算绝对值
    `corr = px_true - 框心`;如果这里回的是修正后的中心,那个式子就变成了增量,
    又会退化回"越点越偏"。"""
    c = load()
    t0 = time.time()
    H, W = img.shape[:2]
    bx0, by0, bx1, by1 = (int(v) for v in box)
    # 裁剪框**四条边**都夹回图内。以前只夹了左上:右/下越界时 numpy 会静默把 crop
    # 截短,而框心仍按没夹过的 x1/y1 算 -> 中心凭空偏掉、坐标整体漂移。
    # 安卓端把标定框拖出屏幕再保存就会踩到(那边 offset 原来也没限位,已一并修)。
    x0, y0 = max(0, bx0), max(0, by0)
    x1, y1 = min(W, bx1), min(H, by1)
    if x1 <= x0 or y1 <= y0:
        return {'ok': False, 'why': '裁剪框越界: box=%s 图=%dx%d' % ([bx0, by0, bx1, by1], W, H)}
    crop = img[y0:y1, x0:x1]
    if crop.size == 0:
        return {'ok': False, 'why': '裁剪框越界'}
    if arrow is None:
        arrow = find_player_arrow(img, (x0, y0, x1, y1))
    if gate and not arrow.get('found'):
        return {'ok': False, 'why': '小地图中心没有玩家箭头(不在游戏画面?小地图被面板挡住?)—— 已跳过不检测',
                'skipped': True, 'arrow': arrow, 'box': [x0, y0, x1, y1],
                'ms': round((time.time() - t0) * 1000, 1)}
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
    qkp, qd = _extract(gray)
    if qd is None or len(qkp) < 12:
        return {'ok': False, 'why': '小地图特征点太少', 'n_q': len(qkp)}
    D, I = c['index'].search(np.ascontiguousarray(qd), 2)
    good = D[:, 0] < LOWE * D[:, 1]
    src = np.array([qkp[j].pt for j in np.flatnonzero(good)], np.float32)
    cidx = I[good, 0]                                 # 每个匹配点落到缓存里的下标
    dst = c['kp'][cidx].astype(np.float32)
    if len(src) < 6:
        return {'ok': False, 'why': 'Lowe 之后可用匹配不足', 'n_q': len(qkp), 'n_good': int(good.sum())}
    fit = _fit_robust(src, dst)
    if fit is None:
        return {'ok': False, 'why': '拟合失败'}
    s, dx, dy, mask, rot = fit
    n_in = int(mask.sum())
    if n_in < MIN_INLIERS or s <= 0:
        return {'ok': False, 'why': '内点不足', 'n_in': n_in, 's': s, 'rot': None}
    cx, cy = (x1 - x0) / 2.0, (y1 - y0) / 2.0        # 框心(未修正,原样报给调用方)
    wx, wy = s * (cx + corr_dx) + dx, s * (cy + corr_dy) + dy
    res = np.abs(dst[mask, 0] - (s * src[mask, 0] + dx)) + np.abs(dst[mask, 1] - (s * src[mask, 1] + dy))
    med = float(np.median(res))
    # 残差闸门(2026-09-13 加):内点数够 ≠ 匹配对。
    # 实测 1463 帧的 med 分布是**双峰**的:正常帧 0.37~0.8,垃圾帧 2223 / 5794,
    # 中间 1~1000 一个都没有。所以 MED_MAX=3 能干净地切掉垃圾帧,不会误伤好帧。
    # 以前只有 n_in>=12 一道闸,于是「内点 16 个但残差 2223」也会被当成定位成功,
    # 报出一个完全离谱的坐标(还会被下游当成"你在某某地区")。
    if med > MED_MAX:
        return {'ok': False, 'why': '拟合残差太大(中位 %.0f > %.0f),这一帧按没匹配上算' % (med, MED_MAX),
                'n_q': len(qkp), 'n_good': int(good.sum()), 'n_in': n_in,
                's': float(s), 'rot': round(rot, 2), 'med': med, 'arrow': arrow,
                'box': [x0, y0, x1, y1],
                'ms': round((time.time() - t0) * 1000, 1)}
    extra = {}
    if MODE == 'mhy':
        # 自建缓存:关键点本来就是米哈游原生坐标,直接读出是哪张图、在哪
        mid, pos, area, lid = mhy_where(wx, wy)
        # 图幅复核(cv 路径的 region_of() 一直有,mhy 路径 2026-09-23 补上)。
        # 槽位判得再准,wx/wy 本身也是拟合出来的;飘出这张图的范围就是一个
        # "自信的错坐标",下游 nearest_v3 会照单全收。关键点本来就是从这张图提的,
        # 正常匹配落在图内是必然,越界基本只意味着这一帧没匹配对。
        ext = _map_extent(mid)
        if ext is not None and not _in_extent(ext, pos):
            return {'ok': False,
                    'why': '坐标 (%.0f,%.0f) 落在 map %s 的范围 %s 之外 —— 这一帧按没匹配上算'
                           % (pos[0], pos[1], mid, '[%.0f..%.0f, %.0f..%.0f]' % ext),
                    'n_q': len(qkp), 'n_good': int(good.sum()), 'n_in': n_in,
                    's': float(s), 'rot': round(rot, 2), 'med': med,
                    'map_id': mid, 'layer': lid, 'arrow': arrow,
                    'box': [x0, y0, x1, y1],
                    'ms': round((time.time() - t0) * 1000, 1)}
        a, b = mhy_to_v3(pos[0], pos[1], mid)
        extra = {'cache_mode': 'mhy', 'map_id': mid, 'pos': pos, 'area': area, 'layer': lid,
                 'mhy': pos if mid == '2' else [None, None], 'a': a, 'b': b}
        extra.update(mhy_vote(c, cidx[mask]))
        mhx, mhy = (pos[0], pos[1]) if mid == '2' else (float('nan'), float('nan'))
    else:
        mhx = (wx - CACHE_T[0]) / CACHE_S
        mhy = (wy - CACHE_T[1]) / CACHE_S
    out = {'ok': True, 'n_q': len(qkp), 'n_good': int(good.sum()), 'n_in': n_in,
           'cache': [float(wx), float(wy)], 'mhy': [float(mhx), float(mhy)],
           'a': float((mhx - C_LNG) / S_C), 'b': float((mhy - C_LAT) / S_C),
           's': float(s), 'rot': round(rot, 2), 'med': med,
           'fit': [float(s), float(dx), float(dy)], 'center_px': [float(cx), float(cy)],
           'corr': [float(corr_dx), float(corr_dy)],
           'box': [x0, y0, x1, y1], 'arrow': arrow,
           'ms': round((time.time() - t0) * 1000, 1),
           'ms_read': None if t_read is None else round(t_read * 1000, 1)}
    out.update(extra)          # mhy 模式下把 map_id / pos / area / a / b 覆盖成精确值
    return out


def locate(shot, box=DEFAULT_BOX, gate=ARROW_GATE):
    load()
    t0 = time.time()
    img = cv2.imread(shot, cv2.IMREAD_COLOR)
    t_read = time.time() - t0
    if img is None:
        return {'ok': False, 'why': '读不到图片: %s' % shot}
    return locate_image(img, box, t_read, gate=gate)


def _load_v3():
    """把 v3 点位一次性读进内存:127k 行查询从 ~150ms 降到 <5ms"""
    if 'v3' not in _memo:
        with _memo_lk:
            if 'v3' not in _memo:
                con = sqlite3.connect('file:%s?mode=ro' % DB.replace('\\', '/'), uri=True)
                rows = con.execute('SELECT a_v3, b_v3, title, area_name, type_name FROM v3_point').fetchall()
                con.close()
                arr = np.array([[r[0], r[1]] for r in rows], np.float32)
                _memo['v3'] = (arr, rows)
    return _memo['v3']


def nearest_v3(a, b, k=6):
    try:
        arr, rows = _load_v3()
        if not len(arr):
            return []
        d2 = (arr[:, 0] - a) ** 2 + (arr[:, 1] - b) ** 2
        idx = np.argpartition(d2, min(k, len(d2) - 1))[:k]
        idx = idx[np.argsort(d2[idx])]
        return [(rows[i][2], rows[i][3], rows[i][4], float(arr[i, 0]), float(arr[i, 1]),
                 float(np.sqrt(d2[i]))) for i in idx]
    except Exception as e:
        # 以前是裸 `except: return []`,DB 出问题时整条链路静默降级(下游拿到空列表),
        # 一行日志都没有 —— 至少喊一声,但别每个请求刷屏。
        _warn_once('v3', '[v3] 读点位库失败(同类错误只报一次): %s' % e)
        return []


# ---------------------------------------------------------------
# 地区判定:算出坐标之后,顺便回答"这是哪张地图"
#   米哈游有 7 张独立瓦片的地图(map 2/7/9/34/36/37/40)。其中**只有一部分**换了坐标平面,
#   换没换不能看"有没有独立瓦片"(空之神殿有 map 37,点位却仍在 map 2 平面里)——
#   所以"哪个 v3 地区该用哪张图、换算是什么"显式记在工作台库的 region_map 表里
#   (唯一出处是 db.mjs 的 REGION_MAPS;这边只读,不重复维护)。
#   判据:取坐标最近的 K 个 v3 点,看它们的 area_name 哪个占多数。
# ---------------------------------------------------------------
REGION_K = 8


def region_map():
    """{area_name: {map_id, s, rot, tx, ty, name}} —— 读工作台库,失败返回空表"""
    if 'region' not in _memo:
        out = {}
        try:
            con = sqlite3.connect('file:%s?mode=ro' % DB.replace('\\', '/'), uri=True)
            for area, mid, name, s, rot, tx, ty in con.execute(
                    'SELECT area_name, map_id, name, s, rot, tx, ty FROM region_map'):
                out[area] = {'map_id': mid, 'name': name, 's': s, 'rot': rot, 'tx': tx, 'ty': ty}
            con.close()
        except Exception as e:
            # 不能把失败也缓存进去:临时失败(DB 被占用/还没建好)会被永久记成
            # "这张图没有换算",以后再也不会重试。
            _warn_once('region', '[region_map] 读工作台库失败(不缓存,下次重试): %s' % e)
            return {}
        _memo['region'] = out
    return _memo['region']


def region_of(a, b, nearest=None):
    """离 (a,b) 最近的 K 个 v3 点里,哪个 area_name 占多数 —— 再验一下换过去合不合理。

    返回 {'area','map_id','votes','k','dist','switched','plane','why'}
    判不出来 / 验不过时 area 可能是别的地区、但 map_id 一律回落 '2'(= 旧行为)。
    """
    ns = nearest if nearest is not None else nearest_v3(a, b, REGION_K)
    if not ns:
        return {'area': None, 'map_id': '2', 'votes': 0, 'k': 0, 'dist': None,
                'switched': False, 'plane': None, 'why': '没有可用的 v3 点'}
    tally = {}
    for it in ns:
        area = it[1] or '(无地区)'
        t = tally.setdefault(area, {'n': 0, 'min': 1e18})
        t['n'] += 1
        t['min'] = min(t['min'], it[5])
    area, t = max(tally.items(), key=lambda kv: (kv[1]['n'], -kv[1]['min']))
    info = {'area': area, 'map_id': '2', 'votes': t['n'], 'k': len(ns),
            'dist': float(t['min']), 'switched': False, 'plane': None, 'why': ''}
    reg = region_map().get(area)
    if not reg or reg.get('map_id') in (None, '2') or reg.get('s') is None:
        return info
    plane = _to_plane(a, b, reg)
    # ⚠ 投票只说明"离哪个地区最近",不说明"就在这个地区里"。
    #   实测过一次:人在霜月东边一片没标点的区域,最近的 8 个 v3 点全是霜月的(离 6600 单位
    #   ≈5km),于是 map_id 被切成 40 —— 但换算出来 (8922,-2911) 已经跑到 map 40 的
    #   10240x8192 之外了,/poi_map 只能出 radar 兜底图,还不如老实待在 map 2。
    #   所以必须拿目标地图的**实际范围**再验一次。
    ext = _map_extent(reg['map_id'])
    if ext and not (ext[0] <= plane[0] <= ext[1] and ext[2] <= plane[1] <= ext[3]):
        info['why'] = ('换到 map %s 是 (%.0f,%.0f),落在该图范围 %s 之外 —— 仍按 map 2'
                       % (reg['map_id'], plane[0], plane[1],
                          '[%.0f..%.0f, %.0f..%.0f]' % ext))
        return info
    info.update(map_id=reg['map_id'], switched=True, plane=plane)
    return info


def _to_plane(a, b, reg):
    c, s = np.cos(reg['rot'] or 0.0), np.sin(reg['rot'] or 0.0)
    return [float(reg['s'] * (c * a - s * b) + (reg['tx'] or 0.0)),
            float(reg['s'] * (s * a + c * b) + (reg['ty'] or 0.0))]


# ---------------------------------------------------------------
# 缓存簇 → 地区(2026-09-13)
#   匹配器给出的**缓存坐标**是原始输出、可信;但 cvAutoTrack 的缓存不是一个统一坐标系,
#   而是按地图分成互不相连的几块(提瓦特主体一块、稻妻一块、旧日之海一块、霜月一块…),
#   每块的缩放/旋转/平移都可能不同 —— 实测 v3 的尺度:提瓦特 2.274、旧日之海 2.319、霜月 1.703。
#   所以正确顺序是:缓存坐标 → 判落在哪一簇 → 用该簇自己的换算;
#   而不是以前那样"先用提瓦特那套全局换算换成 v3,再找最近的 v3 地区"(对独立地图必错:
#   实测霜月整体差 4.8 km、旧日之海直接飞到另一块大陆上)。
#   换算数据来自工作台库的 cache_region 表(唯一出处 db.mjs: CACHE_REGIONS)。
# ---------------------------------------------------------------
CACHE_REGION_MAX = 500.0     # 缓存像素:离该地区最近的 v3 点超过这个距离就不认(≈850 米)


def cache_regions():
    """[{area,map_id,box,w,t,mw,mt,pts}] —— 读工作台库,失败返回 []"""
    if 'cregion' not in _memo:
        out = []
        try:
            con = sqlite3.connect('file:%s?mode=ro' % DB.replace('\\', '/'), uri=True)
            rows = con.execute("""SELECT area_name,map_id,cx0,cx1,cy0,cy1,
                w_re,w_im,t_re,t_im,mw_re,mw_im,mt_re,mt_im FROM cache_region""").fetchall()
            con.close()
            for a, mid, cx0, cx1, cy0, cy1, wr, wi, tr, ti, mwr, mwi, mtr, mti in rows:
                # 2026-09-24 放宽:原来看 `w`(cv 缓存换算)非零才收,但 mhy 模式(默认)
                # 只依赖 `mw/mt` —— 远古圣山(36)从没做过 cv 缓存标定,w/t/box 全空,
                # 整行被丢掉 → mhy_to_v3() 查不到 → a/b 变 NaN → 安卓端 getDouble 崩。
                # 现在两套换算各自判活,缺哪套哪套的消费方自己跳过:
                #   map_to_cache() 查 w、region_of_cache() 查 box/w(都只在 cv 模式用)。
                w = complex(wr, wi) if wr is not None and wi is not None else 0j
                mw = complex(mwr, mwi) if mwr is not None and mwi is not None else 0j
                if abs(w) < 1e-9 and abs(mw) < 1e-9:
                    continue    # 两套都没有的行才是废行
                out.append({'area': a, 'map_id': mid, 'box': (cx0, cx1, cy0, cy1),
                            'w': w, 't': complex(tr, ti) if tr is not None else 0j,
                            'mw': mw, 'mt': complex(mtr, mti) if mtr is not None else 0j,
                            'pts': None})
        except Exception as e:
            # 同 region_map:失败别缓存。mhy 模式下 mhy_to_v3() 对非 map 2 **依赖它**,
            # 缓存了空表就等于把"换算永远查不到"焊死,表现为静默 NaN。
            _warn_once('cregion', '[cache_regions] 读工作台库失败(不缓存,下次重试): %s' % e)
            return []
        _memo['cregion'] = out
    return _memo['cregion']


def _v3_by_area():
    """v3 点按 area_name 分组(只建一次)"""
    if 'v3area' not in _memo:
        arr, rows = _load_v3()
        m = {}
        for i, r in enumerate(rows):
            m.setdefault(r[3] or '', []).append(i)
        _memo['v3area'] = (arr, m)
    return _memo['v3area']


def region_of_cache(cx, cy):
    """缓存坐标落在哪个"独立地图"地区里 —— 命不中就返回 None(代表"按提瓦特全局那套")。
    做法:把该地区自己的 v3 点用它的换算投到缓存坐标,取最近的一个;太远就不认。"""
    best = None
    for reg in cache_regions():
        box = reg['box']
        # 只在 cv 模式用到;没做过 cv 缓存标定的行(box/w 为空,如远古圣山)直接跳过,
        # 否则 None 比较或除零会抛 —— mhy 模式根本不进这个函数。
        if box[0] is None or abs(reg['w']) < 1e-9:
            continue
        if not (box[0] <= cx <= box[1] and box[2] <= cy <= box[3]):
            continue
        if reg['pts'] is None:
            arr, m = _v3_by_area()
            idx = m.get(reg['area'], [])
            if not idx:
                continue
            P = arr[idx].astype(np.float64)
            z = (P[:, 0] + 1j * P[:, 1] - reg['t']) / reg['w']    # v3 -> 缓存
            reg['pts'] = np.stack([z.real, z.imag], axis=1).astype(np.float32)
        d = float(np.hypot(reg['pts'][:, 0] - cx, reg['pts'][:, 1] - cy).min())
        if best is None or d < best[0]:
            best = (d, reg)
    if best is None or best[0] > CACHE_REGION_MAX:
        return None
    reg = dict(best[1])
    reg['dist'] = best[0]
    return reg


def cache_to_v3(cx, cy, reg):
    """缓存坐标 -> 该地区自己的 v3 原生坐标"""
    z = reg['w'] * complex(cx, cy) + reg['t']
    return float(z.real), float(z.imag)


def map_to_cache(x, y, map_id='2'):
    """某张图自己的原生 (lng, lat) -> **匹配平面**坐标。查不到该图的换算就返回 None。

    ⚠ 两种模式的"缓存平面"不是一回事,这里必须分开:

    旧模式(cv)  平面是 cvAutoTrack 自己的,要标定:
        提瓦特(map 2)走全局那套 cache = CACHE_S * mhy + CACHE_T;
        独立地图(旧日之海 34 / 霜月 40 …)走它自己的两级:
            map 平面 --(mw,mt 的逆)--> v3 --(w,t 的逆)--> 缓存

    新模式(mhy) 平面**就是米哈游平面**,只差一个把各图隔开的槽位偏移 ——
        即 mhy_where() 的逆:x_plane = lng + 槽位 * MHY_SLOT, y_plane = lat。
        这里**绝不能**再套 CACHE_S/CACHE_T:那会把一个正确的真值扔到 8 km 外,
        反算出上万像素的修正量(见下面圆心校正那段)。

    (2026-09 加)安卓端的「圆心校正」以前把真值直接喂给提瓦特公式,于是站在旧日之海
    点一次矫正,真值被摆到 8 km 外、算出 6400 像素的偏移 —— 远超屏幕宽 2560,
    裁剪框被 clamp 到左上角钉死,而偏移还在无脑累加,越点越偏。
    现在真值带 map_id 过来,按它自己那张图换算。"""
    mid = str(map_id or '2')
    if MODE == 'mhy':
        m = mhy_load()
        for k, v in m['layers'].items():
            if str(v.get('map_id')) == mid:
                return float(x) + int(k) * MHY_SLOT, float(y)
        return None
    if mid == '2':
        return CACHE_S * x + CACHE_T[0], CACHE_S * y + CACHE_T[1]
    for reg in cache_regions():
        if str(reg['map_id']) != mid:
            continue
        if abs(reg['mw']) < 1e-9 or abs(reg['w']) < 1e-9:
            return None
        v3 = (complex(x, y) - reg['mt']) / reg['mw']
        z = (v3 - reg['t']) / reg['w']
        return float(z.real), float(z.imag)
    return None


def v3_to_region_map(a, b, reg):
    """该地区 v3 原生坐标 -> 米哈游那张图自己的原生坐标 [x, y]"""
    z = reg['mw'] * complex(a, b) + reg['mt']
    return [float(z.real), float(z.imag)]


def _map_extent(map_id):
    """某张图的合法 (lng, lat) 范围 [lng0,lng1,lat0,lat1]。
    直接问 poimap 要配置(它读 _mhy_maps.json),拿不到就返回 None(不验)。"""
    if 'extent' not in _memo:
        ext = {}
        try:
            import poimap
            for mid, c in poimap.maps().items():
                ox, oy = c['origin']
                w, h = c['total_size']
                ext[str(mid)] = (-ox, w - ox, -oy, h - oy)
        except Exception as e:
            _warn_once('extent', '[extent] 读地图配置失败(不缓存,下次重试): %s' % e)
            return None
        _memo['extent'] = ext
    return _memo['extent'].get(str(map_id))


def _in_extent(ext, pos, tol=0.02):
    """(lng0,lng1,lat0,lat1) 容得下这个点吗?
    tol 按图幅给容差 —— 边缘处拟合本来就飘,不能一出界就判死。"""
    kx = (ext[1] - ext[0]) * tol
    ky = (ext[3] - ext[2]) * tol
    return (ext[0] - kx <= pos[0] <= ext[1] + kx and
            ext[2] - ky <= pos[1] <= ext[3] + ky)


def to_region_plane(a, b, region):
    """把 v3 原生 (a,b) 换算到 region 那张图自己的平面。
    没有专属换算(或验不过范围)就返回 None,表示"就用 map 2 口径"。"""
    if not region or not region.get('switched'):
        return None
    if region.get('plane') is not None:
        return region['plane']
    reg = region_map().get(region['area'])
    if not reg or reg.get('s') is None:
        return None
    return _to_plane(a, b, reg)


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        raise SystemExit(1)
    shot = sys.argv[1]
    box = tuple(int(v) for v in sys.argv[2:6]) if len(sys.argv) > 5 else DEFAULT_BOX
    c = load()
    r = locate(shot, box)
    if not r.get('ok'):
        if r.get('skipped'):
            print('已跳过:%s' % r['why'])
            print('  箭头检测: %s' % r.get('arrow'))
        else:
            print('定位失败:', r)
        raise SystemExit(2)
    print('截图      : %s  裁剪=%s' % (shot, r['box']))
    ar = r.get('arrow') or {}
    print('玩家箭头  : 面积%d %dx%d 填充率%.2f 相对中心(%+d,%+d)'
          % (ar.get('area', 0), ar.get('w', 0), ar.get('h', 0), ar.get('fill', 0),
             ar.get('dx', 0), ar.get('dy', 0)))
    print('特征点    : %d  Lowe通过 %d  内点 %d  残差中位数 %.2f' % (r['n_q'], r['n_good'], r['n_in'], r['med']))
    print('耗时      : 匹配 %.1fms + 解码 %.1fms  (缓存加载 %.2fs,只做一次)'
          % (r['ms'], r['ms_read'] or 0, c['load_s']))
    print('尺度      : s=%.4f (缓存单位/小地图像素)' % r['s'])
    print('米哈游口径: lng=%.2f lat=%.2f' % (r['mhy'][0], r['mhy'][1]))
    print('>>> v3 坐标: a=%.2f  b=%.2f' % (r['a'], r['b']))
    for t, area, typ, av, bv, d in nearest_v3(r['a'], r['b'], 4):
        print('   附近: %-12s %-8s a=%.1f b=%.1f 距离=%.1f' % (t, area or '-', av, bv, d))
