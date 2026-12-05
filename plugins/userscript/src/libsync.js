/** 本地库同步:上传标注 / 服务端抓取 / 自动配对 / 补匹配 / 镜像对齐
 */
export function libsync(ctx) {
  const { site, map, done, panel, $or, st } = ctx;


  /* ---------- 本地 SQLite 库同步 ----------
     本脚本运行在页面主世界(@grant none),直连 127.0.0.1 属于「本地网络访问(LNA)」,
     Chrome/Edge 首次会弹「访问本地网络」询问 —— 必须点允许,点拒绝后可在
     地址栏左侧图标 → 本地网络 → 允许 里改回来。 */
  (function syncUI() {
    const SYNC_BASE = localStorage.getItem('yswb-sync-base') || 'http://127.0.0.1:8787';

    async function api(path, body) {
      let r;
      try {
        r = await fetch(SYNC_BASE + path, {
          method: body ? 'POST' : 'GET',
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        // 连不上:failure 只可能是「服务没开」或「浏览器拦了本地网络」
        throw new Error('连不上 ' + SYNC_BASE + '\n' +
          '① 先双击 server\\start.cmd 启动本地服务;\n' +
          '② 浏览器若弹「访问本地网络」询问,必须点【允许】;\n' +
          '   点过拒绝的话:地址栏左侧图标 → 本地网络 → 允许,再点下面「重试连接」');
      }
      const j = await r.json().catch(() => null);
      if (!j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
      return j;
    }

    const box = document.createElement('div');
    box.style.cssText = 'margin-top:8px;border-top:1px dashed #2c3a55;padding-top:6px';
    box.innerHTML =
      '<details style="font-size:11px">' +
      '<summary style="cursor:pointer;color:#b7c6de;user-select:none">💾 本地库同步(SQLite)</summary>' +
      '<div class="btns"><button class="go" id="yswb-syncup">上传我的标注</button></div>' +
      '<div class="btns"><button id="yswb-synccrawl">服务端抓取本站在线点位</button></div>' +
      '<div class="btns"><button id="yswb-synclink">自动配对两站</button></div>' +
      '<div class="btns"><button id="yswb-linkdesc">🔍 描述+距离 补匹配</button></div>' +
      (site === 'mhy'
        ? '<div class="r"><label>优先</label><select id="yswb-dcprio">' +
          '<option value="chest-unmatched">未配对的宝箱</option>' +
          '<option value="unmatched">所有未配对的(三类)</option>' +
          '<option value="scoped">关注三类</option>' +
          '<option value="all">全部点位</option>' +
          '</select></div>' +
          '<div class="r"><label>描述</label><input id="yswb-dcdelay" value="250" title="每条之间的间隔(毫秒)" />' +
          '<input id="yswb-dclimit" value="0" title="本次最多抓多少条,0 = 不限" /></div>' +
          '<div class="btns"><button class="go" id="yswb-dcrun">📝 补点位描述(服务端)</button><button id="yswb-dcstop">⏹ 停</button></div>' +
          '<div class="mode" id="yswb-dclog">走 /v1/map/point/info(免登录),在服务端后台跑,关掉页面也会继续</div>' +
          '<div class="btns"><button id="yswb-spotrun">🗂 抓标点(需登录)</button><button id="yswb-spotstop">⏹ 停</button></div>' +
          '<div class="mode" id="yswb-spotlog">标点是另一套数据:玩家自建标点的备注、名称/昵称</div>'
        : '') +
      '<div class="mode" id="yswb-synclog">首次点击会弹出「访问本地网络」询问,点允许即可</div>' +
      '</details>';
    panel.querySelector('.b').appendChild(box);

    const $S = (id) => $or(panel, id);
    const slog = $S('yswb-synclog');
    const say = (t) => { slog.textContent = t; };
    panel._yswbApi = api;   // 供同步模式复用

    $S('yswb-syncping').addEventListener('click', async () => {
      say('连接中…');
      try {
        const h = await api('/api/health');
        const s = await api('/api/stats');
        say('✅ 已连接 ' + h.db + '\n点位 mhy ' + s.counts.mhy_point + ' / v3 ' + s.counts.v3_point +
          ' · 标注 ' + s.counts.my_mark + ' · 映射 ' + s.counts.point_map);
      } catch (e) { say('❌ ' + e.message); }
    });

    $S('yswb-syncstats').addEventListener('click', async () => {
      say('查询中…');
      try {
        const s = await api('/api/stats');
        const top = (s.mhyByLabel || []).slice(0, 3).map((x) => x.name + ' ' + x.c).join(', ');
        say('mhy ' + s.counts.mhy_point + ' · v3 ' + s.counts.v3_point + ' · 标注 ' + s.counts.my_mark +
          '(已标 ' + s.marks.mhy + '/' + s.marks.v3 + ') · 映射 ' + s.counts.point_map + '\n米哈游大类:' + top);
      } catch (e) { say('❌ ' + e.message); }
    });

    // 服务端抓取(两站公开接口,服务端直连,无需登录)
    $S('yswb-synccrawl').addEventListener('click', async () => {
      say('服务端抓取中…(全量约 1 分钟,勿关服务窗口)');
      try {
        const mapId = ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
        const res = site === 'mhy'
          ? await api('/api/crawl/mhy', { mapId: Number(mapId) })
          : await api('/api/crawl/v3', {});
        say('写入 ' + res.written + ' 条\n' + (res.logs || []).slice(-3).join('\n'));
      } catch (e) { say('❌ ' + e.message); }
    });

    $S('yswb-synclink').addEventListener('click', async () => {
      say('配对中…');
      try {
        const res = await api('/api/link/auto', { tol: 10, gate: true, overwrite: true, scopes: ['chest', 'challenge', 'oculus'] });
        say('生成候选配对 ' + res.candidates + ' 条,写入 ' + res.written + ' 条\n' +
          '同名 ' + res.titleMatched + ' · 门控丢弃 ' + res.gateRejected);
      } catch (e) { say('❌ ' + e.message); }
    });

    // 待核对清单:同名优先 + 距离升序,直接灌进逐跳框(两站都能用同一份清单)
    $S('yswb-worklist').addEventListener('click', async () => {
      say('取清单中…');
      try {
        const scopes = $S('yswb-wlscope').value;
        const n = Math.max(1, Math.min(20000, Number($S('yswb-wlnum').value) || 500));
        const w = await api('/api/worklist?limit=' + n + '&scopes=' + scopes + '&order=default');
        if (!w.rows.length) { say('库里还没有该范围的配对,先点上面「自动配对两站」'); return; }
        const text = w.rows.map((r) => [
          '[' + r.scope + '] ' + (r.mhy_title || r.mhy_label || ''),
          (+r.x_pos).toFixed(2), (+r.y_pos).toFixed(2), r.mhy_id, r.v3_id, r.distance,
        ].join('\t')).join('\n');
        if (!panel._yswbSetList) throw new Error('逐跳清单框未就绪,刷新页面重试');
        panel._yswbSetList(text);
        const same = (w.byMatch.find((x) => x.k === 'same-name') || {}).n || 0;
        say('✅ 已载入 ' + w.rows.length + ' / ' + w.total + ' 条(同名 ' + same + ' 条在前)\n' +
          '展开上面「spot 抓取 / 清单逐跳」点「下一处」开始;两站用同一份清单,坐标会自动换算');
      } catch (e) { say('❌ ' + e.message); }
    });

    /* ---------- 我的标注差集清单:一键生成 → 灌进逐跳框 → 标记后自动跳下一处 ---------- */
    let autoNext = false;
    function setAutoNext(v) {
      autoNext = !!v;
      panel._yswbAutoNext = autoNext;
      const b = $S('yswb-autonext');
      if (b) { b.textContent = '⏭ 标记后自动跳:' + (autoNext ? '开' : '关'); b.style.background = autoNext ? '#2e7d5b' : ''; }
    }
    $S('yswb-autonext').addEventListener('click', () => {
      setAutoNext(!autoNext);
      say(autoNext ? '已开启:在 v3 开「单击标记」后,每标记成功一次就自动跳清单下一处' : '已关闭自动跳转');
    });

    async function loadDiff(kind) {
      const what = kind === 'v3missing' ? '已关联但 v3 未标' : 'mhy 已标但没关联';
      say('正在生成「' + what + '」清单…');
      try {
        const scopes = $S('yswb-wlscope').value;
        const n = Math.max(1, Math.min(20000, Number($S('yswb-wlnum').value) || 2000));
        // 按**当前这张图**取差集,别写死 map 2 —— 否则在旧日之海生成的是提瓦特的清单
        const mapId = ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
        const d = await api('/api/marks/diff?type=' + kind + '&scopes=' + scopes + '&map_id=' + mapId + '&limit=' + n);
        if (!d.rows || !d.rows.length) { say('🎉 没有符合条件的点位(共 0 条)'); return; }
        const clean = (t) => String(t == null ? '' : t).replace(/\s+/g, '_') || '?';
        const text = d.rows.map((r) => {
          const nm = clean(r.mhy_title || r.mhy_label) + (r.v3_title ? '|' + clean(r.v3_title) : '');
          let tag = '[' + (r.scope || '?') + ']';
          return [tag + nm, (+r.x_pos).toFixed(2), (+r.y_pos).toFixed(2),
            r.mhy_id, r.v3_id == null ? '' : r.v3_id].join('\t');
        }).join('\n');
        if (!panel._yswbSetList) throw new Error('逐跳清单框未就绪,刷新页面重试');
        panel._yswbSetList(text);
        try { $S('yswb-sort').click(); } catch { /* 排序失败不影响使用 */ }
        setAutoNext(true);
        say('✅ 「' + what + '」已载入 ' + d.rows.length + ' / ' + d.total + ' 条(已按空间顺序排序)\n' +
          (kind === 'v3missing'
            ? '在 v3 页面开「单击标记」,点「下一处」开始;标一个自动跳下一个'
            : '这批 v3 没有对应点位,逐处看过后自行决定是否补录'));
      } catch (e) { say('❌ ' + e.message); }
    }
    $S('yswb-diffa').addEventListener('click', () => loadDiff('unlinked'));
    $S('yswb-diffb').addEventListener('click', () => loadDiff('v3missing'));

    const readJson = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; } };
    /** 本地(v3)当前标记的 id 列表:marked_layers + marked_timelayers 合并去重 */
    const localV3Ids = () => [...new Set([].concat(readJson('marked_layers', []), readJson('marked_timelayers', []))
      .map((x) => (typeof x === 'object' && x ? x.id : x)).filter((x) => x != null))];

    /** 拉米哈游账号里“我标注过的点位” id:
     *  页面是按地区逐个查的(...mark_map_point_list?map_id=2&area_id=11),
     *  所以先试不带 area_id,拿不到再按库里出现过的 area_id 逐个拉,按点位 id 去重。 */
    async function fetchMhyAccountMarks(mapId) {
      const MHY_BASE = 'https://api-takumi.mihoyo.com/common/map_user/ys_obc';
      const byId = new Map();
      let notLogged = false, queries = 0, lastErr = null;
      async function pull(areaId) {
        const url = MHY_BASE + '/v1/map/point/mark_map_point_list?map_id=' + mapId +
          (areaId != null ? '&area_id=' + areaId : '') + '&app_sn=ys_obc&lang=zh-cn';
        const r = await fetch(url, { credentials: 'include' });
        const j = await r.json();
        queries++;
        if (j.retcode === -2004) { notLogged = true; return 0; }
        if (j.retcode !== 0) { lastErr = 'retcode=' + j.retcode + ' ' + (j.message || ''); return 0; }
        const list = (j.data && (j.data.list || j.data.point_list)) || [];
        for (const it of list) {
          const id = (it && typeof it === 'object') ? (it.point_id ?? it.id) : it;
          if (id != null && !byId.has(id)) byId.set(id, it);
        }
        return list.length;
      }
      const all = await pull(null);
      if (!notLogged && !all) {
        let areaIds = [];
        try {
          const q = await api('/api/query', {
            sql: "SELECT DISTINCT area_id AS a FROM mhy_point WHERE map_id='" + mapId +
              "' AND area_id IS NOT NULL ORDER BY area_id",
          });
          areaIds = q.rows.map((x) => x.a);
        } catch { /* 本地服务不可用则退化为常见地区号 */ }
        if (!areaIds.length) areaIds = Array.from({ length: 20 }, (_, i) => i + 1);
        for (const aid of areaIds) { await pull(aid); if (notLogged) break; }
      }
      return { ids: [...byId.keys()], notLogged, lastErr, queries };
    }

    /* 上传我的标注 —— 默认**只增不删**:把当前标记的点写成 marked=1,
       并报告“库里有、本地却没有”的条数,但**不擅自取消**。
       原因:本地 localStorage 可能被清过、或你在另一个浏览器/设备上标过,
       自动镜像会把这些全判成“已取消”(实测一次就误取消了 1149 条)。
       真要取消库里多余的,用下面独立的「🧹 镜像对齐」按钮(需二次确认)。 */
    async function uploadMarks(source, ids, mapId) {
      const local = new Set(ids.map(String));
      const have = await api('/api/marks/ids?source=' + source + '&marked=1&map_id=' + mapId);
      const haveSet = new Set((have.ids || []).map(String));
      const added = [...local].filter((x) => !haveSet.has(x));
      const onlyInDb = [...haveSet].filter((x) => !local.has(x));
      let unknown = 0;
      if (added.length) {
        const r1 = await api('/api/marks/ids', { source, ids: added, map_id: mapId, marked: 1 });
        unknown = r1.unknown || 0;
      }
      return { added: added.length, onlyInDb: onlyInDb.length, unknown, total: local.size, dbMarked: haveSet.size };
    }

    /** 镜像对齐:把库里“本地已经没标记”的置为 marked=0(破坏性,需要二次确认) */
    async function mirrorAlign(source, ids, mapId) {
      const local = new Set(ids.map(String));
      const have = await api('/api/marks/ids?source=' + source + '&marked=1&map_id=' + mapId);
      const removed = (have.ids || []).map(String).filter((x) => !local.has(x));
      if (removed.length) await api('/api/marks/ids', { source, ids: removed, map_id: mapId, marked: 0 });
      return { removed: removed.length, total: local.size };
    }

    $S('yswb-syncup').addEventListener('click', async () => {
      say('读取标注中…');
      try {
        const mapId = ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
        if (site === 'v3') {
          const ids = localV3Ids();
          const r = await uploadMarks('v3', ids, String(mapId));
          say('✅ v3 上传:本地标记 ' + r.total + ' 个 · 新增 ' + r.added + ' · 库里已有 ' + r.dbMarked + ' 个' +
            (r.onlyInDb ? '\n⚠ 库里有 ' + r.onlyInDb + ' 条本地没标记(可能是别的浏览器标的或本地存储被清过)' +
              ' —— 想按本地为准取消它们,点「🧹 镜像对齐」' : '') +
            (r.unknown ? '\n库中缺 ' + r.unknown + ' 个点位,先点“服务端抓取”' : ''));
        } else {
          const m = await fetchMhyAccountMarks(mapId);
          if (m.notLogged) { say('❌ retcode=-2004 请先登录:请在本页登录米哈游账号后再点上传'); return; }
          if (m.lastErr && !m.ids.length) throw new Error(m.lastErr);
          if (!m.ids.length) { say('账号里没有米哈游标注(查了 ' + m.queries + ' 次)'); return; }
          const r = await uploadMarks('mhy', m.ids, String(mapId));
          say('✅ mhy 上传:账号标记 ' + r.total + ' 个 · 新增 ' + r.added + ' · 库里已有 ' + r.dbMarked + ' 个' +
            (r.onlyInDb ? '\n⚠ 库里有 ' + r.onlyInDb + ' 条账号里没有的标记 —— 想按账号为准取消,点「🧹 镜像对齐」' : '') +
            '(接口查了 ' + m.queries + ' 次)' +
            (r.unknown ? '\n库中缺 ' + r.unknown + ' 个点位(坐标留空,点“服务端抓取”可补)' : ''));
        }
      } catch (e) { say('❌ ' + e.message); }
    });

    /* 镜像对齐:二次确认后才执行,避免“本地存储被清空”时一键把库里标记全取消 */
    let mirrorArmed = 0;
    let mirrorTimer = null;
    const MIRROR_IDLE = '🧹 镜像对齐(取消库里多余的标记)';
    $S('yswb-mirror').addEventListener('click', async () => {
      const mapId = ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
      const btn = $S('yswb-mirror');
      try {
        if (Date.now() - mirrorArmed > 8000) {
          const localCount = site === 'v3' ? localV3Ids().length : '(按米哈游账号为准)';
          const have = await api('/api/marks/ids?source=' + site + '&marked=1&map_id=' + mapId);
          mirrorArmed = Date.now();
          btn.textContent = '⚠ 再点一次确认(' + have.count + ' → ' + localCount + ')';
          btn.style.background = '#8a4b1f';
          say('镜像对齐会以“本地/账号当前标记”为准:库里 ' + have.count + ' 条标记里,本地没有的会被置为取消。\n' +
            '确认无误请在 8 秒内再点一次按钮(取消不删行,只是 marked=0,可恢复)。');
          clearTimeout(mirrorTimer);
          mirrorTimer = setTimeout(() => {
            mirrorArmed = 0;
            btn.textContent = MIRROR_IDLE;
            btn.style.background = '';
          }, 8000);
          return;
        }
        mirrorArmed = 0;
        clearTimeout(mirrorTimer);
        btn.textContent = '⏳ 对齐中…';
        let ids;
        if (site === 'v3') {
          ids = localV3Ids();
        } else {
          const m = await fetchMhyAccountMarks(mapId);
          if (m.notLogged) { btn.textContent = MIRROR_IDLE; btn.style.background = ''; say('❌ 需要先登录米哈游账号(-2004)'); return; }
          ids = m.ids;
        }
        const r = await mirrorAlign(site, ids, mapId);
        say('🧹 已对齐:以' + (site === 'v3' ? '本地 localStorage' : '米哈游账号') + '为准(本地/账号 ' + r.total + ' 条),' +
          '库里多余的 ' + r.removed + ' 条已置为取消(marked=0,可恢复)');
      } catch (e) {
        say('❌ ' + e.message.split('\n')[0]);
      }
      btn.textContent = MIRROR_IDLE;
      btn.style.background = '';
    });

    /* 描述+距离 补匹配:给“坐标/分类都对不上”的点位再找一轮(默认只补未配对的) */
    if ($S('yswb-linkdesc')) {
      $S('yswb-linkdesc').addEventListener('click', async () => {
        say('描述补匹配中…');
        try {
          const r = await api('/api/link/desc', { apply: true, tol: 30, minSim: 0.35 });
          say('扫描 ' + r.scannedMhy + ' 个有描述的未配对点 · 新增配对 ' + r.written + ' 条\n' +
            '分档:相似≥0.55 ' + r.bySim + ' · 0.35~0.55 ' + r.bySim35 + ' · 纯同名 ' + r.byNameOnly);
        } catch (e) { say('❌ ' + e.message.split('\n')[0]); }
      });
    }

    /* ---- 米哈游点位描述:交给服务端后台爬 ----
       正确接口是 /v1/map/point/info?point_id=<官方点位id>(免登录,实测两个域名都通),
       data.info.content 就是描述,还带 img / author_name / area_id / correct_user_list。
       (之前用的 get_map_spot_detail 是按「标点 spot id」查的,拿点位 id 只会得到全 0 空壳。)
       服务端跑的好处:不用开着页面、不限速太狠、可中断续跑。 */
    if (site === 'mhy') {
      const dlog = $S('yswb-dclog');
      const dsay = (t) => { dlog.textContent = t; };
      let poll = null;

      const showJob = (j, p) => {
        if (!j) return;
        const line = '已抓 ' + (j.done || 0) + ' · 有描述 ' + (j.withContent || 0) + ' · 失败 ' + (j.failed || 0) +
          (p ? ' · 剩余 ' + p.pending : '');
        dsay((j.running ? '⏳ ' : '✅ ') + line + '\n' + (j.lastMsg || ''));
      };
      const startPoll = () => {
        if (poll) return;
        poll = setInterval(async () => {
          try {
            const r = await api('/api/points/mhy/desc-crawl');
            showJob(r.job, r.progress);
            if (!r.job || !r.job.running) { clearInterval(poll); poll = null; showJob(r.job, r.progress); }
          } catch (e) {
            clearInterval(poll); poll = null; dsay('❌ ' + e.message.split('\n')[0]);
          }
        }, 2000);
      };

      $S('yswb-dcrun').addEventListener('click', async () => {
        try {
          const delay = Math.max(80, Number($S('yswb-dcdelay').value) || 250);
          const limit = Math.max(0, Number($S('yswb-dclimit').value) || 0);
          dsay('启动中…');
          const r = await api('/api/points/mhy/desc-crawl', { delay, limit, priority: ('yswb-dcprio').value });
          if (r.note) dsay('已在跑,正在显示进度…');
          const st = await api('/api/points/mhy/desc-crawl');
          showJob(st.job, st.progress);
          startPoll();
        } catch (e) { dsay('❌ ' + e.message.split('\n')[0]); }
      });
      $S('yswb-dcstop').addEventListener('click', async () => {
        try { const r = await api('/api/points/mhy/desc-crawl/stop'); dsay('⏹ ' + (r.stopping ? '已请求停止' : r.note || '未在跑')); }
        catch (e) { dsay('❌ ' + e.message.split('\n')[0]); }
      });
      // 打开面板时若有任务在跑,自动接上进度
      api('/api/points/mhy/desc-crawl').then((r) => { if (r.job && r.job.running) { showJob(r.job, r.progress); startPoll(); } }).catch(() => {});
    }

    /* ---- 米哈游「标点」批量抓取(另一套数据,需登录)----
         GET  /v1/map/spot_kind/get_spot_kinds?map_id=2          → 分类列表
         POST /v1/map/spot/get_map_spots_by_kinds {kind_ids:[…]} → 该分类下全部标点
       结论(实测):官方点位(/v3/map/point/list,8.8 万条)本身**没有描述文本**,
       get_map_spot_detail 是按「标点(spot)id」查的 —— 拿 point id 去查会返回 retcode=0 但整个对象全 0/空。
       带 name / nick_name / content 的是「标点」,而且接口按分类批量返回,所以:
       几十次请求就能拉完(都要登录),不需要逐点查 8 万次。 */
    if (site === 'mhy') {
      const slog2 = $S('yswb-spotlog');
      const ssay = (t) => { slog2.textContent = t; };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const MHY_API = 'https://api-takumi.mihoyo.com/common/map_user/ys_obc';
      let spinning = false;

      async function mhyJson(url, opt) {
        const resp = await fetch(url, Object.assign({ credentials: 'include' }, opt || {}));
        return resp.json();
      }

      $S('yswb-spotstop').addEventListener('click', () => {
        if (spinning) { spinning = false; ssay('⏹ 已请求停止,当前分类跑完就停'); }
      });

      $S('yswb-spotrun').addEventListener('click', async () => {
        if (spinning) { ssay('已在跑,先点「⏹ 停」'); return; }
        const gap = 500;   // 标点按分类批量拉,分类之间固定 500ms 就够
        const mapId = ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
        spinning = true;
        let done = 0, fail = 0, total = 0, withContent = 0;
        try {
          ssay('取标点分类列表…');
          const kj = await mhyJson(MHY_API + '/v1/map/spot_kind/get_spot_kinds?map_id=' + mapId + '&app_sn=ys_obc&lang=zh-cn');
          if (kj.retcode === -2004) { ssay('❌ 需要登录米哈游账号(该接口返回 -2004)'); return; }
          if (kj.retcode !== 0) throw new Error('retcode=' + kj.retcode + ' ' + (kj.message || ''));
          const kinds = (kj.data && (kj.data.list || kj.data)) || [];
          if (!Array.isArray(kinds) || !kinds.length) { ssay('分类列表为空(可能没有自建标点分类)'); return; }
          ssay('分类 ' + kinds.length + ' 个,开始批量拉标点…');
          for (const k of kinds) {
            if (!spinning) break;
            const kid = k.id != null ? k.id : k.kind_id;
            const kname = k.name || k.kind_name || String(kid);
            try {
              const sj = await mhyJson(MHY_API + '/v1/map/spot/get_map_spots_by_kinds', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ map_id: String(mapId), kind_ids: [String(kid)], app_sn: 'ys_obc', lang: 'zh-cn' }),
              });
              if (sj.retcode === -2004) { ssay('❌ 需要登录米哈游账号'); spinning = false; break; }
              if (sj.retcode !== 0) throw new Error('retcode=' + sj.retcode + ' ' + (sj.message || ''));
              const byKind = (sj.data && sj.data.spots) || {};
              const list = Object.keys(byKind).reduce((acc, kk) => acc.concat((byKind[kk] && byKind[kk].list) || []), []);
              const spots = list.map((s) => Object.assign({}, s, { kind_id: kid, kind_name: kname }));
              if (spots.length) {
                await api('/api/spots/import', { spots, map_id: String(mapId), link: true });
                total += spots.length;
                withContent += spots.filter((s) => s.content && String(s.content).trim()).length;
              }
              done++;
              ssay('分类 ' + done + '/' + kinds.length + ' · 标点 ' + total + ' 条 · 有备注 ' + withContent +
                '\n当前:' + kname + ' → ' + spots.length + ' 条');
            } catch (e) {
              fail++;
              ssay('⚠ 分类 ' + kname + ' 失败:' + e.message.split('\n')[0] + '(继续下一个)');
            }
            await sleep(gap);
          }
          const st = await api('/api/spots/stats');
          ssay((spinning ? '✅ 全部完成' : '⏹ 已停止') + ':分类 ' + done + ' · 标点 ' + total + ' 条 · 有备注 ' + withContent +
            (fail ? ' · 失败 ' + fail : '') +
            '\n库里合计 ' + st.spots.total + ' 条(分类 ' + st.spots.kinds + ' · 玩家自建 ' + st.spots.user_made +
            ') · 已对上官方点位 ' + st.linked.n + ' 个');
        } catch (e) {
          ssay('❌ ' + e.message.split('\n')[0]);
        } finally { spinning = false; }
      });
    }
  })();
}
