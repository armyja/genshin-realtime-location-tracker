/** 截图定位
 */
export function screenshot(ctx) {
  const { host, site, ready, $ } = ctx;


  /* ---------- Screenshot location using the local tracker (127.0.0.1:8789) ----------
     游戏里按截图键 -> 图片落进 GameViewer\Download ->
     服务端 watch 到新图自动定位 -> 面板「自动跟随」轮询 /latest 并跳过去。
     Location matching is implemented in this repository's services/tracker module. */
  (function screenshotLocate() {
    const TRK = 'http://127.0.0.1:8789';
    const row = document.createElement('div');
    row.className = 'r';
    row.innerHTML = '<label>截图定位</label><input id="yswb-trkpath" placeholder="留空=定位最新截图" />';
    const bar = document.createElement('div');
    bar.className = 'btns';
    bar.innerHTML = '<button class="go" id="yswb-trkgo">📍 定位截图</button>' +
      '<button id="yswb-trkauto">🔁 自动跟随:关</button>';
    const tip = document.createElement('div');
    tip.className = 'mode';
    tip.id = 'yswb-trktip';
    tip.textContent = '先启动本地 tracker: cd services/tracker && python3 tracker_server.py 8789 0.0.0.0';
    const host = $('yswb-modules');
    host.appendChild(row);
    host.appendChild(bar);
    host.appendChild(tip);
    const say = (t) => { $('yswb-trktip').textContent = t; };

    // 2026-09-24 远古圣山(map 36)实测:该图没有 map->v3 换算,服务端回的 a/b 是 null、
    // mhy 是 [null, null]。直接 r.a.toFixed(1) 会 TypeError: Cannot read properties of null,
    // 定位明明成功却显示成 ❌。这里按"有没有值"降级显示/抛清楚的错,别把成功当失败。
    async function jumpTo(r) {
      const W = window.__YSWork;
      if (!W || !W.ready()) throw new Error('地图还没就绪');
      const num = (x) => typeof x === 'number' && isFinite(x);
      if (site === 'v3') {
        if (!num(r.a) || !num(r.b)) throw new Error('该图没有 v3 换算(map ' + (r.map_id || '?') + '),不能跳到 v3 坐标');
        await W.v3(r.a, r.b, { animate: true, duration: 0.5 });
      } else {
        if (!r.mhy || !num(r.mhy[0]) || !num(r.mhy[1])) throw new Error('该图没有米哈游经纬度,不能跳');
        await W.game(r.mhy[0], r.mhy[1], { animate: true, duration: 0.5 });
      }
    }
    const n1 = (x) => (typeof x === 'number' && isFinite(x) ? x.toFixed(1) : '?');
    const fmt = (r) => (typeof r.a === 'number' && isFinite(r.a)
        ? 'v3 a=' + n1(r.a) + ' b=' + n1(r.b)
        : '本图坐标(无 v3 换算)') +
      ' · mhy lng=' + n1(r.mhy && r.mhy[0]) + ' lat=' + n1(r.mhy && r.mhy[1]) +
      ' · 内点 ' + r.n_in + ' · 匹配 ' + r.ms + 'ms' +
      (r.nearest && r.nearest[0] ? '\n最近:' + r.nearest[0].title + ' ' + r.nearest[0].dist + ' 单位' : '');
    const fail = (e) => '❌ ' + e.message + '\n先启动本地 tracker (端口 8789)。';

    $('yswb-trkgo').addEventListener('click', async () => {
      const path = $('yswb-trkpath').value.trim();
      say('定位中…');
      try {
        let r;
        if (path) {
          const res = await fetch(TRK + '/locate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
          });
          r = await res.json();
        } else {
          r = (await (await fetch(TRK + '/latest')).json()).latest;
        }
        if (!r || !r.ok) throw new Error((r && (r.why || r.error)) || '没有定位结果(先截一张图)');
        await jumpTo(r);
        say('✅ ' + fmt(r));
      } catch (e) { say(fail(e)); }
    });

    let timer = null, lastAt = 0;
    async function poll() {
      try {
        const r = (await (await fetch(TRK + '/latest')).json()).latest;
        if (r && r.ok && r.at && r.at !== lastAt) {
          lastAt = r.at;
          await jumpTo(r);
          say('✅ 自动跟随 ' + fmt(r));
        }
      } catch { /* 服务没开就静默 */ }
    }
    $('yswb-trkauto').addEventListener('click', async () => {
      const b = $('yswb-trkauto');
      const turnOn = b.textContent.endsWith('关');
      b.textContent = '🔁 自动跟随:' + (turnOn ? '开' : '关');
      b.style.background = turnOn ? '#2e7d5b' : '';
      if (turnOn) {
        try {
          await fetch(TRK + '/watch?on=1');
          const j = await (await fetch(TRK + '/latest')).json();
          lastAt = (j.latest && j.latest.at) || 0;
        } catch (e) { say(fail(e)); return; }
        timer = setInterval(poll, 1200);
        say('已开启:游戏里按截图键,这边地图自动跳过去\n(服务端在监视 GameViewer\\Download)');
      } else {
        clearInterval(timer); timer = null;
        try { await fetch(TRK + '/watch?on=0'); } catch { /* 忽略 */ }
        say('已关闭自动跟随');
      }
    });
    console.log('[yswb] 截图定位已就绪(面板「截图定位」区)');
  })();
}
