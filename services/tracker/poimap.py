# -*- coding: utf-8 -*-
"""给某个坐标渲染一张「俯视圆形小地图」——直接拼米哈游官方地图的瓦片。

== 为什么换成米哈游的瓦片 ==
之前用 yuanshen.site(v3) 的瓦片,锚点是从一个地区反解出来的,换个地区就不对 ——
v3 是按地区分层放图的,根本没有全局瓦片公式(拼出来会把陆地画成海)。
米哈游官方大地图是**标准全局瓦片金字塔**,从站点 JS 里挖出了完整坐标定义:

  瓦片 URL   {tileBase}{mapId}/{map_version}/{x}_{y}_{N|P}{abs(z)}.webp
              tileBase = https://act-webstatic.mihoyo.com/ys-map-op/map/
              N* = 负 zoom,P* = 正 zoom
  坐标系     project(latlng) -> Point(lng + originX, lat + originY)
             unproject(p)    -> LatLng(p.y - originY, p.x - originX)
             (CRS.Simple + Transformation(1,0,1,0),所以 zoom z 时世界像素 = 上式 * 2^z)
  地图配置   GET /v1/map/list  ->  data.all_map_list[].detail_v2
             map 2(提瓦特): total_size=[36864,32768] origin=[24207,16411]
                           (2026-11 更新前是 18432 / 24206,8918)
                            min_zoom=-3 max_zoom=0

  => zoom 0 是原生最细,1 个地图单位 = 1 像素。整张图 18x9 块瓦片一块不缺。

输入用的是**米哈游统一口径**(lat_m/lng_m,和 /api/nearby 一致),
  注意 +lat = 南、+lng = 东,所以屏幕上 y 随 lat 增大而向下。
"""
import io
import json
import math
import os
import ssl
import threading
import time
import urllib.error
import urllib.request

import cv2
import numpy as np

import disk

TILE_BASE = 'https://act-webstatic.mihoyo.com/ys-map-op/map/'
MAP_LIST = 'https://api-takumi.mihoyo.com/common/map_user/ys_obc/v1/map/list?app_sn=ys_obc&lang=zh-cn'
UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://act.mihoyo.com/'}
HERE = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(HERE, '_mhytiles')
CACHE_MAX = 60 * 1024 * 1024          # 瓦片缓存上限(以前只写不删)
_prune_n = [0]
CFG_FILE = os.path.join(HERE, '_mhy_maps.json')
TILE = 256
# Serial requests reduce load on the map source. The interval is configurable
# upward, but cannot be lowered below the conservative local default.
REQUEST_INTERVAL_SECONDS = max(0.5, float(os.environ.get('YSWB_REQUEST_INTERVAL_SECONDS', '0.5')))
_request_lock = threading.Lock()
_last_request_at = 0.0
# 输出编码。/poi_map 返回的就是这个 MIME
MIME = 'image/webp'
WEBP_QUALITY = 90

# 拉不到 /v1/map/list 时的兜底(2026-11-05 重抓)
# ⚠ 这只是一份快照,**不会自己跟上游更新**:游戏大版本更新后要跑
#   `python mhycache.py maps` 强制刷新 _mhy_maps.json,并同步改这里。
FALLBACK = {
    2: {'map_version': 'bd70cde160dbd523926208d9fa8961a1', 'total_size': [36864, 32768],
        'origin': [24207, 16411], 'min_zoom': -3, 'max_zoom': 0, 'name': '提瓦特大地图'},
    7: {'map_version': '2d0a83cf40ca8f5a2ef0b1a5199fc407', 'total_size': [4096, 4096],
        'origin': [1849, 1779], 'min_zoom': -4, 'max_zoom': 0, 'name': '渊下宫'},
    9: {'map_version': '96733f1194aed673f3cdafee4f56b2d2', 'total_size': [4096, 4096],
        'origin': [2016, 1956], 'min_zoom': -4, 'max_zoom': 0, 'name': '层岩巨渊·地下矿区'},
}


class AcquisitionStoppedError(RuntimeError):
    """Raised when a data source explicitly denies or rate-limits a request."""


