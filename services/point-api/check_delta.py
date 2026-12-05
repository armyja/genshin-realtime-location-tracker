# -*- coding: utf-8 -*-
"""增量同步验收:确认 /api/marks/since 真的只回变化的那几条,且状态与全量一致。"""
import json
import time
import urllib.request

B = 'http://127.0.0.1:8787'


def get(p):
    t = time.time()
    raw = urllib.request.urlopen(B + p, timeout=30).read()
    return json.loads(raw.decode()), len(raw), (time.time() - t) * 1000


def post(p, body):
    req = urllib.request.Request(B + p, data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req, timeout=30).read().decode())


snap, sz, ms = get('/api/marks/snapshot')
print('全量快照 : %6.1f KB  %5.1f ms  %d 条  rev=%d' % (sz / 1024, ms, len(snap['marks']), snap['rev']))
full_state = {m['source'] + ':' + str(m['point_id']): m['state'] for m in snap['marks']}
rev = snap['rev']

print()
r, sz, ms = get('/api/marks/since?rev=%d' % rev)
print('无变化时 : %6.1f KB  %5.1f ms  full=%s changes=%d' % (sz / 1024, ms, r.get('full'), len(r.get('changes', []))))

print()
print('--- 改一个配对点位(模拟悬浮框点「已完成」)---')
res = post('/api/mark/set', {'state': 'done', 'v3_id': 25584, 'mhy_id': 31326})
print('  ', res)
r, sz, ms = get('/api/marks/since?rev=%d' % rev)
print('增量     : %6.1f KB  %5.1f ms  full=%s changes=%d  rev=%d->%d' %
      (sz / 1024, ms, r.get('full'), len(r.get('changes', [])), rev, r['rev']))
for c in r.get('changes', []):
    print('     %s:%s  %s -> %s' % (c['source'], c['point_id'], c['title'], c['state']))
saved = sz
rev = r['rev']

print()
print('--- 连续两次「无变化」轮询(网页端每秒都在干这个)---')
for i in range(2):
    r, sz, ms = get('/api/marks/since?rev=%d' % rev)
    print('   第%d次: %5.1f KB  %4.1f ms  changes=%d' % (i + 1, sz / 1024, ms, len(r.get('changes', []))))

print()
print('--- 取消标记 ---')
post('/api/mark/set', {'state': 'none', 'v3_id': 25584, 'mhy_id': 31326})
r, sz, ms = get('/api/marks/since?rev=%d' % rev)
print('增量     : %5.1f KB  changes=%d' % (sz / 1024, len(r.get('changes', []))))
for c in r.get('changes', []):
    print('     %s:%s -> %s' % (c['source'], c['point_id'], c['state']))
rev = r['rev']

print()
print('--- 校验:增量拼出来的状态 == 全量快照 ---')
local = {m['source'] + ':' + str(m['point_id']): m['state'] for m in snap['marks']}
for m in snap['marks']:
    pass
# 从 rev=0 全量重建,再用增量走一遍,最后与最新全量逐键比对
local = {}
r, _, _ = get('/api/marks/since?rev=0')
assert r['full'], '首次应当是 full'
for m in r['marks']:
    local[m['source'] + ':' + str(m['point_id'])] = m['state']
cur = r['rev']
# 做三次改动,每次都只吃增量
for st in ('doing', 'done', 'none'):
    post('/api/mark/set', {'state': st, 'v3_id': 25584, 'mhy_id': 31326})
    d, _, _ = get('/api/marks/since?rev=%d' % cur)
    assert not d['full'], '不该退化成全量'
    for c in d['changes']:
        local[c['source'] + ':' + str(c['point_id'])] = c['state']
    cur = d['rev']
now, _, _ = get('/api/marks/snapshot')
truth = {m['source'] + ':' + str(m['point_id']): m['state'] for m in now['marks']}
diff = [k for k in set(local) | set(truth) if local.get(k) != truth.get(k)]
print('   增量维护的 %d 键 vs 全量 %d 键 → 差异 %d 个  %s' %
      (len(local), len(truth), len(diff), '✅ 完全一致' if not diff else '❌ ' + str(diff[:5])))

print()
print('--- 掉队太久的情形(客户端 rev=0)应当退回全量 ---')
r, sz, _ = get('/api/marks/since?rev=0')
print('   rev=0 → full=%s marks=%d (%.1f KB)' % (r.get('full'), len(r.get('marks', [])), sz / 1024))

print()
print('省下来的流量:变化时 %.1f KB → %.1f KB (省 %.0f 倍)'
      % (len(json.dumps({'marks': now['marks']}).encode()) / 1024, saved / 1024,
         (len(json.dumps({'marks': now['marks']}).encode()) / 1024) / max(saved / 1024, 1e-6)))
