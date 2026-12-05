# -*- coding: utf-8 -*-
"""Build the local image index from map reference data.

Downloaded source data and generated index files stay under `_mhycache/`.
Nothing is downloaded until a command is run explicitly.

数据源与使用边界见仓库根目录 data policy 文档:
  底图瓦片  {TILE_BASE}{map_id}/{map_version}/{x}_{y}_{N|P}{abs(z)}.webp
            world_px(zoom z) = (lng + originX, lat + originY) * 2^z
  地下楼层  GET /v2/map/point_group?map_id=&app_sn=ys_obc&lang=zh-cn
            floors[].overlay = {url, l_x, l_y, r_x, r_y, width, height}
              -> lng = l_x + px * (r_x - l_x) / width   (缩放比要逐张读,66% 是 1:1)

Usage:
    python mhycache.py maps     # refresh map metadata
    python mhycache.py tiles  [--zoom 0] [--maps 2,7,9,34,36,37,40]
    python mhycache.py floors
    python mhycache.py build    # 提点 + 建 faiss(会整体覆盖 mhy_*.npy)
    python mhycache.py all      # maps -> tiles -> floors -> build
    python mhycache.py stat
"""
import json
import math
import os
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request

import cv2
import numpy as np

import poimap

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, '_mhycache')
TILES = os.path.join(ROOT, 'tiles')
FLOORS = os.path.join(ROOT, 'floors')
FLOORS_JSON = os.path.join(ROOT, 'floors.json')

UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://act.mihoyo.com/'}
WAF = 'https://waf-api-takumi.mihoyo.com/common/map_user/ys_obc'
TILE_TMP = '.part'

_lk = threading.Lock()
_n = [0, 0, 0]          # 下了 / 跳过 / 失败
_request_lock = threading.Lock()
_last_request_at = 0.0
REQUEST_INTERVAL_SECONDS = max(0.5, float(os.environ.get('YSWB_REQUEST_INTERVAL_SECONDS', '0.5')))


def _fetch(url, timeout=30):
    global _last_request_at
    with _request_lock:
        wait = REQUEST_INTERVAL_SECONDS - (time.monotonic() - _last_request_at)
        if wait > 0:
            time.sleep(wait)
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 429):
                raise poimap.AcquisitionStoppedError(
                    'map source returned HTTP %d; stopped without retry' % exc.code
                ) from exc
            raise
        finally:
            _last_request_at = time.monotonic()


