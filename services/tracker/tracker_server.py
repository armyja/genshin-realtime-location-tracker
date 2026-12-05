"""常驻定位服务:一次加载缓存,之后单帧 ~40ms(不含解码)。

接口(默认 0.0.0.0:8789。**跨域只放行地图站**:见下面 CORS_ALLOW —— 只有
act.mihoyo.com / v3.yuanshen.site 的页面能跨域调,别的网页一律不发 CORS 头;
手机 App / curl / node 不带 Origin,本来也不需要 CORS):
  GET  /health                              服务与缓存状态
  GET  /lan                                 本机可用地址(手机端填这个)
  POST /locate      {"path": "C:/xx.png"}   给文件路径定位
                    {"image": "<base64>"}   给图片数据定位
                    {"box": [x0,y0,x1,y1]}  可选,覆盖默认小地图裁剪框
  POST /locate_raw  <原始 JPEG/PNG 字节>     安卓端用这个(整张图=小地图裁剪区)
                    ?box=x0,y0,x1,y1        可选,若发的是整屏截图
                    ?gate=0                 关掉「没玩家箭头就跳过」的闸门
                    ?truth=lng,lat          圆心自校正的真值(点位坐标)
                    ?map_id=34              上面那个真值是**哪张图**的口径(默认 2=提瓦特)
                                            非 2 时按 cache_region 里该图自己的换算反推缓存坐标
                    ?corr=dx,dy             坐标修正量(截图像素,**绝对值**):玩家位置 = 框心 + 它。
                                            只改坐标、不改截图;不传等价于 0
  POST /locate_screen ?box=x0,y0,x1,y1      服务端自己截屏定位(2026-09-28,串流玩法)
                    &out=380                安卓端不开截屏时用:本服务直接截 PC 主屏,
                                            按手机上标定的框裁剪 —— 游戏分辨率与手机
                                            标定时一致的像素直接复用(裁剪/缩放/压缩与
                                            安卓端逐项对齐),后续走 /locate_raw 同一条管线,
                                            返回结构完全相同。其余参数同 /locate_raw。
  GET  /latest                              最近一次定位结果(面板轮询用)
  GET  /watch?on=1&dir=D:/shots             开始监视目录,新截图自动定位
  GET  /watch?on=0                          停止

  另外:/api/** 全部反代到本机 Point API(默认 127.0.0.1:8787),
  这样安卓 App 只需要记住一个地址(本服务),附近点位/标记状态都从这儿走。

用法: python tracker_server.py [port] [bind]     默认 8789 0.0.0.0
"""
import base64
import io
import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np

import locate
import poimap
import imgthumb
import crashlog
import disk

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get('YSWB_TRACKER_PORT', '8789'))
BIND = sys.argv[2] if len(sys.argv) > 2 else '0.0.0.0'
YSMAP = os.environ.get('YSMAP_BASE', 'http://127.0.0.1:8787')
DEFAULT_WATCH = r'C:\Program Files\Netease\GameViewer\Download'

HERE = os.path.dirname(os.path.abspath(__file__))
RECV_DIR = os.path.join(HERE, '_recv')     # 诊断截图只进这里,只留最近 RECV_KEEP 张
RECV_KEEP = 8

# ---- 跨域白名单 -------------------------------------------------------
# 服务监听 0.0.0.0(手机要连,这条不变),但**只有这几个地图站的页面**允许带着
# Origin 跨域调用。不在名单里的 Origin(以及沙箱页的 `Origin: null`)一律
# **一个 CORS 头都不发** —— 浏览器会自己拦下响应,于是随便哪个网页都打不到
# 本机定位服务了(以前是 `Access-Control-Allow-Origin: *`,等于全开)。
#
# 不受影响的调用方(它们根本不带 Origin,不构成跨域):
#   · 安卓悬浮窗 App        · curl          · node 轮询脚本 / e2e
#   · 本机面板(同源)
#
# 下面两个正是浏览器 userscript 的 @match。
# 要临时加站点: set YSWB_CORS_ALLOW=https://a.com,https://b.com
CORS_ALLOW = frozenset(s.strip() for s in os.environ.get(
    'YSWB_CORS_ALLOW',
    'https://act.mihoyo.com,https://v3.yuanshen.site').split(',') if s.strip())

