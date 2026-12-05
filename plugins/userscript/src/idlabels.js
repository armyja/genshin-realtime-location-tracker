/** 点位 ID 标签:放大到一定比例后在图上显示 ID
 */
export function idlabels(ctx) {
  const { conv, host, site, map, lib, panel, $ } = ctx;


  /* ---------- 点位 ID 标签:放大到一定比例后,直接在图上显示 ID ----------
     第一行 = 米哈游点位 id,第二行 = v3 点位 id(配对上的一对同时显示)。
     数据来自本地库 /api/labels(按视野 bbox 取,米哈游统一口径),自己画一个
     pointer-events:none 的覆盖层,不用 Leaflet marker,免得跟站点图层打架。 */
  (function idLabels() {
    const bar = document.createElement('div');
    bar.className = 'btns';
    bar.innerHTML = '<button id="yswb-idtoggle">🔢 点位ID:关</button>';
    const row = document.createElement('div');
    row.className = 'r';
    row.innerHTML = '<label>zoom≥</label><input id="yswb-idth" value="1" title="达到该缩放级别才显示(米哈游口径)" />' +
      '<select id="yswb-idscope"><option value="chest,challenge,oculus">关注三类</option><option value="all">全部点位</option></select>';
    const tip = document.createElement('div');
    tip.className = 'mode';
    tip.id = 'yswb-idtip';
    tip.textContent = '第一行 米哈游ID · 第二行 v3 ID';
    const anchor = $('yswb-modules');
    anchor.appendChild(bar);
    anchor.appendChild(row);
    anchor.appendChild(tip);

    const style = document.createElement('style');
    style.textContent =
      '#yswb-idlayer{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:640}';
    document.head.appendChild(style);

    /* 标签本体放进 Shadow DOM:两站的全局样式会改 <b>/<i> ——
       实测 v3 有规则把 b 变成 position:absolute + padding:0 5px 1px,
       结果标签盒子塌陷、两行之间出现 7.5px 缝、整体还偏了。
       Shadow DOM 一劳永逸地把站点 CSS 挡在外面(mhy 上本来没这问题)。 */
    const LABEL_CSS =
      '.wrap{position:absolute;left:0;top:0;width:100%;height:100%}' +
      '.yswb-idlab{position:absolute;transform:translate(-50%,-50%);box-sizing:border-box;' +
      'margin:0;padding:0 3px;background:rgba(8,12,22,.82);border:1px solid #2c3a55;border-radius:4px;' +
      'font:10px/1.25 ui-monospace,Consolas,monospace;color:#e6ecf4;white-space:nowrap;' +
      'box-shadow:0 1px 3px rgba(0,0,0,.5);letter-spacing:normal;text-align:left}' +
      '.yswb-idlab b,.yswb-idlab i{display:block;position:static;margin:0;padding:0;border:0;' +
      'font:inherit;line-height:1.25;letter-spacing:normal}' +
      '.yswb-idlab b{font-weight:400;color:#8ecbff}' +
      '.yswb-idlab i{font-style:normal;color:#ffc98e}';

    const btn = $('yswb-idtoggle');
    const thIn = $('yswb-idth');
    const scopeSel = $('yswb-idscope');
    const say = (t) => { $('yswb-idtip').textContent = t; };

    let on = false, layer = null, shadow = null, rows = [], timer = null, raf = null, lastFetch = '';

    const zoomMhy = () => {
      const z = lib.map().getZoom();
      return site === 'mhy' ? z : z + 0.4155;
    };
    function ensureLayer() {
      if (layer && layer.isConnected) return layer;
      const host = document.createElement('div');
      host.id = 'yswb-idlayer';
      host.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:640';
      host.style.setProperty('pointer-events', 'none', 'important');
      shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>' + LABEL_CSS + '</style><div class="wrap"></div>';
      lib.map().getContainer().appendChild(host);
      layer = host;
      return host;
    }
    const labelWrap = () => (shadow ? shadow.querySelector('.wrap') : null);
    const clearLabels = () => { const w = labelWrap(); if (w) w.innerHTML = ''; };
    /** 当前视野 → 米哈游统一口径 bbox(外扩 15%,拖动时边界不突兀) */
    function bbox() {
      const b = lib.map().getBounds();
      let x1, y1, x2, y2;
      if (site === 'mhy') {
        y1 = Math.min(b.getSouth(), b.getNorth()); y2 = Math.max(b.getSouth(), b.getNorth());
        x1 = Math.min(b.getWest(), b.getEast()); x2 = Math.max(b.getWest(), b.getEast());
      } else {
        const c1 = conv.v3ToMhy(b.getSouth(), b.getWest());   // v3: lat=a, lng=b
        const c2 = conv.v3ToMhy(b.getNorth(), b.getEast());
        y1 = Math.min(c1.lat, c2.lat); y2 = Math.max(c1.lat, c2.lat);
        x1 = Math.min(c1.lng, c2.lng); x2 = Math.max(c1.lng, c2.lng);
      }
      const mx = (x2 - x1) * 0.15, my = (y2 - y1) * 0.15;
      return [x1 - mx, y1 - my, x2 + mx, y2 + my];
    }
    function draw() {
      raf = null;
      if (!on) return;
      ensureLayer();
      const m = lib.map();
      const size = m.getSize();
      let html = '';
      for (const r of rows) {
        const p = m.latLngToContainerPoint({ lat: r.lat, lng: r.lng });
        if (p.x < -60 || p.y < -40 || p.x > size.x + 60 || p.y > size.y + 40) continue;
        html += '<div class="yswb-idlab" style="left:' + p.x.toFixed(0) + 'px;top:' + p.y.toFixed(0) + 'px">' +
          '<b>' + (r.mhy_id != null ? r.mhy_id : '–') + '</b>' +
          '<i>' + (r.v3_id != null ? r.v3_id : '–') + '</i></div>';
      }
      const w = labelWrap();
      if (w) w.innerHTML = html;
    }
    const scheduleDraw = () => { if (!raf) raf = requestAnimationFrame(draw); };

    async function fetchRows() {
      const th = Number(thIn.value);
      if (!isFinite(th)) return;
      let z;
      try { z = zoomMhy(); } catch { return; }
      if (z < th) { rows = []; clearLabels(); say('缩放 ' + z.toFixed(2) + ' < ' + th + ':放大后显示'); return; }
      const bb = bbox().map((v) => v.toFixed(1)).join(',');
      const scopes = scopeSel.value;
      const key = bb + '|' + scopes;
      if (key === lastFetch) return;
      lastFetch = key;
      try {
        const r = await panel._yswbApi('/api/labels?site=' + site + '&bbox=' + bb + '&limit=800&scopes=' + scopes);
        rows = r.rows || [];
        const both = rows.filter((x) => x.mhy_id != null && x.v3_id != null).length;
        say('zoom ' + z.toFixed(2) + ' · 视野内 ' + rows.length + ' 个' +
          (rows.length >= 800 ? '(截断到 800)' : '') + ' · 两站配对 ' + both + ' 个');
        draw();
      } catch (e) {
        rows = []; clearLabels();
        say('❌ ' + e.message.split('\n')[0]);
      }
    }
    const scheduleFetch = () => { clearTimeout(timer); timer = setTimeout(fetchRows, 260); };

    function bindMap() {
      try {
        const m = lib.map();
        if (m.__yswbIdBound) return;
        m.__yswbIdBound = true;
        m.on('move zoom', () => { if (on) scheduleDraw(); });
        m.on('moveend zoomend', () => { if (!on) return; scheduleDraw(); scheduleFetch(); });
      } catch { /* 地图未就绪,定时器里再试 */ }
    }

    btn.addEventListener('click', async () => {
      on = !on;
      btn.textContent = '🔢 点位ID:' + (on ? '开' : '关');
      btn.style.background = on ? '#2e7d5b' : '';
      if (!on) {
        rows = []; lastFetch = '';
        clearLabels();
        say('已关闭');
        return;
      }
      try {
        await panel._yswbApi('/api/health');
      } catch (e) {
        on = false; btn.textContent = '🔢 点位ID:关'; btn.style.background = '';
        say('❌ 需要本地服务(server\\start.cmd):' + e.message.split('\n')[0]);
        return;
      }
      bindMap();
      lastFetch = '';
      fetchRows();
    });
    thIn.addEventListener('change', () => { lastFetch = ''; scheduleFetch(); });
    scopeSel.addEventListener('change', () => { lastFetch = ''; scheduleFetch(); });
    const iv = setInterval(() => { if (on) bindMap(); }, 2000);
    window.addEventListener('beforeunload', () => clearInterval(iv));
  })();
}