def _save(path, data):
    """原子落盘:先写 .part 再改名 —— 中断时不会留下半截文件被当成已下载"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + TILE_TMP
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)


def _ok(path):
    return os.path.exists(path) and os.path.getsize(path) > 0


# ---------------------------------------------------------------
# 底图瓦片
# ---------------------------------------------------------------
def tile_plan(map_ids, zoom):
    """[(map_id, ver, z, x, y, path)]"""
    cfgs = poimap.maps()
    out = []
    for mid in map_ids:
        c = cfgs.get(int(mid))
        if not c or not c.get('map_version'):
            print('  跳过 map %s:没有配置' % mid)
            continue
        w, h = c['total_size']
        n = 2 ** zoom
        cols = int(math.ceil(w * n / 256.0))
        rows = int(math.ceil(h * n / 256.0))
        for y in range(rows):
            for x in range(cols):
                out.append((int(mid), c['map_version'], zoom, x, y,
                            os.path.join(TILES, str(mid), '%d_%d.webp' % (x, y))))
    return out


def tile_url(mid, ver, z, x, y):
    zz = ('N' if z < 0 else 'P') + str(abs(z))
    return '%s%d/%s/%d_%d_%s.webp' % (poimap.TILE_BASE, mid, ver, x, y, zz)


# ---------------------------------------------------------------
# 版本守卫(2026-11-05 加)
#
# 瓦片文件名是 <x>_<y>.webp,**不带 map_version**,而下载又是「已存在就跳过」。
# 游戏大版本更新时上游会重切整张图(2026-11 那次:map 2 从 36864x18432 /
# origin 24206,8918 变成 36864x32768 / origin 24207,16411),于是:
#   ① 旧文件全被当成「已有」跳过 -> 新老两版混在同一目录
#   ② 更坑的是新画布只是变大,旧的 (x,y) 还在,肉眼看不出错
# 所以每个地图目录里放一个 .version 戳,和当前 map_version 不一致就整个目录重下。
# ---------------------------------------------------------------
def _ver_stamp(mid):
    return os.path.join(TILES, str(mid), '.version')


def guard_tiles(map_ids):
    """版本不一致的地图,把它们的瓦片目录清掉;返回被清掉的 map_id 列表。"""
    cfgs = poimap.maps()
    wiped = []
    for mid in map_ids:
        ver = (cfgs.get(int(mid)) or {}).get('map_version')
        if not ver:
            continue
        d = os.path.join(TILES, str(mid))
        if not os.path.isdir(d):
            continue
        stamp = _ver_stamp(mid)
        old = open(stamp, encoding='utf-8').read().strip() if os.path.exists(stamp) else ''
        if old == ver:
            continue
        n = len(os.listdir(d))
        print('  map %s: 瓦片版本 %s -> %s,清掉旧目录(%d 个文件)重下'
              % (mid, old[:8] or '未知', ver[:8], n))
        shutil.rmtree(d, ignore_errors=True)
        wiped.append(int(mid))
    return wiped


def stamp_tiles(map_ids):
    """下载完之后给每张图盖版本戳。"""
    cfgs = poimap.maps()
    for mid in map_ids:
        ver = (cfgs.get(int(mid)) or {}).get('map_version')
        if not ver:
            continue
        os.makedirs(os.path.join(TILES, str(mid)), exist_ok=True)
        with open(_ver_stamp(mid), 'w', encoding='utf-8') as f:
            f.write(ver)


def download_tiles(map_ids, zoom=0):
    _n[:] = [0, 0, 0]              # 计数器是模块级的:不复位的话 `all` 模式下
    guard_tiles(map_ids)           # 版本变了的先清空,否则旧文件会被「已存在」跳过
    plan = tile_plan(map_ids, zoom)  # floors 打出来的"完成:下 x"会把 tiles 的算进去
    todo = [p for p in plan if not _ok(p[5])]
    print('底图瓦片 zoom=%d: 共 %d 块,已有 %d,需下 %d'
          % (zoom, len(plan), len(plan) - len(todo), len(todo)))
    if not todo:
        return

    def one(item):
        mid, ver, z, x, y, path = item
        try:
            _save(path, _fetch(tile_url(mid, ver, z, x, y)))
            with _lk:
                _n[0] += 1
                if _n[0] % 300 == 0:
                    print('  ...%d/%d' % (_n[0], len(todo)), flush=True)
        except poimap.AcquisitionStoppedError:
            raise
        except Exception as e:
            with _lk:
                _n[2] += 1
                if _n[2] <= 5:
                    print('  x tile(%d,%d) map%s: %s' % (x, y, mid, str(e)[:70]))

    t0 = time.time()
    print('  串行下载，请求间隔至少 %.1f 秒' % REQUEST_INTERVAL_SECONDS)
    for item in todo:
        one(item)
    print('  完成:下 %d / 失败 %d,用时 %.0fs' % (_n[0], _n[2], time.time() - t0))
    if not _n[2]:
        stamp_tiles(map_ids)       # 全下成功了才盖版本戳,半途失败下次还能续


# ---------------------------------------------------------------
# 地下楼层 overlay
# ---------------------------------------------------------------
def download_floors(map_ids=(2, 34, 36, 37, 40)):
    _n[:] = [0, 0, 0]              # 同 download_tiles:别把上一步的数字累加进来
    allf = []
    for mid in map_ids:
        try:
            j = json.loads(_fetch('%s/v2/map/point_group?map_id=%d&app_sn=ys_obc&lang=zh-cn'
                                  % (WAF, mid)).decode())
        except poimap.AcquisitionStoppedError:
            raise
        except Exception as e:
            print('  map %s point_group 失败: %s' % (mid, str(e)[:70]))
            continue
        for grp in j['data']['list']:
            for i, f in enumerate(grp.get('floors') or []):
                o = f.get('overlay') or {}
                allf.append({
                    'map_id': mid, 'group_id': grp.get('id'), 'floor_index': i,
                    'floor_id': f.get('id'), 'floor_name': f.get('floor_name'),
                    'floor_name_short': f.get('floor_name_short'),
                    'vertical_space': f.get('vertical_space'),
                    'game_layer_ids': f.get('game_layer_ids') or [],
                    'g_floor_name': grp.get('g_floor_name'),
                    'default_floor_index': grp.get('default_floor_index'),
                    'entrance': [grp.get('underground_entrance_x_pos'),
                                 grp.get('underground_entrance_y_pos')],
                    'n_points': len(f.get('point_ids') or []),
                    'overlay': {
                        'url': o.get('url'), 'l_x': o.get('l_x'), 'l_y': o.get('l_y'),
                        'r_x': o.get('r_x'), 'r_y': o.get('r_y'),
                        'width': o.get('width'), 'height': o.get('height'),
                        # 缩放比:地图单位/像素。**不能假设 1**,只有 66% 是 1:1
                        'ux': (abs(o['r_x'] - o['l_x']) / o['width']) if o.get('url') and o.get('width') else None,
                        'uy': (abs(o['r_y'] - o['l_y']) / o['height']) if o.get('url') and o.get('height') else None,
                        'file': ('%d.png' % f['id']) if o.get('url') else None,
                    },
                })
    print('楼层: %d 个 floor,其中 %d 个有 overlay'
          % (len(allf), sum(1 for a in allf if a['overlay']['url'])))

    todo = [a for a in allf if a['overlay']['url'] and not _ok(os.path.join(FLOORS, a['overlay']['file']))]
    print('  overlay 需下 %d 张' % len(todo))
    if todo:
        def one(a):
            p = os.path.join(FLOORS, a['overlay']['file'])
            try:
                _save(p, _fetch(a['overlay']['url']))
                with _lk:
                    _n[0] += 1
            except poimap.AcquisitionStoppedError:
                raise
            except Exception as e:
                with _lk:
                    _n[2] += 1
                    if _n[2] <= 5:
                        print('  x floor %s: %s' % (a['floor_id'], str(e)[:70]))

        t0 = time.time()
        print('  串行下载，请求间隔至少 %.1f 秒' % REQUEST_INTERVAL_SECONDS)
        for item in todo:
            one(item)
        print('  完成:下 %d / 失败 %d,用时 %.0fs' % (_n[0], _n[2], time.time() - t0))

    os.makedirs(ROOT, exist_ok=True)
    with open(FLOORS_JSON, 'w', encoding='utf-8') as f:
        json.dump({'count': len(allf), 'floors': allf}, f, ensure_ascii=False, indent=1)
    print('  -> %s' % FLOORS_JSON)


# ---------------------------------------------------------------
# ---------------------------------------------------------------
# 阶段 1:从底图提关键点(坐标 = 米哈游原生,零标定)
# ---------------------------------------------------------------
BAND = 1024          # 每个横带的高度(像素)= 4 行瓦片
PAD = 64             # 带与带之间留的真实重叠(从邻块读真像素,不补黑边)

# ---------------------------------------------------------------
# 层图层(floor overlay)提点参数
#
# 闸门 1 的三条决定(2026-09-16,依据:组90「万水之源·大枫丹湖」单独一张就与
# 游戏小地图严丝合缝,而官图底图在同一处是纯水、0 个关键点):
#
#   ① 每张 overlay **独立成层**,既不与底图合成、也不与同组其它层合成。
#      理由:合成就再也答不出"这个点属于哪一层";而且底图关键点会被复制进每一层。
#      独立成层之后,"玩家在哪一层"变成"哪一层的点投中了票",这正是闸门 2 要的。
#   ② **只在「不透明核心」提点**(alpha 二值化后腐蚀 ALPHA_MARGIN 像素)。
#      理由:overlay 是 RGBA,透明处alpha 从 255 渐变到 0,那条硬边会被 FAST 当成
#      特征 —— 那是图层的边界,不是地图上的地物,留着必然造成假匹配。
#   ③ 重采样到 **1 地图单位/像素**(和底图 zoom 0 同尺度),全缓存同一物理尺度。
#      官方 overlay 的原生比例是 0.086~1.047 米/像素,不统一的话描述子的尺度含义
#      每层都不一样。
ALPHA_MIN = 128      # alpha 二值化阈值
ALPHA_MARGIN = 3     # 不透明核心再往里缩几个像素(单位:重采样后的像素)

_FAST = None
_TEB = None


def _det():
    """缓存侧的 detector/descriptor,和 locate.py::_extract 用同一套参数。"""
    global _FAST, _TEB
    if _FAST is None:
        _FAST = cv2.FastFeatureDetector_create(threshold=16, nonmaxSuppression=True)
        _TEB = cv2.xfeatures2d.TEBLID_create(5.0, cv2.xfeatures2d.TEBLID_SIZE_256_BITS)
    return _FAST, _TEB


def _load_tile_row(mid, x, y):
    p = os.path.join(TILES, str(mid), '%d_%d.webp' % (x, y))
    if not _ok(p):
        return None
    im = cv2.imdecode(np.frombuffer(open(p, 'rb').read(), np.uint8), cv2.IMREAD_UNCHANGED)
    if im is None:
        return None
    return im


def _mhy_imread_band(mid, ver, y0, y1, cols):
    """拼出 [y0, y1) 这几行瓦片的图。**不补黑边** —— 边界处直接读邻块的真像素,
       只有整张地图真正的边缘才补(那里本来就没有内容)。"""
    rows = (y1 + 255) // 256 - y0 // 256
    band = None
    for ty in range(y0 // 256, y0 // 256 + rows):
        line = []
        for tx in range(cols):
            t = _load_tile_row(mid, tx, ty)
            if t is None:
                t = np.zeros((256, 256, 4), np.uint8)
            elif t.ndim == 2:
                t = cv2.cvtColor(t, cv2.COLOR_GRAY2BGRA)
            elif t.shape[2] == 3:
                t = cv2.cvtColor(t, cv2.COLOR_BGR2BGRA)
            line.append(t)
        row = np.hstack(line)
        band = row if band is None else np.vstack([band, row])
    # 透明区域是地图外(海/无内容)→ 压到黑底,和查询侧的行为一致
    a = band[:, :, 3:4].astype(np.float32) / 255.0
    rgb = (band[:, :, :3].astype(np.float32) * a).astype(np.uint8)
    top = y0 - (y0 // 256) * 256
    return rgb[top:top + (y1 - y0)]


def _overlay_kp(f, log=None):
    """一张 floor overlay -> (kp[N,2] 米哈游口径, desc[N,32])。
    只保留**不透明核心区**里的关键点(闸门 1 决定②),坐标换算:
        lng = l_x + px * (r_x - l_x) / nw      (nw 是重采样后的宽度)
    """
    ov = f.get('overlay') or {}
    if not ov:
        return None, None
    fn = os.path.basename(ov.get('file') or '')
    if not fn:                      # 有些 floor 只有 overlay 的字段占位、没有真图
        return None, None
    path = os.path.join(FLOORS, fn)
    if not _ok(path):
        return None, None
    im = cv2.imdecode(np.frombuffer(open(path, 'rb').read(), np.uint8), cv2.IMREAD_UNCHANGED)
    if im is None:
        return None, None
    if im.ndim == 2:
        im = cv2.cvtColor(im, cv2.COLOR_GRAY2BGRA)
    elif im.shape[2] == 3:
        im = cv2.cvtColor(im, cv2.COLOR_BGR2BGRA)

    h, w = im.shape[:2]
    lx, ly, rx, ry = float(ov['l_x']), float(ov['l_y']), float(ov['r_x']), float(ov['r_y'])

    # ① 重采样到 1 地图单位/像素
    nw = max(1, int(round(abs(rx - lx))))
    nh = max(1, int(round(abs(ry - ly))))
    interp = cv2.INTER_AREA if (nw < w or nh < h) else cv2.INTER_LINEAR
    rgb = cv2.resize(im[:, :, :3], (nw, nh), interpolation=interp)
    a = cv2.resize(im[:, :, 3], (nw, nh), interpolation=interp)

    # ② 不透明核心掩膜
    m = (a >= ALPHA_MIN).astype(np.uint8)
    if ALPHA_MARGIN > 0:
        k = np.ones((ALPHA_MARGIN * 2 + 1, ALPHA_MARGIN * 2 + 1), np.uint8)
        m = cv2.erode(m, k)
    if int(m.sum()) < 256:
        return None, None

    # ③ 提点。这里的图是**原始 RGB**(不做 alpha 预乘)——
    #    反正只用核心区的点,那里 alpha 已经接近 255,预乘不预乘没区别,
    #    但它保住了对比度(预乘到黑底会让暗部糊掉,FAST 提不出点)。
    gray = cv2.cvtColor(rgb, cv2.COLOR_BGR2GRAY)
    fast, teb = _det()
    ks = fast.detect(gray, None)
    if not ks:
        return None, None
    for kk in ks:
        kk.size, kk.angle, kk.octave, kk.class_id = 7.0, -1.0, 0, -1
    keep = []
    for i, k in enumerate(ks):
        x = int(round(k.pt[0]))
        y = int(round(k.pt[1]))
        if 0 <= x < nw and 0 <= y < nh and m[y, x]:
            keep.append(i)
    if not keep:
        return None, None
    _, d = teb.compute(gray, [ks[i] for i in keep])
    if d is None or len(d) == 0:
        return None, None

    sx = (rx - lx) / nw
    sy = (ry - ly) / nh
    kp = np.array([(lx + ks[i].pt[0] * sx, ly + ks[i].pt[1] * sy) for i in keep], np.float32)
    return kp, d


def build_map(mid, zoom=0, log=print):
    """提一张地图底图的关键点。返回 (kp[N,2] float32 米哈游口径, desc[N,32], n_layers)"""
    cfgs = poimap.maps()
    c = cfgs[int(mid)]
    ox, oy = c['origin']
    w, h = c['total_size']
    n = 2 ** zoom
    W, H = int(w * n), int(h * n)
    cols = int(math.ceil(W / 256.0))
    rows_px = int(math.ceil(H / (BAND * 1.0)))
    fast = cv2.FastFeatureDetector_create(threshold=16, nonmaxSuppression=True)
    teb = cv2.xfeatures2d.TEBLID_create(5.0, cv2.xfeatures2d.TEBLID_SIZE_256_BITS)

    all_kp, all_d = [], []
    t0 = time.time()
    for b in range(rows_px):
        y0 = b * BAND
        y1 = min(H, y0 + BAND)
        ry0 = max(0, y0 - PAD)
        ry1 = min(H, y1 + PAD)
        img = _mhy_imread_band(int(mid), c['map_version'], ry0, ry1, cols)
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        ks = fast.detect(gray, None)
        if not ks:
            continue
        for k in ks:
            k.size, k.angle, k.octave, k.class_id = 7.0, -1.0, 0, -1
        _, d = teb.compute(gray, ks)
        if d is None or len(d) == 0:
            continue
        # 只留「核心行」里的点 —— 相邻带的重叠区由别带负责,天然不重复
        keep = []
        for i, k in enumerate(ks):
            ay = k.pt[1] + ry0
            if y0 <= ay < y1:
                keep.append(i)
        if not keep:
            continue
        kk = np.array([(ks[i].pt[0], ks[i].pt[1] + ry0) for i in keep], np.float32)
        all_kp.append(kk)
        all_d.append(d[keep])
        if (b + 1) % 4 == 0 or b == rows_px - 1:
            got = sum(len(x) for x in all_kp)
            log('  map%-3d 带 %d/%d  %6d 点  %.0fs' % (mid, b + 1, rows_px, got, time.time() - t0))

    if not all_kp:
        return None, None, 0
    kp = np.vstack(all_kp)
    desc = np.vstack(all_d)
    # 全局像素 -> 米哈游原生口径(project(latlng) = (lng+originX, lat+originY))
    kp[:, 0] -= ox * n
    kp[:, 1] -= oy * n
    kp /= n
    return kp.astype(np.float32), desc, 1


def build(map_ids, zoom=0, log=print):
    """建缓存并落盘:底图(阶段 1) + 层图层(阶段 2)。坐标全是米哈游原生口径(零标定)。

    两个数组分工不同,别搞混:
      mhy_layer.npy  槽位号 —— 每张**地图**一个,用于把各图的经纬度推到互不相交的区间
      mhy_floor.npy  层号   —— 底图一层 + 每张 overlay 一层,用于"我在哪一层"投票
    """
    KP = os.path.join(ROOT, 'mhy_kp.npy')
    DS = os.path.join(ROOT, 'mhy_desc.npy')
    LY = os.path.join(ROOT, 'mhy_layer.npy')
    FL = os.path.join(ROOT, 'mhy_floor.npy')
    LJ = os.path.join(ROOT, 'mhy_layers.json')
    FJ = os.path.join(ROOT, 'mhy_floors.json')
    FA = os.path.join(ROOT, 'mhy.faiss')

    kps, descs, slots, floors_id = [], [], [], []
    layers, floorinfo, slot_of = {}, {}, {}

    # ---- 阶段 1:底图 ----
    for i, mid in enumerate(map_ids):
        c = poimap.maps().get(int(mid))
        if not c:
            continue
        kp, d, _ = build_map(mid, zoom, log)
        if kp is None or not len(kp):
            log('  map %s: 没有关键点,跳过' % mid)
            continue
        log('  map %-3s 底图 %7d 点   lng %.0f..%.0f  lat %.0f..%.0f'
            % (mid, len(kp), kp[:, 0].min(), kp[:, 0].max(), kp[:, 1].min(), kp[:, 1].max()))
        slot_of[str(mid)] = i
        kps.append(kp); descs.append(d)
        slots.append(np.full(len(kp), i, np.int16))
        floors_id.append(np.full(len(kp), i, np.int16))       # 底图层的层号 = 槽位号
        layers[str(i)] = {'kind': 'base', 'map_id': int(mid), 'name': c.get('name'),
                          'origin': c['origin'], 'total_size': c['total_size'], 'zoom': zoom}
        floorinfo[str(i)] = {'kind': 'base', 'slot': i, 'map_id': int(mid), 'zoom': zoom,
                             'name': (c.get('name') or '') + '·底图', 'short': '',
                             'n_kp': int(len(kp))}

    if not kps:
        log('没建出任何关键点'); return

    # ---- 阶段 2:层图层(每张 overlay 独立成层) ----
    n_floor_ok = n_floor_bad = 0
    fid = len(map_ids)
    if os.path.exists(FLOORS_JSON):
        j = json.load(open(FLOORS_JSON, encoding='utf-8'))
        todo = [f for f in j['floors']
                if str(f.get('map_id')) in slot_of and (f.get('overlay') or {}).get('file')]
        log('\n  层图层: %d 张待提点(共 %d 条 floor,其余没有图)'
            % (len(todo), len(j['floors'])))
        t_fl = time.time()
        for n, f in enumerate(todo):
            mid = str(f['map_id'])
            try:
                kp, d = _overlay_kp(f)
            except Exception as e:
                log('    层 %s(%s) 提点出错,跳过: %s'
                    % (f.get('floor_name'), f.get('floor_id'), e))
                kp = d = None
            if kp is None or not len(kp):
                n_floor_bad += 1
                continue
            n_floor_ok += 1
            kps.append(kp); descs.append(d)
            slots.append(np.full(len(kp), slot_of[mid], np.int16))
            floors_id.append(np.full(len(kp), fid, np.int16))
            floorinfo[str(fid)] = {
                'kind': 'floor', 'slot': slot_of[mid], 'map_id': int(f['map_id']),
                'group_id': f.get('group_id'), 'floor_id': f.get('floor_id'),
                'name': f.get('floor_name') or '', 'short': f.get('floor_name_short') or '',
                'vspace': f.get('vertical_space'), 'entrance': f.get('entrance'),
                'n_kp': int(len(kp))}
            fid += 1
            if (n + 1) % 20 == 0:
                log('    %d/%d  出点 %d 层  累计 %.0fs'
                    % (n + 1, len(todo), n_floor_ok, time.time() - t_fl))
        log('  层图层出点 %d 层,没点 %d 层' % (n_floor_ok, n_floor_bad))

    KP_ALL = np.vstack(kps); D_ALL = np.vstack(descs)
    L_ALL = np.concatenate(slots); F_ALL = np.concatenate(floors_id)
    np.save(KP, KP_ALL); np.save(DS, D_ALL); np.save(LY, L_ALL); np.save(FL, F_ALL)
    json.dump({'zoom': zoom, 'layers': layers}, open(LJ, 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)
    json.dump({'zoom': zoom, 'floors': floorinfo}, open(FJ, 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)
    log('\n合计 %d 个关键点,描述子 %s' % (len(KP_ALL), D_ALL.shape))
    log('  层数 %d(底图 %d + 楼层 %d)' % (len(floorinfo), len(layers), n_floor_ok))
    log('  -> %s / %s / %s / %s / %s'
        % (os.path.basename(KP), os.path.basename(DS), os.path.basename(LY),
           os.path.basename(FL), os.path.basename(FJ)))

    import faiss
    log('  建 faiss 索引(IndexBinaryHNSW)...')
    t0 = time.time()
    idx = faiss.IndexBinaryHNSW(D_ALL.shape[1] * 8)
    idx.add(np.ascontiguousarray(D_ALL))
    faiss.write_index_binary(idx, FA)
    log('  完成 ntotal=%d, 用时 %.0fs -> %s (%.0f MB)'
        % (idx.ntotal, time.time() - t0, os.path.basename(FA), os.path.getsize(FA) / 1048576))


def stat():
    for d in (TILES, FLOORS):
        if not os.path.isdir(d):
            print('  %-28s (还没有)' % os.path.basename(d))
            continue
        n = sz = 0
        for r, _, fs in os.walk(d):
            for x in fs:
                p = os.path.join(r, x)
                n += 1
                sz += os.path.getsize(p)
        print('  %-28s %6d 个  %8.1f MB' % (os.path.relpath(d, HERE), n, sz / 1048576))
    if os.path.exists(FLOORS_JSON):
        j = json.load(open(FLOORS_JSON, encoding='utf-8'))
        ov = [f for f in j['floors'] if f['overlay']['url']]
        miss = [f for f in ov if not _ok(os.path.join(FLOORS, f['overlay']['file']))]
        print('  floors.json: %d 个 floor, %d 有 overlay, %d 张图缺' % (len(j['floors']), len(ov), len(miss)))


def refresh_maps():
    """强制从线上重拉地图配置。

    poimap.maps() 是「磁盘缓存优先」的,一旦 _mhy_maps.json 落盘就再也不会跟上游 ——
    2026-11 那次游戏更新(map 2 画布 18432 -> 32768,origin 同上变了 7493)就是靠手删
    文件才发现的。所以把这步固化成子命令,更新后先跑它。
    """
    old = {}
    if os.path.exists(poimap.CFG_FILE):
        try:
            old = json.load(open(poimap.CFG_FILE, encoding='utf-8'))
        except Exception:
            old = {}
        os.remove(poimap.CFG_FILE)
    cfg = poimap.maps(force=True)
    print('地图配置: %d 张' % len(cfg))
    for mid in sorted(cfg):
        c = cfg[mid]
        a = old.get(str(mid)) or {}
        if not a:
            tag = '新增'
        else:
            ch = [k for k in ('map_version', 'total_size', 'origin')
                  if a.get(k) != c.get(k)]
            tag = ('变了: ' + ','.join(ch)) if ch else '不变'
        print('  map %-3d %-16s %s  %s'
              % (mid, (c.get('name') or '')[:16], c['map_version'][:8], tag))
        if a and a.get('map_version') != c.get('map_version'):
            print('        %s %s -> %s %s'
                  % (a.get('total_size'), a.get('origin'), c['total_size'], c['origin']))


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'stat'
    argv = sys.argv[2:]

    def opt(name, dv=None):
        i = argv.index('--' + name) if ('--' + name) in argv else -1
        return argv[i + 1] if i >= 0 and i + 1 < len(argv) else dv

    zoom = int(opt('zoom', 0))
    maps = [int(x) for x in str(opt('maps', '2,7,9,34,36,37,40')).split(',')]

    if cmd in ('maps', 'all'):
        refresh_maps()
    if cmd in ('tiles', 'all'):
        download_tiles(maps, zoom)
    if cmd in ('floors', 'all'):
        download_floors()
    if cmd in ('build', 'all'):
        build(maps, zoom)
    if cmd in ('stat', 'all', 'maps', 'tiles', 'floors', 'build'):
        print('\n=== 现状 ===')
        stat()


if __name__ == '__main__':
    main()
