/** spot 抓取 / 清单逐跳(两站通用)
 */
export function spots(ctx) {
  const { conv, site, map, ready, lib, panel, $or } = ctx;

  /* ---------- spot 抓取 / 清单逐跳(两站通用) ---------- */
  (function spotsUI() {
    const W = (typeof L !== 'undefined' && L && L.ready) ? L : lib; // 统一点位/跳转入口
    const wsite = W.site || site;
    const wconv = W.conv || conv;

    const box = document.createElement('div');
    box.style.cssText = 'margin-top:8px;border-top:1px dashed #2c3a55;padding-top:6px';
    box.innerHTML =
      '<details style="font-size:11px">' +
      '<summary style="cursor:pointer;color:#b7c6de;user-select:none">⚡ spot 抓取</summary>' +
      (wsite === 'mhy'
        ? '<div class="r"><input id="yswb-kinds" value="17490" placeholder="kind_ids 逗号分隔,如 17490,xxxx"/></div>' +
          '<div class="btns"><button class="go" id="yswb-fetch" style="flex:2">拉取 spot 并复制清单</button></div>' +
          '<div class="mode" id="yswb-flog">—</div>'
        : '') +
      '<div class="mode" id="yswb-cinfo">已停用「清单逐跳」:现在由手机悬浮框的附近点位卡片驱动</div>' +
      '</details>';
    panel.querySelector('.b').appendChild(box);

    const $B = (id) => $or(panel, id);
    const getFl = $B('yswb-flog');
    const kindsIn = $B('yswb-kinds');
    const pasteIn = $B('yswb-paste');
    const cinfo = $B('yswb-cinfo');

    /* 解析:每行 名称(可选),x,y[,id,…];兼容逗号/Tab/空格 */
    function parseList(text) {
      const out = [];
      for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const toks = line.split(/[\t,，\s]+/).filter(Boolean);
        if (!toks.length) continue;
        let name = '', nums = [];
        for (const tk of toks) {
          const n = Number(tk);
          if (Number.isFinite(n)) nums.push(n);
          else if (!nums.length) name = (name ? name + ' ' : '') + tk;
        }
        if (nums.length >= 2) out.push({ name, x: nums[0], y: nums[1] });
      }
      return out;
    }
    let list = [], cur = -1;

    /* Hilbert 曲线索引(2 的幂网格) */
    function hilbertIndex(x, y, n) {
      let d = 0;
      for (let s = n >> 1; s > 0; s >>= 1) {
        const rx = (x & s) ? 1 : 0, ry = (y & s) ? 1 : 0;
        d += s * s * ((3 * rx) ^ ry);
        if (!ry) {
          if (rx) { x = n - 1 - x; y = n - 1 - y; }
          const t = x; x = y; y = t;
        }
      }
      return d;
    }
    /* Hilbert 排序:相邻的两行在空间上相邻,不会出现横向大跨度跳行 */
    function hilbertSort(arr) {
      if (arr.length < 2) return arr.slice();
      const xs = arr.map((o) => o.x), ys = arr.map((o) => o.y);
      const minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
      const minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
      const rX = (maxX - minX) || 1, rY = (maxY - minY) || 1;
      const N = 128; // 分辨率越高步长越短(128 分格时相邻行间距≈全程/128)
      const key = (o) => {
        const px = Math.min(N - 1, Math.floor(((o.x - minX) / rX) * N));
        const py = Math.min(N - 1, Math.floor(((o.y - minY) / rY) * N));
        return hilbertIndex(px, py, N);
      };
      return arr.slice().sort((A, B) => key(A) - key(B) || A.x - B.x);
    }
    /* 有名字的在前,无名字的在后;各自内部按 Hilbert(空间相邻)排序 */
    function orderSpots(arr) {
      const named = [], others = [];
      arr.forEach((o) => (o.name && String(o.name).trim() ? named : others).push(o));
      return hilbertSort(named).concat(hilbertSort(others));
    }

    function info() {
      cinfo.textContent = list.length
        ? (cur + 1) + '/' + list.length + (list[cur] && list[cur].name ? ' · ' + list[cur].name : '')
        : '清单为空';
      $B('yswb-goto').textContent = list.length ? '跳 ' + (cur + 1) + '/' + list.length : '跳 0/0';
    }
    async function jumpSpot(it) {
      if (wsite === 'v3') { // 米哈游 x_pos/y_pos → v3 原生 a/b
        const v = wconv.mhyToV3(it.y, it.x);
        await W.v3(v.a, v.b, { animate: true, duration: 0.5 });
      } else {
        await W.game(it.x, it.y, { animate: true, duration: 0.5 });
      }
    }
    async function go(i) {
      if (!list.length) { cinfo.textContent = '先粘贴坐标清单'; return; }
      if (i < 0) i = list.length - 1;
      if (i >= list.length) i = 0;
      cur = i; info();
      try { await jumpSpot(list[cur]); }
      catch (e) { cinfo.textContent = '跳转失败:' + e.message; }
    }
    $B('yswb-prev').addEventListener('click', () => go(cur - 1));
    $B('yswb-next').addEventListener('click', () => go(cur + 1));
    $B('yswb-goto').addEventListener('click', () => go(list.length ? (cur < 0 ? 0 : cur) : -1));
    $B('yswb-sort').addEventListener('click', () => {
      if (!list.length) { cinfo.textContent = '先粘贴坐标清单'; return; }
      list = orderSpots(list);
      cur = list.length ? 0 : -1;
      pasteIn.value = list.map((o) => [o.name, o.x, o.y].join('\t')).join('\n');
      info();
    });
    pasteIn.addEventListener('input', () => { list = parseList(pasteIn.value); cur = list.length ? 0 : -1; info(); });

    /* 供同步区块调用:把外部生成的清单直接灌进逐跳框 */
    panel._yswbSetList = (text) => {
      pasteIn.value = text;
      list = parseList(text);
      cur = list.length ? 0 : -1;
      info();
      if (list.length) cinfo.textContent = '已载入 ' + list.length + ' 条 · 点“下一处”逐处核对';
    };
    /* 供“单击标记”调用:标记成功后自动跳到清单里的下一处 */
    panel._yswbNext = () => (list.length ? go(cur + 1) : null);
    panel._yswbAutoNext = false;
    panel._yswbListInfo = () => ({ len: list.length, cur: cur + 1 });

    if (wsite === 'mhy' && getFl) {
      $B('yswb-fetch').addEventListener('click', async () => {
        getFl.textContent = '拉取中…';
        try {
          const mapId = ((location.hash || '').match(/\/map\/(\d+)/) || [null, '2'])[1];
          const kindIds = String(kindsIn.value || '17490').split(/[,，\s]+/).filter(Boolean).map(String);
          if (!kindIds.length) throw new Error('kind_ids 为空');
          const r = await fetch(
            'https://api-takumi.mihoyo.com/common/map_user/ys_obc/v1/map/spot/get_map_spots_by_kinds',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'include',
              body: JSON.stringify({ map_id: String(mapId), kind_ids: kindIds, app_sn: 'ys_obc', lang: 'zh-cn' }),
            });
          const j = await r.json();
          if (j.retcode !== 0) throw new Error('retcode=' + j.retcode + ' ' + (j.message || ''));
          const spots = [];
          const byKind = (j.data && j.data.spots) || {};
          for (const k of Object.keys(byKind)) {
            for (const s of byKind[k].list || []) spots.push(s);
          }
          if (!spots.length) throw new Error('该 kind 无 spot');
          // 排序:有名字的在前;再按方形区块归类,同区块上下相邻
          const rows = orderSpots(spots.map((s) => ({ name: s.name, x: +s.x_pos, y: +s.y_pos, _s: s })));
          const text = rows.map((r) => [r._s.name, r._s.x_pos, r._s.y_pos, r._s.id, r._s.kind_id].join('\t')).join('\n');
          const nNamed = rows.filter((r) => r.name).length;
          try {
            await navigator.clipboard.writeText(text);
            getFl.textContent = '已复制 ' + rows.length + ' 条(有名称 ' + nNamed + ')→ 切到 v3 粘贴逐跳';
          } catch {
            getFl.textContent = '剪贴板被拒,清单已填到下方输入框';
          }
          pasteIn.value = text;
          list = parseList(text); cur = list.length ? 0 : -1; info();
        } catch (e) {
          getFl.textContent = '失败:' + e.message;
        }
      });
    }
  })();
}