MAX_BODY = 16 * 1024 * 1024          # 单次请求体上限(整屏截图顶多几 MB)
WATCH_BURST = 20                     # 监视目录每轮最多处理几张新截图


def _json_ok(o):
    """NaN/inf -> None。

    Python 的 json.dumps 会把 float('nan') 原样写成 `NaN`,那**不是合法 JSON**,
    安卓端和油猴脚本的 JSON.parse 会直接抛异常 —— 而 mhy 模式下 cache_region
    查不到时返回的就是 NaN(见 locate.mhy_to_v3)。
    allow_nan=False 当兜底:再漏一个就抛,而不是悄悄发出去。"""
    if isinstance(o, float):
        return o if (o == o and o not in (float('inf'), float('-inf'))) else None
    if isinstance(o, dict):
        return {k: _json_ok(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_json_ok(v) for v in o]
    return o

STATE = {'latest': None, 'watch_on': False, 'watch_dir': DEFAULT_WATCH, 'watch_seen': set(),
         'watch_count': 0, 'watch_last': None, 'watch_base': None, 'started': time.time(),
         'req': 0, 'last_src': None,
         'log_api': os.environ.get('YSMAP_LOG_API', '0') == '1'}


def lan_ips():
    out = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith('127.') and ip not in out:
                out.append(ip)
    except Exception:
        pass
    return out


def proxy_workbench(method, path, body=None, ctype=None):
    """把 /api/** 转给本地工作台服务(8787)。安卓 App 只认这一个地址。"""
    req = urllib.request.Request(YSMAP + path, data=body, method=method)
    if ctype:
        req.add_header('Content-Type', ctype)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            out = r.read()
            if STATE.get('log_api'):
                print('[api] %s %s -> %d  %dB' % (method, path, r.status, len(out)), flush=True)
            return r.status, out
    except urllib.error.HTTPError as e:
        if STATE.get('log_api'):
            print('[api] %s %s -> %d(HTTPError)' % (method, path, e.code), flush=True)
        return e.code, e.read()
    except Exception as e:
        print('[api] %s %s -> 工作台不可达: %s' % (method, path, e), flush=True)
        msg = json.dumps({'ok': False, 'error': 'Point API 没开(%s):%s。请先启动 services/point-api/server.mjs'
                          % (YSMAP, e)}, ensure_ascii=False)
        return 502, msg.encode('utf-8')


def finish(r, src):
    if r.get('ok') and r.get('cache_mode') == 'mhy':
        # 自建缓存(YSWB_CACHE_MODE=mhy):坐标本来就是米哈游原生,map_id/pos/area 已经由
        # locate.mhy_where() 精确给出 —— 不走 region_of_cache 的 bbox 猜测,也不套任何标定。
        r['via'] = 'mhy_cache'
        r['area_votes'] = None
        r['area_dist'] = None
        a, b = r.get('a'), r.get('b')
        if a is not None and b is not None and not (a != a or b != b):
            ns = locate.nearest_v3(a, b, locate.REGION_K)
            r['nearest'] = [{'title': t, 'area': ar, 'type': y, 'a': round(av, 1), 'b': round(bv, 1),
                             'dist': round(d, 1)} for t, ar, y, av, bv, d in ns[:5]]
        else:
            r['nearest'] = []
        r['at'] = time.time()
        r['src'] = src
        STATE['latest'] = r
        print('[region] self-built cache -> map %s(%s)  layer=%s  本图坐标 (%s, %s)  层=%s[%s] %.0f%%'
              % (r['map_id'], r.get('area'), r.get('layer'),
                 round(r['pos'][0]), round(r['pos'][1]),
                 r.get('floor_short') or r.get('floor_name') or '-',
                 r.get('floor_kind'), 100 * (r.get('floor_frac') or 0)), flush=True)
        STATE['req'] += 1
        return r
    if r.get('ok'):
        # 先按**缓存坐标**判地区(2026-09-13)。
        # 匹配给的 cache 是原始输出、可信;而 cvAutoTrack 的缓存是按地图分块的,
        # 每块的缩放/旋转都不同 —— 所以必须"先落哪一簇,再用那一簇自己的换算",
        # 不能像以前那样先用提瓦特全局换算换成 v3 再找最近地区(对独立地图必错)。
        creg = None
        try:
            creg = locate.region_of_cache(r['cache'][0], r['cache'][1])
        except Exception as e:
            print('[region] 判缓存簇出错:', e, flush=True)
        if creg:
            a, b = locate.cache_to_v3(r['cache'][0], r['cache'][1], creg)
            r['a'], r['b'] = a, b
            r['area'] = creg['area']
            r['map_id'] = creg['map_id']
            r['area_votes'] = None
            r['area_dist'] = round(creg['dist'], 1)          # 缓存像素
            r['pos'] = locate.v3_to_region_map(a, b, creg)   # 该图自己的原生坐标 [x, y]
            r['via'] = 'cache_cluster'
        else:
            r['via'] = 'global'
        ns = locate.nearest_v3(r['a'], r['b'], locate.REGION_K)
        r['nearest'] = [{'title': t, 'area': a, 'type': y, 'a': round(av, 1), 'b': round(bv, 1),
                         'dist': round(d, 1)} for t, a, y, av, bv, d in ns[:5]]
        if not creg:
            # 没命中任何"独立地图"簇 —— 按老办法(最近 v3 点投票 + 图幅校验),
            # 提瓦特主体就是走这条路。
            reg = locate.region_of(r['a'], r['b'], ns)
            r['area'] = reg['area']
            r['map_id'] = reg['map_id']
            r['area_votes'] = [reg['votes'], reg['k']]
            r['area_dist'] = None if reg['dist'] is None else round(reg['dist'], 1)
            plane = locate.to_region_plane(r['a'], r['b'], reg)
            r['pos'] = plane if plane else r['mhy']
            if reg['switched']:
                print('[region] %s -> map %s  近邻投票 %d/%d  最近 %s 单位  本图坐标 (%s, %s)'
                      % (reg['area'], reg['map_id'], reg['votes'], reg['k'],
                         None if reg['dist'] is None else round(reg['dist']),
                         round(r['pos'][0]), round(r['pos'][1])), flush=True)
            elif reg.get('why'):
                print('[region] %s 但没换图:%s' % (reg['area'], reg['why']), flush=True)
        r['at'] = time.time()
        r['src'] = src
        STATE['latest'] = r
        if creg:
            print('[region] 缓存簇 -> %s / map %s  离该地区最近的点 %.0f 缓存像素  本图坐标 (%s, %s)'
                  % (creg['area'], creg['map_id'], creg['dist'],
                     round(r['pos'][0]), round(r['pos'][1])), flush=True)
    STATE['req'] += 1
    return r


def do_locate(payload):
    t0 = time.time()
    box = tuple(int(v) for v in payload['box']) if payload.get('box') else locate.DEFAULT_BOX
    gate = payload.get('gate')
    gate = locate.ARROW_GATE if gate is None else bool(gate)
    if payload.get('image'):
        raw = base64.b64decode(payload['image'].split(',')[-1])
        img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
        tr = time.time() - t0
        r = locate.locate_image(img, box, tr, gate=gate) if img is not None else {'ok': False, 'why': '图片解码失败'}
    elif payload.get('path'):
        r = locate.locate(payload['path'], box, gate=gate)
    else:
        return {'ok': False, 'why': '需要 path 或 image'}
    r['total_ms'] = round((time.time() - t0) * 1000, 1)
    return finish(r, 'panel')


def _locate_q(q):
    """/locate_raw 与 /locate_screen 共用的 query 解析:box / truth / map_id / gate / corr。
    两边语义一致,只是 box 在 raw 里是**图内**区域、在 screen 里是**屏幕**区域。"""
    box = truth = gate = corr = None
    if q.get('box'):
        try:
            box = tuple(int(float(v)) for v in q['box'][0].split(','))
        except Exception:
            box = None
    truth_map = (q.get('map_id', ['2'])[0] or '2')
    if q.get('truth'):
        try:
            truth = tuple(float(v) for v in q['truth'][0].split(','))
        except Exception:
            truth = None
    if q.get('gate') is not None:
        gate = q['gate'][0] not in ('0', 'false', 'off')
    if q.get('corr'):
        try:
            corr = tuple(float(v) for v in q['corr'][0].split(','))
        except Exception:
            corr = None
    return box, truth, truth_map, gate, corr


def locate_screen(box, out=380, truth=None, truth_map='2', gate=None, corr=None):
    """服务端自己截屏定位(2026-09-28 需求:游戏串流到手机、电脑既跑本服务又开原神,
    安卓端不再截屏)。截 PC 主屏 → 按手机标定的框裁剪 → 等比缩放到 out 宽 → JPEG q88,
    与安卓端 captureAndSend 逐项对齐(clamp/等比/双线性/质量),再走 locate_raw 同一条
    管线,返回结构完全相同。前提:游戏分辨率与手机上标定时一致(串流全屏同分辨率),
    框的像素才直接复用 —— 不一致时框要先在手机上重新标。"""
    try:
        # DPI 感知:不设的话 ImageGrab 在缩放屏上拿到的是**逻辑像素**,
        # 而框是物理像素,裁剪会整体错位。设过再设只是拿个非零返回码,无害。
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    from PIL import Image, ImageGrab
    im = ImageGrab.grab()                              # 主屏全屏
    W, H = im.size
    x0, y0, x1, y1 = (int(v) for v in box)
    # 与安卓端 clamp(c, 0, screenW-16) 同一套语义,屏幕换成 PC 主屏
    x0 = max(0, min(x0, W - 16)); y0 = max(0, min(y0, H - 16))
    cw = max(16, min(x1 - x0, W - x0)); ch = max(16, min(y1 - y0, H - y0))
    crop = im.crop((x0, y0, x0 + cw, y0 + ch))
    outH = max(16, int(ch * out / cw + 0.5))           # Java Math.round 是四舍五入,Python round 是银行家舍入
    small = crop.resize((out, outH), Image.Resampling.BILINEAR)   # createScaledBitmap(..., true) = 双线性
    bos = io.BytesIO()
    small.save(bos, 'JPEG', quality=88)                # Bitmap.compress JPEG, 88
    return locate_raw(bos.getvalue(), None, src='screen', truth=truth,
                      truth_map=truth_map, gate=gate, corr=corr)


def locate_raw(raw, box, src='app', truth=None, truth_map='2', gate=None, corr=None):
    t0 = time.time()
    # 诊断用的截图:只留最近 RECV_KEEP 张,统一放 _recv/(以前是散在根目录且永不删除,
    # 攒了 9442 张 219MB)。last_recv.jpg 是单文件覆盖,留着方便随时看最后一帧。
    try:
        with open(os.path.join(HERE, 'last_recv.jpg'), 'wb') as f:
            f.write(raw)
        STATE['recv_n'] = STATE.get('recv_n', 0) + 1
        if STATE['recv_n'] % 5 == 1:
            os.makedirs(RECV_DIR, exist_ok=True)
            with open(os.path.join(RECV_DIR, 'recv_%06d.jpg' % STATE['recv_n']), 'wb') as f:
                f.write(raw)
            disk.prune_dir(RECV_DIR, keep=RECV_KEEP)
    except Exception:
        pass
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return {'ok': False, 'why': '图片解码失败'}
    tr = time.time() - t0
    if box is None:
        box = (0, 0, img.shape[1], img.shape[0])     # 安卓端已经裁好小地图 -> 整张图就是裁剪区
    if gate is None:
        gate = locate.ARROW_GATE

    # ① 先找小地图正中的玩家箭头。
    #    顺便靠它定通道序:安卓从 MediaProjection 拿到的像素可能是 R/B 反的,
    #    "青色"反了会变成"黄色" —— 哪一边能认出来就用哪一边。
    arrow = locate.find_player_arrow(img, box)
    work, swapped = img, False
    if not arrow.get('found'):
        alt_img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        a2 = locate.find_player_arrow(alt_img, box, near_frac=locate.ARROW_SWAP_NEAR_FRAC,
                                      fill_min=locate.ARROW_SWAP_FILL_MIN)
        if a2.get('found'):
            work, swapped, arrow = alt_img, True, a2

    # ② 没有箭头 = 画面不是游戏(背包/地图/对话/黑屏/加载),直接跳过,不做匹配。
    #    跳过的结果不写进 STATE['latest'],所以网页端的「自动跟随」会保持原位不动。
    if gate and not arrow.get('found'):
        r = {'ok': False, 'skipped': True, 'arrow': arrow, 'box': list(box),
             'why': '小地图中心没有玩家箭头(不在游戏画面?小地图被面板挡住?)—— 已跳过不检测',
             'recv': [img.shape[1], img.shape[0]], 'gate': True}
        print('[skip] 没看到玩家箭头 %s' % arrow.get('why'), flush=True)
        r['total_ms'] = round((time.time() - t0) * 1000, 1)
        return finish(r, src)

    # 坐标修正量(截图像素,绝对值):安卓端把上一次校正的结果原样回传。
    # 只影响坐标计算,**不动截图** —— 裁剪永远只用标定框。传 None/0 等价于不修正。
    cdx, cdy = (float(corr[0]), float(corr[1])) if corr else (0.0, 0.0)
    # 箭头上面已经检过(还得靠它定通道序),原样传进去 —— 否则 locate_image 里
    # 会**无条件再检一遍**,通道交换那条路还要第三遍,纯属白烧。
    best = locate.locate_image(work, box, tr, gate=False, corr_dx=cdx, corr_dy=cdy, arrow=arrow)
    if best.get('ok') and swapped:
        best['swapped'] = True
    if not best.get('ok') or best.get('n_in', 0) < 25:
        other = img if swapped else cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        alt = locate.locate_image(other, box, tr, gate=False, corr_dx=cdx, corr_dy=cdy, arrow=arrow)
        if alt.get('ok') and alt.get('n_in', 0) > best.get('n_in', 0):
            alt['swapped'] = not swapped
            best = alt
    best['arrow'] = arrow
    best['total_ms'] = round((time.time() - t0) * 1000, 1)
    best['recv'] = [img.shape[1], img.shape[0]]
    # (2026-09 删)这里以前会塞一个 best['warn']:"裁剪框太大了…"/"裁剪框太小了…"/
    # "匹配内点偏少…"。没有任何消费方(安卓端不读、油猴脚本不读),只是被安卓端
    # 原样写进 log.txt,每 700ms 刷一行 —— 用户明确要求别再写。
    # 需要判断框大小的话,响应里的 s 就够:ratio = s / 0.1951(PC 参考图框紧贴小地图圆时 s=0.195),
    # ratio 越大说明框相对小地图越大 —— 这个换算留在这里备查,不再生成文案。
    # 圆心/坐标自校正:调用方给了真值 mhy(lng,lat) 时,反解"框心该往哪偏"这个**绝对值**。
    #   玩家位置 = 框心 + corr,所以 corr = px_true - 框心(center_px 是未修正的框心)。
    # 真值是**哪张图**的口径由 truth_map 决定(安卓端把 lastMapId 一起发过来)。
    # 以前一律按提瓦特 map 2 换算,于是旧日之海/霜月点矫正会算出 6000+ 像素的偏移。
    # 2026-09 二次修正:安卓端以前把这个值**累加**进"裁剪框平移量",把坐标误差转嫁到了截图上 ——
    #   偏移一旦过大,clamp 把框钉在屏幕角上动不了,而"还差多少"帧帧相同又被继续累加,
    #   于是越点越偏、上传图恒从 (0,0) 截。改成绝对值 + 坐标侧修正后这条路径不存在了
    #   (坐标校正按地图口径处理,见后续维护记录)。
    if truth and best.get('ok') and best.get('fit'):
        try:
            s, dx, dy = best['fit']
            cx, cy = best['center_px']                 # 未修正的框心
            c_true = locate.map_to_cache(truth[0], truth[1], truth_map)
            if c_true is None:
                raise ValueError('map %s 没有坐标换算(cache_region 里查不到)' % truth_map)
            px_true = ((c_true[0] - dx) / s, (c_true[1] - dy) / s)
            off = (px_true[0] - cx, px_true[1] - cy)
            best['offset_px'] = [round(off[0], 2), round(off[1], 2)]
            best['truth'] = list(truth)
            best['truth_map'] = str(truth_map)
            best['tracked'] = [best['mhy'][0], best['mhy'][1]]
            print('[truth] 真值 map%s %s 追踪 %s  -> 坐标修正量 (%.1f, %.1f) 截图像素(绝对值)'
                  % (truth_map, list(truth), best['tracked'], off[0], off[1]), flush=True)
        except Exception as e:
            best['offset_err'] = str(e)
    return finish(best, src)


def watcher():
    """轮询监视目录,新出现的 .png 自动定位(游戏客户端截图键 -> 立刻出坐标)。

    2026-09-23 改的两处:
      · 原来只看 `files[:3]`(最新三张):一旦有更新的图冒出来,中间那张就被挤出
        窗口、**再也轮不到**,静默漏掉。改成按 mtime 升序处理所有没看过的,
        每轮最多 WATCH_BURST 张(截图连按也不会一次堆爆)。
      · `watch_seen` 只增不减,和 disk.py 要治的是同一类问题 —— 按当前目录清单裁一下。
    """
    while True:
        if not STATE['watch_on']:
            time.sleep(0.5)
            continue
        d = STATE['watch_dir']
        try:
            files = [os.path.join(d, f) for f in os.listdir(d) if f.lower().endswith('.png')]
            seen = STATE['watch_seen']
            if STATE['watch_base'] != d:
                # 首轮(或换目录):把**已有的**图全标成已见当基线,
                # 免得把目录里躺着的陈年截图挨个定位一遍。
                seen.clear()
                seen.update(files)
                STATE['watch_base'] = d
                STATE['watch_last'] = None
                print('[watch] 基线 %d 张,开始监视 %s' % (len(files), d), flush=True)
            elif len(seen) > 4096:
                seen &= set(files)                    # 目录里的图被清过,把已删的裁掉
            new = sorted((p for p in files if p not in seen),
                         key=lambda p: os.path.getmtime(p))
            for p in new[:WATCH_BURST]:
                seen.add(p)
                STATE['watch_last'] = p
                r = do_locate({'path': p})
                STATE['watch_count'] += 1
                print('[watch] %s -> %s' % (os.path.basename(p),
                                            ('v3 a=%.1f b=%.1f' % (r['a'], r['b'])) if r.get('ok') else r.get('why')),
                      flush=True)
        except Exception as e:
            print('[watch] 出错:', e, flush=True)
        time.sleep(0.4)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _cors(self):
        """只有白名单 Origin 才回显 CORS 头;其余(含不带 Origin)**一个都不发**。"""
        o = self.headers.get('Origin')
        if o not in CORS_ALLOW:
            return
        self.send_header('Access-Control-Allow-Origin', o)
        self.send_header('Vary', 'Origin')            # 响应随 Origin 变,必须声明
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')

    def _send(self, obj, code=200):
        body = json.dumps(_json_ok(obj), ensure_ascii=False, allow_nan=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _send_raw(self, body, code=200, ctype='application/json; charset=utf-8'):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _proxy(self, method, body=None, ctype=None):
        code, out = proxy_workbench(method, self.path, body, ctype)
        return self._send_raw(out, code)

    def log_message(self, *a):
        pass

    def handle_error(self, request, client_address):
        # 手机端切前后台/重装 App 时会主动断连,这是常态,别把 traceback 刷满屏
        et = sys.exc_info()[0]
        if et in (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, TimeoutError):
            return
        super().handle_error(request, client_address)

    def do_OPTIONS(self):
        # 预检:白名单外的站点直接 403(且不带 CORS 头),浏览器会判定预检失败
        if self.headers.get('Origin') and self.headers.get('Origin') not in CORS_ALLOW:
            return self._send({'ok': False, 'error': 'origin 不在白名单: %s' % self.headers.get('Origin')}, 403)
        return self._send({'ok': True})

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path.startswith('/api/'):
            return self._proxy('GET')
        if u.path == '/crash':        # 备用:GET 也能看有没有收到过
            return self._send({'ok': True, 'dir': crashlog.CRASH_DIR})
        if u.path == '/health':
            c = locate.load()
            return self._send({'ok': True, 'keypoints': int(len(c['kp'])), 'index_ntotal': int(c['index'].ntotal),
                               'load_s': round(c['load_s'], 2), 'port': PORT, 'bind': BIND,
                               'lan': ['http://%s:%d' % (ip, PORT) for ip in lan_ips()],
                               'watch_on': STATE['watch_on'], 'watch_dir': STATE['watch_dir'],
                               'watch_count': STATE['watch_count'], 'requests': STATE['req'],
                               'latest': STATE['latest'],
                               'uptime_s': round(time.time() - STATE['started'], 1)})
        if u.path == '/lan':
            return self._send({'ok': True, 'lan': ['http://%s:%d' % (ip, PORT) for ip in lan_ips()], 'port': PORT})
        if u.path == '/latest':
            return self._send({'ok': bool(STATE['latest']), 'latest': STATE['latest']})
        if u.path == '/img':
            # 官方详情配图的缩略图代理(见 imgthumb.py)。
            #   ?u=<原图 URL>&w=800
            # 动图只取第一帧、缩到 w 宽、转 JPEG —— 卡片里 29MB 的 GIF 变成几十 KB。
            # 手机上要看「动图」时还是直接下原图,不走这里。
            try:
                src = q.get('u', [''])[0]
                if not src:
                    return self._send({'ok': False, 'error': '缺少 ?u='}, 400)
                if not imgthumb.allowed(src):
                    return self._send({'ok': False, 'error': '只允许米哈游的图片域名'}, 403)
                w = int(float(q.get('w', ['800'])[0]))
                data = imgthumb.thumb(src, w)
                self.send_response(200)
                self.send_header('Content-Type', 'image/jpeg')
                self.send_header('Content-Length', str(len(data)))
                self._cors()
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.end_headers()
                self.wfile.write(data)
                if STATE.get('log_api'):
                    print('[img] w=%d -> %dKB  %s' % (w, len(data) // 1024,
                                                      src.rsplit('/', 1)[-1][:36]), flush=True)
            except Exception as e:
                return self._send({'ok': False, 'error': '取图失败:%s' % e}, 502)
            return
        if u.path == '/poi_map':
            # 给某个坐标渲染一张俯视圆形小地图(拼米哈游官方瓦片,见 poimap.py)
            #   ?lat=&lng=   米哈游统一口径(和 /api/nearby 一样,推荐)
            #   ?a=&b=       旧的 v3 坐标,内部换算成 lat/lng
            #   ?r=150       半径(和列表距离同一个单位)  ?size=420  输出边长
            #   ?map_id=2    地图 id(2=提瓦特, 7=渊下宫, 9=层岩巨渊地下)
            #   ?pts=lat,lng,state;...   顺带把附近点位画上去
            #   ?me=lat,lng  角色当前位置 -> 圆心是"选中的那个点",所以单独画一个标记;
            #                超出 r 就贴圆边内侧,只表示方向(见 poimap._draw_me)
            try:
                if q.get('lat') and q.get('lng'):
                    lat = float(q['lat'][0])
                    lng = float(q['lng'][0])
                else:
                    lat, lng = poimap.v3_to_mhy(float(q.get('a', ['0'])[0]), float(q.get('b', ['0'])[0]))
                r = float(q.get('r', ['150'])[0])
                # 半径无上限 = 内存炸弹:win = 2*radius*native 决定下面拼图的边长,
                # 传个 r=1e7 就是几十 GB 的 np.zeros(见 poimap.mhy_render 的兜底)。
                # size 本来就 clamp 了 80..900,这里补齐 r。
                r = max(10.0, min(r, 3000.0))
                size = max(80, min(int(float(q.get('size', ['420'])[0])), 900))
                map_id = int(float(q.get('map_id', ['2'])[0]))
                pts = []
                if q.get('pts'):
                    for one in q['pts'][0].split(';'):
                        f = one.split(',')
                        if len(f) >= 2:
                            try:
                                pts.append((float(f[0]), float(f[1]), f[2] if len(f) > 2 else 'none'))
                            except ValueError:
                                pass
                me = None
                if q.get('me'):
                    f = q['me'][0].split(',')
                    if len(f) >= 2:
                        try:
                            me = (float(f[0]), float(f[1]))
                        except ValueError:
                            me = None
                data, meta = poimap.render(lat, lng, r, size, pts[:60],
                                           q.get('mode', ['auto'])[0], map_id, me)
                if data is None:
                    return self._send({'ok': False, 'error': '瓦片一张都没取到(没网?)', **meta}, 502)
                self.send_response(200)
                self.send_header('Content-Type', poimap.MIME)
                self.send_header('Content-Length', str(len(data)))
                self._cors()
                self.send_header('Cache-Control', 'public, max-age=600')
                self.end_headers()
                self.wfile.write(data)
                if STATE.get('log_api'):
                    print('[poi_map] lat=%.0f lng=%.0f r=%.0f -> %s z=%s %d 块(缺%d), %dKB' % (
                        lat, lng, r, meta.get('mode'), meta.get('z'), meta.get('tiles', meta.get('got', 0)),
                        meta.get('miss', 0), len(data) // 1024), flush=True)
            except Exception as e:
                return self._send({'ok': False, 'error': '渲染失败:%s' % e}, 500)
            return
        if u.path == '/watch':
            if q.get('dir'):
                STATE['watch_dir'] = q['dir'][0]
                STATE['watch_seen'] = set()
                STATE['watch_last'] = None
                STATE['watch_base'] = None          # 让 watcher 重新取基线
            if q.get('on') is not None:
                STATE['watch_on'] = q['on'][0] not in ('0', 'false', 'off')
            return self._send({'ok': True, 'on': STATE['watch_on'], 'dir': STATE['watch_dir']})
        return self._send({'ok': False, 'error': '未知接口 GET %s' % u.path}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        n = int(self.headers.get('Content-Length') or 0)
        if n > MAX_BODY:
            # 不读 body 直接断开:留着这条连接的话,没消费掉的字节会被当成下一个请求
            self.close_connection = True
            return self._send({'ok': False, 'error': 'body 过大(%d > %d)' % (n, MAX_BODY)}, 413)
        raw = self.rfile.read(n) if n else b''
        if u.path.startswith('/api/'):
            return self._proxy('POST', raw, self.headers.get('Content-Type'))
        if u.path == '/crash':
            # 安卓端闪退时把堆栈 POST 到这里(见 crashlog.py)。手机和电脑本来就同一个局域网,
            # App 的定位走的就是这条路,所以这条一定通。
            try:
                txt = raw.decode('utf-8', 'replace')
                p = crashlog.save(txt, q.get('tag', ['app'])[0])
                print('\n' + '=' * 70, flush=True)
                print('[崩溃] 已存到 %s' % p, flush=True)
                print(txt, flush=True)
                print('=' * 70 + '\n', flush=True)
                return self._send({'ok': True, 'saved': os.path.basename(p)})
            except Exception as e:
                return self._send({'ok': False, 'error': str(e)}, 500)
        if u.path.startswith('/locate_screen'):
            # 服务端自己截屏(串流玩法):手机不开截屏,由这边按手机标定的框截 PC 主屏。
            box, truth, truth_map, gate, corr = _locate_q(q)
            if not box or len(box) != 4:
                return self._send({'ok': False, 'why': '缺 box=x0,y0,x1,y1(手机标定框,屏幕像素)'}, 400)
            try:
                out = int(q.get('out', ['380'])[0])
            except Exception:
                out = 380
            try:
                return self._send(locate_screen(box, out=out, truth=truth, truth_map=truth_map,
                                                gate=gate, corr=corr))
            except Exception as e:
                return self._send({'ok': False, 'why': '截屏失败: %s' % e}, 500)
        if u.path.startswith('/locate_raw'):
            box, truth, truth_map, gate, corr = _locate_q(q)
            if not raw:
                return self._send({'ok': False, 'why': '空图片'}, 400)
            return self._send(locate_raw(raw, box, truth=truth, truth_map=truth_map,
                                         gate=gate, corr=corr))
        try:
            payload = json.loads(raw.decode('utf-8') or '{}')
        except Exception as e:
            return self._send({'ok': False, 'error': 'bad json: %s' % e}, 400)
        if u.path.startswith('/locate'):
            return self._send(do_locate(payload))
        return self._send({'ok': False, 'error': '未知接口 POST %s' % u.path}, 404)


if __name__ == '__main__':
    t0 = time.time()
    c = locate.load()
    print('缓存已加载: %d 关键点, faiss ntotal=%d, 用 %.2fs' % (len(c['kp']), c['index'].ntotal, time.time() - t0))
    threading.Thread(target=watcher, daemon=True).start()
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    print('定位服务已启动,监听 %s:%d' % (BIND, PORT))
    for ip in lan_ips():
        print('   手机端填: http://%s:%d' % (ip, PORT))
    print('缓存模式: %s (%s)' % (locate.MODE, '自建·米哈游原生·零标定' if locate.MODE == 'mhy'
                                 else 'cvAutoTrack 缓存'), flush=True)
    print('   本机面板: http://127.0.0.1:%d   (GET /health, POST /locate, POST /locate_raw, GET /latest)' % PORT, flush=True)
    srv.serve_forever()
