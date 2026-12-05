# -*- coding: utf-8 -*-
"""Store crash reports sent by the user's phone on this local computer."""
import os
import re
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CRASH_DIR = os.path.join(HERE, 'crashes')
KEEP = 40                      # 只留最近 40 份


def save(text, tag='app'):
    os.makedirs(CRASH_DIR, exist_ok=True)
    ts = time.strftime('%Y%m%d-%H%M%S')
    # tag 来自 URL query,原样拼进文件名就是路径穿越:?tag=..\..\..\x 能写到
    # crashes/ 外面去,而且**内容也是调用方给的**。只留安全字符。
    tag = re.sub(r'[^A-Za-z0-9_-]+', '_', str(tag)).strip('_')[:40] or 'app'
    p = os.path.join(CRASH_DIR, '%s-%s.txt' % (ts, tag))
    with open(p, 'w', encoding='utf-8') as f:
        f.write(text)
    import disk
    disk.prune_dir(CRASH_DIR, keep=KEEP)
    return p
