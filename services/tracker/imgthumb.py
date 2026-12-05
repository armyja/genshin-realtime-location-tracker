# -*- coding: utf-8 -*-
"""官方详情配图的**缩略图**服务。

为什么要这个:官方配图 10% 是动图 GIF,实测最大 **29MB / 230 帧**。
卡片里只要一个几百像素的静态缩略图,却为此整张下 29MB —— 手机上非常亏。
这里在电脑端(有 Pillow)拆出第一帧、缩到指定宽度、转成 JPEG 再给手机,
29MB -> 约 40KB。手机上要「看动图」时才去下原图(见 /img 之外的原 URL)。
"""
import hashlib
import io
import os
import ssl
import threading
import urllib.error
import urllib.parse
import urllib.request

from PIL import Image

import disk

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(HERE, '_imgcache')
CACHE_MAX = 40 * 1024 * 1024          # 缩略图缓存上限(以前只写不删,攒到 16MB 还在涨)
_prune_n = [0]

# 只允许这些域,别把它变成任意 URL 的代理(SSRF)
ALLOW = ('.mihoyo.com', '.hoyoverse.com', '.hoyolab.com', '.yuanshen.site')
BARE = ('mihoyo.com', 'hoyolab.com', 'yuanshen.site')

# 按来源挑 Referer:两个站都可能防盗链
REFERER = {
    'yuanshen.site': 'https://v3.yuanshen.site/',
    'mihoyo.com': 'https://act.mihoyo.com/',
    'hoyoverse.com': 'https://act.hoyolab.com/',
    'hoyolab.com': 'https://act.hoyolab.com/',
}

_lock = threading.Lock()


def allowed(url):
    try:
        h = urllib.parse.urlsplit(url).hostname or ''
    except Exception:
        return False
    h = h.lower()
    return h.endswith(ALLOW) or h in BARE


def _headers(url):
    h = {'User-Agent': 'Mozilla/5.0'}
    host = (urllib.parse.urlsplit(url).hostname or '').lower()
    for k, v in REFERER.items():
        if host.endswith(k):
            h['Referer'] = v
            break
    return h


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    """重定向目标**也要过白名单**。

    urllib 默认会一路跟到任何地址,于是白名单只对第一次请求生效 —— 白名单域名上
    一个 302 就能把这个"只允许米哈游图片域名"变成打内网的 SSRF 跳板。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not allowed(newurl):
            raise urllib.error.HTTPError(req.full_url, code,
                                         '拒绝:重定向到非白名单域名 %s' % newurl, headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_ca = "/etc/ssl/cert.pem"
_context = None
if not ssl.get_default_verify_paths().cafile and os.path.isfile(_ca):
    _context = ssl.create_default_context(cafile=_ca)
_opener = urllib.request.build_opener(_SafeRedirect,
                                     urllib.request.HTTPSHandler(context=_context))


def thumb(url, width=800, quality=82):
    """返回 JPEG 字节;失败抛异常。带磁盘缓存。"""
    width = max(64, min(int(width), 2000))
    key = hashlib.sha1(('%d|%d|%s' % (width, quality, url)).encode('utf-8')).hexdigest()
    path = os.path.join(CACHE_DIR, key + '.jpg')
    if os.path.exists(path):
        try:
            return open(path, 'rb').read()
        except Exception:
            pass

    req = urllib.request.Request(url, headers=_headers(url))
    raw = _opener.open(req, timeout=60).read()

    im = Image.open(io.BytesIO(raw))
    try:
        im.seek(0)                       # 动图只取第一帧
    except Exception:
        pass
    im = im.convert('RGBA')
    if im.width > width:
        h = max(1, round(im.height * width / float(im.width)))
        im = im.resize((width, h), Image.LANCZOS)
    # 透明底压到深色上,别糊成白块
    bg = Image.new('RGB', im.size, (14, 18, 26))
    bg.paste(im, mask=im.split()[3])
    buf = io.BytesIO()
    bg.save(buf, 'JPEG', quality=quality, optimize=True)
    data = buf.getvalue()

    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        with _lock:
            with open(path, 'wb') as f:
                f.write(data)
        disk.prune_every(_prune_n, 40, CACHE_DIR, max_bytes=CACHE_MAX)
    except Exception:
        pass
    return data


if __name__ == '__main__':
    import sys
    import time
    u = sys.argv[1] if len(sys.argv) > 1 else \
        'https://uploadstatic.mihoyo.com/ys-obc/2020/09/21/76373921/452d016e62949afc1c717c35eb7bf170_7767005666218883453.gif'
    t0 = time.time()
    d = thumb(u)
    print('原图 -> 缩略图 %.1fKB, 用时 %.1fs' % (len(d) / 1024.0, time.time() - t0))
    open(os.path.join(HERE, '_thumb_test.jpg'), 'wb').write(d)
    print('写出 _thumb_test.jpg')