def _http(url, timeout=20):
    global _last_request_at
    # python.org 的 macOS Python 未必有自己的 CA 文件。沿用系统信任链。
    ca = "/etc/ssl/cert.pem"
    context = None
    if not ssl.get_default_verify_paths().cafile and os.path.isfile(ca):
        context = ssl.create_default_context(cafile=ca)
    with _request_lock:
        wait = REQUEST_INTERVAL_SECONDS - (time.monotonic() - _last_request_at)
        if wait > 0:
            time.sleep(wait)
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA),
                                        timeout=timeout, context=context) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 429):
                raise AcquisitionStoppedError(
                    'map source returned HTTP %d; stopped without retry' % exc.code
                ) from exc
            raise
        finally:
            _last_request_at = time.monotonic()


_cfgs = None
_cfg_lock = threading.Lock()


def maps(force=False):
    """地图配置(带磁盘缓存);拉不到就用兜底"""
    global _cfgs
    with _cfg_lock:
        if _cfgs is not None and not force:
            return _cfgs
        cfg = {}
        if not force and os.path.exists(CFG_FILE):
            try:
                cfg = {int(k): v for k, v in json.load(open(CFG_FILE, 'r', encoding='utf-8')).items()}
            except Exception:
                cfg = {}
        if not cfg:
            try:
                j = json.loads(_http(MAP_LIST).decode('utf-8'))
                for m in j['data']['all_map_list']:
                    d = m.get('detail_v2') or {}
                    if not d.get('map_version'):
                        continue                      # node_type=1 只是目录节点
                    cfg[int(m['id'])] = {
                        'map_version': d['map_version'], 'total_size': d['total_size'],
                        'origin': d['origin'], 'min_zoom': d.get('min_zoom', -3),
                        'max_zoom': d.get('max_zoom', 0), 'name': m.get('name', ''),
                    }
                if cfg:
                    json.dump({str(k): v for k, v in cfg.items()},
                              open(CFG_FILE, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
            except AcquisitionStoppedError:
                raise
            except Exception:
                cfg = {}
        if not cfg:
            cfg = dict(FALLBACK)
        # 合并兜底,保证 2/7/9 一定在
        for k, v in FALLBACK.items():
            cfg.setdefault(k, v)
        _cfgs = cfg
        return _cfgs


_mem = {}
_lock = threading.Lock()


def _tile(map_id, ver, z, x, y):
    """取一块瓦片(BGR),带内存 + 磁盘缓存;取不到返回 None"""
    key = (map_id, z, x, y)
    with _lock:
        if key in _mem:
            return _mem[key]
    path = os.path.join(CACHE_DIR, '%d_%s_%d_%d_%d.webp' % (map_id, ver[:8], z, x, y))
    raw = None
    if os.path.exists(path):
        try:
            raw = open(path, 'rb').read()
        except Exception:
            raw = None
    if raw is None:
        zz = ('N' if z < 0 else 'P') + str(abs(z))
        url = '%s%d/%s/%d_%d_%s.webp' % (TILE_BASE, map_id, ver, x, y, zz)
        try:
            raw = _http(url)
            os.makedirs(CACHE_DIR, exist_ok=True)
            with open(path, 'wb') as f:
                f.write(raw)
            disk.prune_every(_prune_n, 60, CACHE_DIR, max_bytes=CACHE_MAX)
        except AcquisitionStoppedError:
            raise
        except Exception:
            return None
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_UNCHANGED)
    if img is None:
        return None
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    elif img.shape[2] == 4:
        # 有透明通道:先压在深色底上(地图边缘是透明的)
        a = img[:, :, 3:4].astype(np.float32) / 255.0
        bg = np.zeros_like(img[:, :, :3])
        img = (img[:, :, :3] * a + bg * (1 - a)).astype(np.uint8)
    with _lock:
        if len(_mem) > 600:
            _mem.clear()
        _mem[key] = img
    return img


def _marker(img, cx, cy, color, r=9, ring=True):
    """深色外边和白边让标点在明暗地形上都能读清。"""
    cv2.circle(img, (cx, cy), r + 4, (22, 24, 30, 255), -1, cv2.LINE_AA)
    cv2.circle(img, (cx, cy), r + 2, (255, 255, 255, 255), -1, cv2.LINE_AA)
    cv2.circle(img, (cx, cy), r, (*color, 255), -1, cv2.LINE_AA)
    if ring:
        cv2.circle(img, (cx, cy), r + 9, (*color, 255), 3, cv2.LINE_AA)


# 圆心是**当前选中的点位**,这里画的是**角色自己**在哪儿。
# 米哈游统一口径里 +lng 向东、+lat 向南,所以 dx 直接加、dy 直接加。
ME_COLOR = (255, 0, 255)      # BGR:品红。红=目标、橙=进行中、绿=已完成、灰/白=其它,都不会撞


def _draw_me(img, C, size, scale, lat, lng, me):
    """把角色当前位置画到圆里。超出半径就贴到**圆边内侧**,只表示方向。
    贴边时画成空心圈(而不是实心点)—— 免得被当成"边上真有个点"。"""
    if not me:
        return None
    dx = (me[1] - lng) * scale
    dy = (me[0] - lat) * scale
    d = math.hypot(dx, dy)
    lim = C - 14                       # 白圈 2px + 标记本身半径,留够余量别被裁掉
    clamped = d > lim
    if clamped and d > 0:
        k = lim / d
        dx, dy = dx * k, dy * k
    px, py = int(round(C + dx)), int(round(C + dy))
    if clamped:
        cv2.circle(img, (px, py), 8, (255, 255, 255, 255), -1, cv2.LINE_AA)
        cv2.circle(img, (px, py), 6, (*ME_COLOR, 255), 3, cv2.LINE_AA)
    else:
        r = max(7, round(size * 0.023))
        diamond = np.array([(px, py - r), (px + r, py), (px, py + r), (px - r, py)])
        cv2.fillConvexPoly(img, diamond, (*ME_COLOR, 255), cv2.LINE_AA)
        cv2.polylines(img, [diamond], True, (255, 255, 255, 255), 3, cv2.LINE_AA)
    return {'px': px, 'py': py, 'clamped': clamped,
            'dist': round(math.hypot(me[0] - lat, me[1] - lng), 1)}


def _circle_mask(img, size):
    mask = np.zeros((size, size), np.uint8)
    cv2.circle(mask, (size // 2, size // 2), size // 2 - 2, 255, -1, cv2.LINE_AA)
    img[:, :, 3] = mask
    return img


def _rings(canvas, size, radius, scale_px_per_unit):
    """只保留一个指北的 N。

    距离环 / 四向刻度 / 环上的数字**全部去掉** —— 手机上那几圈白环盖住地形又看不懂。
    圆形的图 + 中间的标点(以及附近点位的白点)就够了。
    """
    C = size // 2
    cv2.putText(canvas, 'N', (C - 8, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0, 170), 4, cv2.LINE_AA)
    cv2.putText(canvas, 'N', (C - 8, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255, 240), 2, cv2.LINE_AA)
    return canvas


def mhy_render(lat, lng, radius=150.0, size=420, points=None, map_id=2, me=None):
    """从米哈游官方瓦片拼一张 size×size 的圆形俯视图。
       lat/lng = 米哈游统一口径;radius 同单位;points=[(lat,lng,state)]
       me=(lat,lng) = 角色当前位置,超出半径时贴圆边内侧只表示方向"""
    cfg = maps().get(int(map_id))
    if not cfg:
        return None, {'error': '没有地图 %s 的配置' % map_id}
    ox, oy = cfg['origin']
    zmax, zmin = cfg['max_zoom'], cfg['min_zoom']
    scale = (size / 2.0) / float(radius)              # 成品图:像素 / 地图单位
    z = int(math.floor(math.log2(scale))) if scale > 0 else zmax
    z = max(zmin, min(zmax, z))
    native = 2.0 ** z                                 # 瓦片层:像素 / 地图单位
    # 要取的原生窗口 = 2*radius 个地图单位 = 2*radius*native 像素,再缩放到 size。
    # (之前这里写成 size*native/scale 的倒数了,结果视野比标称半径大 post 倍、点位全画偏。)
    win = 2.0 * radius * native

    cx, cy = (lng + ox) * native, (lat + oy) * native  # 目标在该 zoom 的世界像素
    left, top = cx - win / 2.0, cy - win / 2.0
    x0, x1 = int(math.floor(left / TILE)), int(math.floor((left + win) / TILE))
    y0, y1 = int(math.floor(top / TILE)), int(math.floor((top + win) / TILE))
    bw, bh = (x1 - x0 + 1) * TILE, (y1 - y0 + 1) * TILE
    # 兜底闸门:bw/bh 直接决定下面 np.zeros 的边长。radius 没上限时
    # (z 被 clamp 到 min_zoom,native 不跟着变小,win 照样 = 2*radius*native)
    # 传个 r=1e7 就是几十 GB 的分配 —— 进程直接被 OOM 干掉。
    # HTTP 层也 clamp 了 r(tracker_server /poi_map),这里是第二道。
    if bw > 8192 or bh > 8192:
        return None, {'z': z, 'error': '视野 %dx%d 超上限(半径 %.0f 太大)' % (bw, bh, radius)}
    big = np.zeros((bh, bw, 3), np.uint8)
    got = miss = 0
    # Missing tiles are fetched one at a time and then persistently cached.
    coords = [(tx, ty) for ty in range(y0, y1 + 1) for tx in range(x0, x1 + 1)]
    tiles = {}
    if coords:
        for tx, ty in coords:
            tiles[(tx, ty)] = _tile(int(map_id), cfg['map_version'], z, tx, ty)
    for (tx, ty) in coords:
        t = tiles.get((tx, ty))
        if t is None:
            miss += 1
            continue
        got += 1
        px, py = (tx - x0) * TILE, (ty - y0) * TILE
        big[py:py + TILE, px:px + TILE] = t
    if got == 0:
        return None, {'z': z, 'got': 0, 'miss': miss}

    # 从拼好的大图里精确裁出目标窗口,再缩到 size
    lx, ly = cx - x0 * TILE, cy - y0 * TILE
    cw = max(2, int(round(win)))
    src = cv2.getRectSubPix(big, (cw, cw), (lx, ly))
    interp = cv2.INTER_AREA if win > size else cv2.INTER_LANCZOS4
    canvas = cv2.resize(src, (size, size), interpolation=interp)
    # 官方地形瓦片偏灰,手机上看对比度不够 —— 稍微提一点饱和度和对比度
    hsv = cv2.cvtColor(canvas, cv2.COLOR_BGR2HSV).astype(np.float32)
    hsv[:, :, 1] = np.clip(hsv[:, :, 1] * 1.28, 0, 255)
    hsv[:, :, 2] = np.clip((hsv[:, :, 2] - 128) * 1.08 + 132, 0, 255)
    canvas = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2BGR)

    out = np.zeros((size, size, 4), np.uint8)
    out[:, :, :3] = canvas
    out[:, :, 3] = 255
    out = _rings(out, size, radius, scale)

    C = size // 2
    for p in (points or []):
        plat, plng = p[0], p[1]
        st = p[2] if len(p) > 2 else 'none'
        px = int(round(C + (plng - lng) * scale))
        py = int(round(C + (plat - lat) * scale))
        if not (8 <= px < size - 8 and 8 <= py < size - 8):
            continue
        col = {'doing': (0, 165, 255), 'done': (104, 160, 31)}.get(st, (215, 215, 215))
        _marker(out, px, py, col, r=max(5, round(size * 0.021)), ring=False)
    _marker(out, C, C, (40, 40, 235), r=max(8, round(size * 0.028)))
    me_info = _draw_me(out, C, size, scale, lat, lng, me)
    _circle_mask(out, size)
    cv2.circle(out, (C, C), C - 2, (255, 255, 255, 200), 2, cv2.LINE_AA)
    meta = {'mode': 'terrain', 'z': z, 'tiles': got, 'miss': miss,
            'px_per_unit': round(scale, 3), 'win_px': int(win),
            'map_id': int(map_id), 'version': cfg['map_version'][:8]}
    if me_info:
        meta['me'] = me_info
    return out, meta


def radar(lat, lng, radius=150.0, size=420, points=None, me=None):
    """拼不到瓦片时的兜底:正北朝上、带距离环、把附近点位按方位画出来。
       方位和距离是准的,但没有地形。"""
    canvas = np.zeros((size, size, 4), np.uint8)
    canvas[:, :, :3] = (46, 34, 26)
    canvas[:, :, 3] = 255
    C = size // 2
    scale = (size / 2.0) / float(radius)
    canvas = _rings(canvas, size, radius, scale)
    cv2.putText(canvas, 'no terrain tile', (8, size - 10), cv2.FONT_HERSHEY_SIMPLEX,
                0.36, (175, 158, 140), 1, cv2.LINE_AA)
    for p in (points or []):
        plat, plng, st = p[0], p[1], (p[2] if len(p) > 2 else 'none')
        px = int(round(C + (plng - lng) * scale))
        py = int(round(C + (plat - lat) * scale))
        d = math.hypot(px - C, py - C)
        if d > C - 10 or d < 8:
            continue
        col = {'doing': (0, 165, 255), 'done': (104, 160, 31)}.get(st, (200, 205, 215))
        _marker(canvas, px, py, col, r=max(5, round(size * 0.021)), ring=False)
    _marker(canvas, C, C, (40, 40, 235), r=max(8, round(size * 0.028)))
    _draw_me(canvas, C, size, scale, lat, lng, me)
    cv2.circle(canvas, (C, C), C - 2, (150, 170, 200), 2, cv2.LINE_AA)
    return canvas, {'mode': 'radar', 'radius': radius, 'size': size}


def encode(img):
    """把渲染结果编码成 WebP(2026-09 从 PNG 换过来)。

    420×420 的俯视图 PNG 要 **~290 KB**,同一张图 WebP q90 只要 **~28 KB**(10 倍),
    而且**保留 alpha**(那个圆形遮罩)。手机上 BitmapFactory 从 API 14 就能解 WebP,
    浏览器也都支持,所以调用方一行都不用改 —— 只是 Content-Type 要跟着换成 image/webp。
    无损 WebP 是 134 KB,不值得为这点画质多传 100 KB。
    """
    ok, buf = cv2.imencode('.webp', img, [cv2.IMWRITE_WEBP_QUALITY, WEBP_QUALITY])
    return buf.tobytes() if ok else None


def render(lat, lng, radius=150.0, size=420, points=None, mode='auto', map_id=2, me=None):
    """渲染 + 编码。返回 (bytes, meta);bytes 是 WebP,见 MIME。"""
    if mode == 'radar':
        img, meta = radar(lat, lng, radius, size, points, me)
        return encode(img), meta
    img, meta = mhy_render(lat, lng, radius, size, points, map_id, me)
    if img is None:
        tried = dict(meta)
        img, meta = radar(lat, lng, radius, size, points, me)
        meta['tile_try'] = tried
    return encode(img), meta


# v3 坐标 -> 米哈游统一口径(相似变换,lng = k*a + c,lat = k*b + d)
V3_K = 0.7496743260476404
V3_CLAT = 2938.704591228009
V3_CLNG = -1145.8587890335093


def v3_to_mhy(a, b):
    return V3_K * b + V3_CLAT, V3_K * a + V3_CLNG


if __name__ == '__main__':
    import sys
    lat = float(sys.argv[1]) if len(sys.argv) > 1 else -277.5
    lng = float(sys.argv[2]) if len(sys.argv) > 2 else 744.3
    r = float(sys.argv[3]) if len(sys.argv) > 3 else 150.0
    t0 = time.time()
    data, meta = render(lat, lng, r, 420)
    print('渲染结果:', meta, '用时 %.1fs' % (time.time() - t0))
    if data:
        out = os.path.join(HERE, 'poi_map_test.webp')
        open(out, 'wb').write(data)
        print('已写出', out, len(data) // 1024, 'KB')
