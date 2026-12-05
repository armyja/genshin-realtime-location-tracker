/** 实时标记同步 + 自绘状态层 + 米哈游账号写回
 */
export function livemarks(ctx) {
  const { conv, host, site, map, done, lib, panel, $, st } = ctx;


  /* ---------- 🔔 实时标记同步:本地库 ↔ 两个网页地图 ----------
     安卓悬浮框(或另一张图)把某个点位设成「已完成 / 取消」后,
     服务端的标记版本号 /api/marks/rev 会 +1;这里轮询它,一变就拉
     /api/marks/snapshot 并把状态刷到当前这张地图上。

     两个站点的“落地方式”不一样:
       · v3  :借它自己的弹窗按钮 toggle()(和「单击标记」同一个通道),
               图标 class / localStorage.marked_layers / 计数 / 聚合全部由站点自己维护;
               图标还没加载出来的(不在视野/图层没开)先改 localStorage,加载后自然就是对的。
       · 米哈游:标记是账号云端数据,没有公开的写接口,所以不硬写 ——
               改成在图上自绘一层状态点(绿=已完成;橙=进行中 2026-09-25 起停用,
               只在读到存量数据时出现),两张图都能看到。
     自绘层在两个站点都会画,所以就算 v3 的图标没加载,状态也不会“看不见”。 */
  (function liveMarks() {
    if (!panel._yswbApi) return;                       // 本地库模块没就绪

    const bar = document.createElement('div');
    bar.className = 'btns';
    bar.innerHTML = '<button class="go" id="yswb-live">🔔 实时标记同步:关</button>' +
      '<button id="yswb-showmarks">🏷 展示状态标签:开</button>';
    const mhyBar = document.createElement('div');
    mhyBar.className = 'btns';
    mhyBar.innerHTML = '<button id="yswb-mhywrite">☁ 写回米哈游账号:关</button>' +
      '<button id="yswb-mhytest">🔍 连通测试</button>';
    const tip = document.createElement('div');
    tip.className = 'mode';
    tip.id = 'yswb-livetip';
    tip.textContent = '脚本 v0.21.0 · 开启后:悬浮框里标的「已完成/取消」会立刻画到这张地图上' +
      '(两张图各开一次);米哈游页还会把状态写回你的账号(写前先只读核对,读不到就不写)。' +
      '不想让图上盖一层标签就关「🏷 展示状态标签」—— 同步照常,只是不画。';
    const anchor = $('yswb-modules');
    anchor.appendChild(bar);
    anchor.appendChild(mhyBar);
    anchor.appendChild(tip);
    if (site !== 'mhy') mhyBar.style.display = 'none';     // 米哈游账号相关,只在米哈游页出现

    const say = (t) => { const e = $('yswb-livetip'); if (e) e.textContent = t; };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    let on = false, rev = 0, marks = [], timer = null, layer = null, shadow = null, raf = null;
    let drawn = 0, lastApply = { added: 0, removed: 0, manual: 0, miss: 0 };
    let byKey = new Map(), lastFull = true, lastDelta = 0;   // 增量同步:本地按 source:point_id 维护一份
    let mhyApply = { add: 0, del: 0, left: 0, err: null };

    /** 当前页在看哪张图 —— 和 libsync / spots 用的是同一个正则。
     *  米哈游地图是 `…#/map/34?shown_types=…`,匹配不到就退回提瓦特 map 2。
     *  ⚠ 必须**每次调用时**重新读 location.hash:切图只改 hash,页面不会重新加载。
     *  以前这里把 map_id 写死成 2,于是旧日之海(34)的标记会被当成提瓦特去读/去写。 */
    const curMapId = () => ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
    let syncedMapId = null;      // 上一轮同步的是哪张图 —— 切图要把 rev/状态层清掉重拉

    /* 米哈游上**已经被删掉**的点。
       库里是爬下来的快照,点位可能后来被官方/作者删了(实测遇到过一个玩家自建点,
       接口回 retcode=-2010「内容不存在」)。去标记一个不存在的点,米哈游只会回
       一句笼统的 -1 操作失败 —— 而每轮同步都会再撞一次,面板上一直挂着报错。
       所以写失败时确认一次"是不是没了",是就记下来,以后不再重试。 */
    const GONE_KEY = 'yswb_mhy_gone';
    let mhyGone = new Set();
    try { mhyGone = new Set(JSON.parse(localStorage.getItem(GONE_KEY) || '[]')); } catch { mhyGone = new Set(); }
    const goneKey = (mapId, pid) => mapId + ':' + pid;
    function saveGone() {
      try { localStorage.setItem(GONE_KEY, JSON.stringify([...mhyGone].slice(0, 2000))); } catch { /* 忽略 */ }
    }
    /** 这个点位在米哈游上还在吗?查不了(网络/接口变动)就当他还在,别误伤。 */
    async function mhyPointGone(mapId, pid) {
      try {
        const r = await fetch(MHY_API + '/v1/map/point/info?map_id=' + mapId + '&point_id=' + pid
          + '&app_sn=ys_obc&lang=zh-cn', { credentials: 'include' });
        const j = await r.json().catch(() => null);
        return !!j && j.retcode === -2010;      // -2010 = 内容不存在
      } catch { return false; }
    }
    // 默认开:不开的话点了「已完成」账号上没反应,很容易以为坏了。
    // 写之前一定先只读一次账号;读不到(没登录/-502)就自己在界面里报出来,不会瞎写。
    // 想关掉:点面板上的「☁ 写回米哈游账号」。
    let mhyWriteOn = localStorage.getItem('yswb_mhy_write') !== '0';
    // 「实时标记同步」开着 ≠ 一定要把绿色标签画出来。这个只管画不画,和同步互不影响:
    // 关掉之后照样在后台同步(数据是新的),只是图上不再盖一层标签。
    let showMarks = localStorage.getItem('yswb_show_marks') !== '0';

    // ---- v3 本地标记集合读写 ----
    const readLocal = () => {
      try { return new Set(JSON.parse(localStorage.getItem('marked_layers') || '[]').map(String)); }
      catch { return new Set(); }
    };
    const writeLocal = (set) => {
      try { localStorage.setItem('marked_layers', JSON.stringify([...set])); } catch { /* 忽略 */ }
    };
    const setLocal = (id, want) => {
      const s = readLocal();
      if (want) s.add(String(id)); else s.delete(String(id));
      writeLocal(s);
    };

    // ---- 自绘状态层(v3 + 米哈游都画)----
    const CSS =
      '.wrap{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}' +
      '.m{position:absolute;transform:translate(-50%,-50%);box-sizing:border-box;white-space:nowrap;' +
      'font:10px/1 ui-monospace,Consolas,monospace;font-weight:600;padding:2px 5px;border-radius:9px;' +
      'border:1px solid rgba(255,255,255,.55);box-shadow:0 1px 5px rgba(0,0,0,.65)}' +
      '.m.doing{background:rgba(214,152,20,.94);color:#1b1405}' +
      '.m.done{background:rgba(31,160,104,.94);color:#04180f}';
    function ensureLayer() {
      if (layer && layer.isConnected) return layer;
      const host = document.createElement('div');
      host.id = 'yswb-livelayer';
      host.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:645';
      host.style.setProperty('pointer-events', 'none', 'important');
      shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>' + CSS + '</style><div class="wrap"></div>';
      try { lib.map().getContainer().appendChild(host); } catch { return null; }
      layer = host;
      return host;
    }
    const wrapEl = () => (shadow ? shadow.querySelector('.wrap') : null);
    function draw() {
      raf = null;
      if (!on) return;
      // 标签展示关了:把已经画上去的清掉,后面的同步照常跑
      if (!showMarks) {
        const e = wrapEl();
        if (e && e.innerHTML) e.innerHTML = '';
        drawn = 0;
        return;
      }
      if (!ensureLayer()) return;
      const m = lib.map(), size = m.getSize(), w = wrapEl();
      if (!w) return;
      // 「进行中」优先;同一物理点位在库里有两行(mhy + v3),坐标相差几米 —— 就近去重,别叠两层
      const list = marks.filter((r) => r.state !== 'none' && r.lat != null)
        .sort((a, b) => (a.state === 'doing' ? 0 : 1) - (b.state === 'doing' ? 0 : 1));
      const taken = [];
      let html = '', n = 0;
      for (const r of list) {
        if (taken.some((c) => (c[0] - r.lat) ** 2 + (c[1] - r.lng) ** 2 < 100)) continue;   // 10 单位内视为同一点
        taken.push([r.lat, r.lng]);
        let p;
        try {
          const v3 = site === 'v3' ? { lat: (r.a != null ? r.a : conv.mhyToV3(r.lat, r.lng).a), lng: (r.b != null ? r.b : conv.mhyToV3(r.lat, r.lng).b) } : null;
          p = m.latLngToContainerPoint(v3 || { lat: r.lat, lng: r.lng });
        } catch { continue; }
        if (p.x < -80 || p.y < -60 || p.x > size.x + 80 || p.y > size.y + 60) continue;
        const st = r.state === 'doing' ? 'doing' : 'done';
        html += '<div class="m ' + st + '" style="left:' + p.x.toFixed(0) + 'px;top:' + p.y.toFixed(0) + 'px">' +
          (st === 'doing' ? '⏳' : '✅') + (r.title ? esc(r.title) : '#' + r.point_id) + '</div>';
        if (++n >= 400) break;
      }
      w.innerHTML = html;
      drawn = n;
    }
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const scheduleDraw = () => { if (on && !raf) raf = requestAnimationFrame(draw); };

    // ---- 把库里的状态落到站点自己的标记上(v3) ----
    async function applyNativeV3() {
      const out = { added: 0, removed: 0, manual: 0, miss: 0 };
      if (site !== 'v3') return out;
      for (const r of marks) {
        if (r.source !== 'v3' || r.point_id == null) continue;
        const id = String(r.point_id);
        const want = r.state !== 'none';
        if (want === readLocal().has(id)) continue;                  // 每次都重读:上一轮刚改过
        const mk = v3MarkerById(id);
        if (!mk) { setLocal(id, want); out.manual++; continue; }     // 图标没加载 → 只改本地,加载后自然生效
        try {
          const res = await v3Toggle(mk);
          if (res && res.marked === want) { if (want) out.added++; else out.removed++; }
          else out.miss++;
        } catch { out.miss++; }
        await sleep(140);                                            // 弹窗开合有动画,别连点
      }
      return out;
    }

    /* v3 原生标记:站点自己只提供「点开图标 → 弹窗里点标记」这条路,
       所以这里借它自己的按钮(openPopup → .toggle_btn → closePopup),
       图标 class / localStorage.marked_layers / 计数 / 聚合全由站点自己维护。
       (以前这段在「v3 单击标记」模块里,那个模块停用后搬到这里。) */
    if (site === 'v3' && !document.getElementById('yswb-silent-style')) {
      const st = document.createElement('style');
      st.id = 'yswb-silent-style';
      st.textContent = '.yswb-silent-popup .leaflet-popup{opacity:0!important}';
      document.head.appendChild(st);
    }

    function v3MarkerById(id) {
      let map;
      try { map = lib.map(); } catch { return null; }
      let found = null;
      const walk = (l, d) => {
        if (!l || typeof l !== 'object' || d > 8 || found) return;
        const data = l.options && l.options.data;
        if (l._icon && data && data.id != null && String(data.id) === String(id)) { found = l; return; }
        if (Array.isArray(l._childMarkers)) for (const c of l._childMarkers) { walk(c, d + 1); if (found) return; }
        if (l._layers) for (const k in l._layers) { walk(l._layers[k], d + 1); if (found) return; }
        if (l._featureGroup) walk(l._featureGroup, d + 1);
      };
      map.eachLayer((l) => walk(l, 0));
      return found;
    }

    async function v3Toggle(marker) {
      const data = marker.options && marker.options.data;
      if (!data || data.id == null) return { skip: '这个图标没有点位数据' };
      const title = data.markerTitle || data.itemName || ('#' + data.id);
      document.documentElement.classList.add('yswb-silent-popup');
      try {
        marker.openPopup();
        await sleep(220);
        const btn = document.querySelector('.leaflet-popup .toggle_btn');
        if (!btn) return { skip: '该点位没有标记按钮(传送类点位)' };
        const wasOn = btn.classList.contains('on');
        btn.click();
        await sleep(220);
        marker.closePopup();
        return { title, marked: !wasOn };
      } finally {
        document.documentElement.classList.remove('yswb-silent-popup');
      }
    }

    /* ---- 米哈游侧:真的去写它的标注 ----
       形状是照用户在 DevTools 里抓到的真实请求抄的(也在站点分片里核对过):
         标记  POST /v1/map/point/add_mark_map_point      {map_id, point_id, app_sn, lang}
         取消  POST /v1/map/point/new_del_mark_map_point  {map_id, point_id, app_sn, lang}
         批量  POST /v1/map/point/batch_mark_map_point    {map_id, list:[{point_id, is_delete}], app_sn, lang}
       三个必须踩对的点:
         1) app_sn/lang 要进 body(只放 query 上,批量接口会回 -2002「应用不存在」);
         2) 必须是 JSON,表单编码一律 -502;
         3) 域名用 api-takumi(站点自己的 noCdnBase)—— waf-api-takumi 回的 CORS 是通配 *,
            带 credentials 的 fetch 会被浏览器直接毙掉,表现成 "Failed to fetch"。
       写完 emit 站点的 'markStatusChanged' 事件($gemit 挂在 Vue.prototype 上)让它重画图标。 */
    const MHY_API = 'https://api-takumi.mihoyo.com/common/map_user/ys_obc';
    const MHY_BATCH_MAX = 60;      // 一轮最多写这么多条,免得一次误刷一大片
    const MHY_DIFF_MAX = 800;      // 差得太多说明数据没对齐,不擅自动手
    const MHY_SINGLE_MAX = 5;      // 改这么几条以内就一条一条调(和站点点单个图标走的是同一个接口)

    /** 米哈游接口统一入口:JSON body、带 app_sn/lang、带 cookie */
    async function mhyPost(path, body) {
      const r = await fetch(MHY_API + path, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, app_sn: 'ys_obc', lang: 'zh-cn' }),
      });
      const j = await r.json().catch(() => null);
      if (!j) throw new Error('返回不是 JSON(HTTP ' + r.status + ')');
      if (j.retcode !== 0) {
        const hint = j.retcode === -2004 ? '(米哈游账号未登录,先在页面右上角登录)'
          : j.retcode === -2002 ? '(app_sn 没带上)' : j.retcode === -502 ? '(登录态异常,试试退出重新登录)' : '';
        throw new Error('retcode=' + j.retcode + ' ' + (j.message || '') + hint);
      }
      return j;
    }

    /** 读「米哈游账号上、**这张图**的已标记官方点位 id」。
     *
     *  ⚠ 站点自己是**按地区(area_id)逐个查**的:`…mark_map_point_list?map_id=2&area_id=11`。
     *    只调一次、不带 area_id 很可能只拿回一部分 —— 拿回一部分就会把
     *    "其实早就标了"的点误判成"账号上没标",于是去 add,米哈游回 **-1 操作失败**。
     *    所以和 libsync.fetchMhyAccountMarks 一样:先试整体,整体给不出东西就按 area_id 补。 */
    async function fetchMhyMarked(mapId) {
      const ids = new Set();
      let queries = 0;
      const pull = async (areaId) => {
        const u = MHY_API + '/v1/map/point/mark_map_point_list?map_id=' + mapId
          + (areaId != null ? '&area_id=' + areaId : '') + '&app_sn=ys_obc&lang=zh-cn';
        const r = await fetch(u, { credentials: 'include' });
        const j = await r.json().catch(() => null);
        if (!j) throw new Error('返回不是 JSON(HTTP ' + r.status + ')');
        if (j.retcode === -2004) throw new Error('米哈游账号未登录(先在页面右上角登录)');
        if (j.retcode === -502) throw new Error('登录态异常 retcode=-502,退出重新登录米哈游账号再试');
        if (j.retcode !== 0) throw new Error('读取失败 retcode=' + j.retcode + ' ' + (j.message || ''));
        queries++;
        const list = (j.data && (j.data.list || j.data.point_list)) || [];
        for (const x of list) {
          const id = Number(x && typeof x === 'object' ? (x.point_id ?? x.id) : x);
          if (Number.isFinite(id)) ids.add(id);
        }
        return list.length;
      };
      const all = await pull(null);
      if (!all) {
        let areaIds = [];
        try {
          const q = await panel._yswbApi('/api/query', {
            sql: "SELECT DISTINCT area_id AS a FROM mhy_point WHERE map_id='" + mapId +
              "' AND area_id IS NOT NULL ORDER BY area_id",
          });
          areaIds = q.rows.map((x) => x.a);
        } catch { /* 本地服务不可用就退化为常见地区号 */ }
        if (!areaIds.length) areaIds = Array.from({ length: 20 }, (_, i) => i + 1);
        for (const aid of areaIds) await pull(aid);
        console.log('[yswb] 账号标记整体查不到,按 ' + areaIds.length + ' 个 area_id 补拉,共 ' + ids.size + ' 个');
      }
      return ids;
    }

    /** 让站点自己把标注状态重画一遍(它内部就是监听 markStatusChanged → initMarkStatus) */
    function refreshMhyMarks() {
      try {
        let vm = null;
        const cand = document.querySelector('#app, #root, [data-v-app]');
        if (cand && cand.__vue__) vm = cand.__vue__;
        if (!vm) {
          const all = document.querySelectorAll('div');
          for (let i = 0, n = Math.min(all.length, 5000); i < n; i++) {
            if (all[i].__vue__) { vm = all[i].__vue__; break; }
          }
        }
        if (vm && typeof vm.$gemit === 'function') { vm.$gemit('markStatusChanged'); return true; }
      } catch { /* 找不到实例就算了,刷新页面一样会读回来 */ }
      return false;
    }

    /** 把本地库的状态差量写回米哈游账号;只写「和账号现状不一样」的那些
     *  —— 会真的动你账号上的标注,所以单独一个开关,默认关。
     *  注意:开关关着时**也要**读账号算一次差量(只读,零风险),
     *  否则面板什么都不说,你根本分不清是"没开开关"还是"接口没通"。 */
    async function applyNativeMhy() {
      const out = { add: 0, del: 0, left: 0, pending: 0, err: null, refreshed: false, cur: 0, off: !mhyWriteOn, bad: [], gone: [] };
      if (site !== 'mhy') return out;
      const mapId = Number(curMapId());          // 写回也按**当前这张图**走,以前写死 2
      let cur;
      try { cur = await fetchMhyMarked(mapId); }
      catch (e) { out.err = String(e.message).slice(0, 70); return out; }
      out.cur = cur.size;
      const want = new Map();
      for (const m of marks) {
        if (m.source !== 'mhy' || m.point_id == null) continue;
        want.set(Number(m.point_id), m.state !== 'none');
      }
      const diff = [];
      for (const [pid, w] of want) {
        if (mhyGone.has(goneKey(mapId, pid))) continue;    // 米哈游上已经没这个点了,别再去撞
        if (cur.has(pid) !== w) diff.push({ point_id: pid, is_delete: w ? 0 : 1 });
      }
      out.pending = diff.length;
      if (!diff.length) return out;
      if (out.off) return out;                       // 只报不写
      if (diff.length > MHY_DIFF_MAX) {
        out.err = '差异 ' + diff.length + ' 条(>' + MHY_DIFF_MAX + '),没敢动 —— 先核对本地库和账号';
        return out;
      }
      const todo = diff.slice(0, MHY_BATCH_MAX);
      out.left = diff.length - todo.length;
      out.bad = [];                     // 逐条写失败的:['点id:原因', …] —— 用来定位到底哪个点写不进去

      /** 一条一条写。单点失败**不拖垮整批** —— 只记下是谁、为什么,其余接着写。 */
      async function writeOneByOne(list) {
        for (const it of list) {
          const ep = it.is_delete ? '/v1/map/point/new_del_mark_map_point'
            : '/v1/map/point/add_mark_map_point';
          try {
            await mhyPost(ep, { map_id: mapId, point_id: it.point_id });
            if (it.is_delete) out.del++; else out.add++;
          } catch (e) {
            // 写不进去 —— 先问一句"这个点在米哈游上还在不在"。
            // 不在 = 库里的快照过期了(点位被删了),记下来以后不再重试;
            // 还在 = 真的是别的原因,报出来。
            if (await mhyPointGone(mapId, it.point_id)) {
              mhyGone.add(goneKey(mapId, it.point_id));
              saveGone();
              out.gone.push(it.point_id);
            } else {
              out.bad.push(it.point_id + ':' + String(e.message).slice(0, 70));
            }
          }
          await new Promise((r) => setTimeout(r, 120));
        }
      }

      try {
        if (todo.length <= MHY_SINGLE_MAX) {
          await writeOneByOne(todo);
        } else {
          try {
            await mhyPost('/v1/map/point/batch_mark_map_point', { map_id: mapId, list: todo });
            out.add = todo.filter((x) => !x.is_delete).length;
            out.del = todo.filter((x) => x.is_delete).length;
          } catch (e) {
            // 批量被拒(常见:里面混了账号上其实已经标/没标的点 → 米哈游回 -1 操作失败)。
            // 退化成一条条写,既能绕过坏点,也能把"到底哪个点不行"问出来。
            out.err = String(e.message).slice(0, 60) + ' · 批量失败,改逐条重试';
            await writeOneByOne(todo);
          }
        }
      } catch (e) {
        out.err = String(e.message).slice(0, 80);
        out.left += (todo.length - out.add - out.del);
        return out;
      }
      out.refreshed = refreshMhyMarks();
      console.log('[yswb] 米哈游标注已写回 +' + out.add + '/-' + out.del
        + (out.bad.length ? ' 失败 ' + out.bad.length + ' 条: ' + out.bad.join(' | ') : '')
        + ' 图表刷新=' + out.refreshed);
      return out;
    }

    /* 增量同步:带上自己同步到的 rev 问服务端「之后变了哪几条」。
       服务端用「整批共用一个 rev」的变更日志,所以客户端只要 rev>N 的全部条目。
       它说 full=true(服务刚重启 / 掉队太久 / 单次操作太大)才退回去拉全量快照;
       平时一次「已完成」的增量只有 2 条约 0.5KB。
       ⚠ map_id 一定要带:不带的话服务端默认按提瓦特(map 2)算,
         于是站在旧日之海里,拉回来的是提瓦特的标记。 */
    async function pull(why) {
      const s = await panel._yswbApi('/api/marks/since?rev=' + rev + '&map_id=' + curMapId());
      applyDelta(s);
      await afterDelta(why || (s.full ? '首次对齐' : '有更新'));
    }

    async function tick() {
      if (!on) return;
      const mid = curMapId();
      // 切图只改 hash、页面不重新加载,所以得自己发现:
      // 不重置的话 rev 已经很大,新图的变更都比它旧 → 收到空增量,
      // 状态层就会一直挂着上一张图的标记。
      if (syncedMapId !== null && syncedMapId !== mid) {
        rev = 0; byKey = new Map(); marks = [];
        const w = wrapEl(); if (w) w.innerHTML = '';
        say('切到 map ' + mid + ',重新对齐…');
      }
      syncedMapId = mid;
      try {
        const s = await panel._yswbApi('/api/marks/since?rev=' + rev + '&map_id=' + mid);
        if (s.full || (s.changes && s.changes.length)) {
          // 已经拿到响应了,直接就地应用,不再多发一次请求
          applyDelta(s);
          await afterDelta(s.full ? '全量对齐' : '有更新');
        } else {
          rev = s.rev;
          // 上一轮没写完的米哈游差量接着写(每轮上限 60 条)
          if (mhyApply.left > 0) await afterDelta('继续写米哈游');
          else draw();       // 后台标签页 rAF 会被节流,这里直接补画一次
        }
      } catch (e) {
        say('⚠ ' + String(e.message).split('\n')[0] + '(会继续重试)');
      }
    }

    /** 应用一份 /api/marks/since 的响应 */
    function applyDelta(s) {
      if (s.full) {
        byKey = new Map();
        for (const m of (s.marks || [])) byKey.set(m.source + ':' + m.point_id, m);
      } else {
        for (const c of (s.changes || [])) byKey.set(c.source + ':' + c.point_id, c);
      }
      rev = s.rev;
      marks = [...byKey.values()];
      lastFull = !!s.full;
      lastDelta = s.full ? byKey.size : (s.changes || []).length;
    }

    async function afterDelta(why) {
      lastApply = await applyNativeV3();
      mhyApply = await applyNativeMhy();
      // 2026-09-25 进行中状态停用(数据已并入未完成):状态行不再报「进行中 N」
      const onN = marks.filter((x) => x.state !== 'none').length;
      const js = lastApply;
      let extra = '';
      if (site === 'v3') {
        extra = ' · 站点 开' + js.added + '/关' + js.removed
          + (js.manual ? '/待加载 ' + js.manual : '') + (js.miss ? '/失败 ' + js.miss : '');
      } else if (mhyApply.err) {
        extra = ' · ⚠ 米哈游:' + mhyApply.err;
      } else if (mhyApply.add || mhyApply.del || (mhyApply.bad && mhyApply.bad.length)
        || (mhyApply.gone && mhyApply.gone.length)) {
        extra = ' · 米哈游账号 标记+' + mhyApply.add + '/取消-' + mhyApply.del
          + (mhyApply.left ? '(还剩 ' + mhyApply.left + ' 条)' : '')
          + (mhyApply.gone && mhyApply.gone.length
            ? ' · 🗑 米哈游上已删除 ' + mhyApply.gone.length + ' 个点(不再重试):'
              + mhyApply.gone.slice(0, 3).join(',') : '')
          + (mhyApply.bad && mhyApply.bad.length
            ? ' · ❌ 写不进去 ' + mhyApply.bad.length + ' 条:' + mhyApply.bad.slice(0, 3).join(' | ') : '')
          + (mhyApply.refreshed ? ' · 页面已重画' : ' · 页面未自动重画,刷新一下');
      } else if (mhyApply.off) {
        extra = ' · ⚠ 米哈游写回开关【关】'
          + (mhyApply.pending ? ',有 ' + mhyApply.pending + ' 条待写回' : '(当前没差量)')
          + ' —— 点「☁ 写回米哈游账号」';
      } else if (mhyApply.cur) {
        extra = ' · 米哈游账号一致(' + mhyApply.cur + ' 个已标记)';
      } else {
        extra = ' · 米哈游:还没取到账号状态';
      }
      say('✅ rev ' + rev + (lastFull ? ' · 全量' + lastDelta : ' · 增量 ' + lastDelta)
        + ' · 已标记 ' + onN + extra
        + (why ? ' · ' + why : ''));
      scheduleDraw();
    }

    function bindMap() {
      try {
        const m = lib.map();
        if (m.__yswbLiveBound) return;
        m.__yswbLiveBound = true;
        m.on('move zoom', scheduleDraw);
        m.on('moveend zoomend', scheduleDraw);
      } catch { /* 地图还没就绪,定时器里再试 */ }
    }

    async function start(silent) {
      try { await panel._yswbApi('/api/health'); } catch (e) {
        if (!silent) say('❌ 需要本地服务(server\\start.cmd):' + String(e.message).split('\n')[0]);
        return false;
      }
      on = true;
      const btn = $('yswb-live');
      if (btn) { btn.textContent = '🔔 实时标记同步:开'; btn.style.background = '#2e7d5b'; }
      try { localStorage.setItem('yswb_live_on', '1'); } catch { /* 忽略 */ }
      showBtnPaint();
      bindMap();
      syncedMapId = curMapId();
      try { await pull('首次对齐'); } catch (e) { say('⚠ ' + String(e.message).split('\n')[0]); }
      timer = setInterval(() => { bindMap(); tick(); }, 1500);
      return true;
    }
    function stop() {
      on = false;
      clearInterval(timer); timer = null;
      const btn = $('yswb-live');
      if (btn) { btn.textContent = '🔔 实时标记同步:关'; btn.style.background = ''; }
      try { localStorage.setItem('yswb_live_on', '0'); } catch { /* 忽略 */ }
      marks = []; rev = 0;
      byKey = new Map();
      const w = wrapEl(); if (w) w.innerHTML = '';
      showBtnPaint();
      say('已关闭(自绘状态层已清空;站点自己的标记不受影响)');
    }

    /* ---- 展示状态标签(单独开关)----
       同步开着但不想让图上盖一层标签时关掉它:数据照常同步,只是不画。 */
    function showBtnPaint() {
      const b = $('yswb-showmarks');
      if (!b) return;
      b.textContent = '🏷 展示状态标签:' + (showMarks ? '开' : '关');
      b.style.background = showMarks ? '#2e7d5b' : '';
      b.style.opacity = on ? '' : '.55';       // 同步没开时点它只会给个提示,不禁用
    }
    $('yswb-showmarks').addEventListener('click', () => {
      showMarks = !showMarks;
      try { localStorage.setItem('yswb_show_marks', showMarks ? '1' : '0'); } catch { /* 忽略 */ }
      showBtnPaint();
      if (!on) { say('同步还没开 —— 这个开关只管"画不画",先开上面的「🔔 实时标记同步」'); return; }
      scheduleDraw();
      say(showMarks ? '🙈 已开启:图上会画 ✅/⏳ 状态标签'
        : '🙈 已隐藏状态标签(同步照常跑,点的状态还会写回本地库/账号;再点一下就能显示回来)');
    });

    $('yswb-live').addEventListener('click', async () => {
      if (on) { stop(); return; }
      if (await start(false)) say('已开启:每秒检查一次本地库,标记一变就同步到这张图');
    });

    /* ---- 米哈游账号写回(单独开关,默认关)—— 这会真的改你账号上的标注 ---- */
    function mhyBtnPaint() {
      const b = $('yswb-mhywrite');
      if (!b) return;
      b.textContent = '☁ 写回米哈游账号:' + (mhyWriteOn ? '开' : '关');
      b.style.background = mhyWriteOn ? '#2e7d5b' : '';
    }

    async function mhyTest() {
      try {
        const mid = Number(curMapId());
        const cur = await fetchMhyMarked(mid);
        const want = new Set(marks.filter((m) => m.source === 'mhy' && m.point_id != null && m.state !== 'none')
          .map((m) => Number(m.point_id)));
        let diff = 0;
        for (const id of want) if (!cur.has(id)) diff++;
        for (const id of cur) if (!want.has(id)) diff++;
        return { ok: true, msg: 'map ' + mid + ' 账号上已标记 ' + cur.size + ' 个,与本地库差 ' + diff + ' 个' };
      } catch (e) { return { ok: false, msg: String(e.message) }; }
    }

    $('yswb-mhytest').addEventListener('click', async () => {
      say('测试中…');
      const t = await mhyTest();
      say(t.ok ? '✅ 米哈游标注接口可用(已登录)· ' + t.msg
        : '❌ ' + t.msg + ' —— 需要先在页面右上角登录米哈游账号');
    });

    $('yswb-mhywrite').addEventListener('click', async () => {
      if (mhyWriteOn) {
        mhyWriteOn = false;
        try { localStorage.setItem('yswb_mhy_write', '0'); } catch { /* 忽略 */ }
        mhyBtnPaint();
        say('已关闭:不再改动你米哈游账号上的标注(本地库和图上自绘层不受影响)');
        return;
      }
      if (!on) { say('先把上面的「🔔 实时标记同步」打开,它才有库里的状态可写'); return; }
      say('先只读一次,确认登录与接口…');
      const t = await mhyTest();
      if (!t.ok) { say('❌ 开不了:' + t.msg); return; }
      mhyWriteOn = true;
      try { localStorage.setItem('yswb_mhy_write', '1'); } catch { /* 忽略 */ }
      mhyBtnPaint();
      say('已开启 · ' + t.msg + ' · 正在把差量写回账号…');
      await afterDelta('米哈游写回已开');
    });
    mhyBtnPaint();
    showBtnPaint();

    // 上次开着的话,自动恢复(网页端常驻,不用每次手点)
    if (localStorage.getItem('yswb_live_on') === '1') {
      setTimeout(() => { start(true).then((ok) => { if (!ok) stop(); }); }, 2600);
    }
    console.log('[yswb] 实时标记同步已就绪(面板「截图定位」上方)');
  })();
}
