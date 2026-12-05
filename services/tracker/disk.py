# -*- coding: utf-8 -*-
"""磁盘上的"只增不减"问题统一收口。

之前到处都是无上限的写入:
  recv_*.jpg   每 5 帧留一张,注释说"留最近 5 张",但根本没有删除逻辑 —— 攒了 9442 张 / 219MB
  _imgcache    缩略图缓存,只写不删 —— 16MB
  _mhytiles    地图瓦片缓存,只写不删 —— 13MB

凡是往磁盘缓存东西的地方,都要有个上限。
"""
import os
import time


def _entries(path):
    out = []
    try:
        for n in os.listdir(path):
            p = os.path.join(path, n)
            try:
                if os.path.isfile(p):
                    out.append((os.path.getmtime(p), os.path.getsize(p), p))
            except OSError:
                pass
    except OSError:
        return None
    out.sort(key=lambda t: t[0])          # 最旧的排前面
    return out


def prune_dir(path, keep=None, max_bytes=None):
    """删掉最旧的文件,直到 文件数 <= keep 且 总体积 <= max_bytes。返回删了几个。"""
    files = _entries(path)
    if not files:
        return 0
    n = 0
    if keep is not None:
        while len(files) > keep:
            _, _, p = files.pop(0)
            try:
                os.remove(p)
                n += 1
            except OSError:
                pass
    if max_bytes is not None:
        total = sum(f[1] for f in files)
        while files and total > max_bytes:
            _, sz, p = files.pop(0)
            try:
                os.remove(p)
                total -= sz
                n += 1
            except OSError:
                pass
    return n


def prune_every(counter, every, path, **kw):
    """按次数节流地清理 —— 别每个请求都去 listdir 一遍。

    counter 用一个长度为 1 的 list 当可变计数器(模块级 _prune_n = [0])。
    返回本次删了几个,没到节流点返回 0。
    """
    counter[0] += 1
    if counter[0] % every:
        return 0
    return prune_dir(path, **kw)


def human(n):
    for u in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or u == 'GB':
            return '%.0f%s' % (n, u) if u == 'B' else '%.1f%s' % (n, u)
        n /= 1024.0


def dir_stat(path):
    files = _entries(path) or []
    return len(files), sum(f[1] for f in files)


if __name__ == '__main__':
    import sys
    for d in sys.argv[1:]:
        c, s = dir_stat(d)
        print('%-40s %6d 个  %8s' % (d, c, human(s)))
