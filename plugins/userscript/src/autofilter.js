/** 类目自动勾选
 */
export function autofilter(ctx) {
  const { site, map, $ } = ctx;


  /* ---------- v3 分类一键勾选:切到新区域也不用手动补勾 ----------
     实测结构:筛选器 = .item_selector_item(类目) > .item_option(单个选项),
     勾中状态就是 .item_option 上的 on 类,选中项进 Pinia main.selected_item_list。
     宝箱类目有「品质 / 形式」两页(切页换一整套选项),切区域也会换一整套,新选项默认不勾。 */
  (function autoFilter() {
    if (site !== 'v3') return;

    // 与服务端 SCOPE_RULES 保持一致的“三类”关键词
    const RE = /宝箱|藏物箱|地灵龛|宝匣|神瞳|玉髓|流明石|净光翎|旋曜玉帛|圣章石|苍灵鲤|影生翼滴|挑战|机关|解谜|谜|仙灵|火炬|立方|方碑|石碑|试炼/;
    const WHOLE_CAT = /^宝箱$/;          // 这类整个勾满(品质页/形式页都是宝箱)
    const PART_CAT = /^(见闻|活动)$/;    // 这类里只有名字命中的才勾(神瞳/地灵龛/宝箱…)
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const bar = document.createElement('div');
    bar.className = 'btns';
    bar.innerHTML = '<button class="go" id="yswb-psel">☑ 勾选三类点位</button>' +
      '<button id="yswb-pauto">🔁 切区自动勾:关</button>';
    const tip = document.createElement('div');
    tip.className = 'mode';
    tip.id = 'yswb-ptip';
    tip.textContent = '把宝箱/神瞳/挑战类的显示开关全部勾上;换区域后新选项默认不勾,开自动就会自动补齐';
    const row = document.createElement('div');
    row.className = 'r';
    row.innerHTML = '<label>宝箱视图</label><select id="yswb-pmode">' +
      '<option value="品质">宝箱品质(默认;形式类会被顶掉)</option>' +
      '<option value="形式">宝箱形式(品质类会被顶掉)</option>' +
      '</select>';
    const anchor = $('yswb-modules');
    anchor.appendChild(row);
    anchor.appendChild(bar);
    anchor.appendChild(tip);
    const say = (t) => { $('yswb-ptip').textContent = t; };

    const optName = (o) => {
      const t = o.querySelector('.item_option_title');
      if (t && t.textContent.trim()) return t.textContent.trim();
      const img = o.querySelector('img');
      const src = (img && (img.getAttribute('src') || img.src)) || '';
      try { return decodeURIComponent(src.split('/').pop() || '').replace(/\.png$/, ''); } catch { return ''; }
    };
    const allNames = () => [...document.querySelectorAll('.item_option')].map(optName).join('|');

    let added = 0, lastSig = '', timer = null, autoOn = false;

    const secByName = (nm) => [...document.querySelectorAll('.item_selector_item')]
      .find((s) => ((s.querySelector('.item_name') || {}).textContent || '').trim() === nm);
    const onCount = (sec) => (sec ? sec.querySelectorAll('.item_option.on').length : 0);

    /* 宝箱的「品质 / 形式」是互斥的两组:选了一组会把另一组已勾的统统清掉
       (站点源码 insert_selected_item:typeIdList 含 10 与含 11 的两组互踢),
       所以顺序很关键 —— 先勾见闻/活动里的三类,最后再勾宝箱,才不会被顶掉。 */
    async function pickChestView(mode) {
      const sec = secByName('宝箱');
      if (!sec) return null;
      const tabs = [...sec.querySelectorAll('.q-btn-toggle .block')].map((b) => b.closest('button')).filter(Boolean);
      const want = tabs.find((b) => (b.textContent || '').includes(mode));
      if (want && !/toggle_color/.test(want.className)) { want.click(); await sleep(420); }
      return secByName('宝箱');
    }
    async function clickAllOff(sec, filter, limit) {
      let n = 0;
      const tried = new Set();
      for (let g = 0; g < (limit || 150); g++) {
        if (!sec.isConnected) break;
        const o = [...sec.querySelectorAll('.item_option')]
          .find((x) => !x.classList.contains('on') && filter(x) && !tried.has(optName(x)));
        if (!o) break;
        tried.add(optName(o));
        o.click(); n++; await sleep(200);
      }
      return n;
    }

    async function sweep(verbose) {
      // 展开所有被折叠的类目
      [...document.querySelectorAll('.item_fold_btn')].filter((b) => !b.classList.contains('on')).forEach((b) => b.click());
      await sleep(300);
      let n = 0, skipped = [];

      // 1) 宝箱:按选定视图整组勾满(品质 / 形式二选一)
      const mode = ($('yswb-pmode') || {}).value || '品质';
      const chest0 = await pickChestView(mode);
      if (chest0) n += await clickAllOff(chest0, () => true);

      // 2) 见闻 / 活动:只勾名字命中的(神瞳、旋曜玉帛、玄月宝箱…)。
      //    若某一项属于“另一组”,点它会把宝箱那组顶掉 —— 那就撤回并补回宝箱,记一笔跳过。
      for (const sec of document.querySelectorAll('.item_selector_item')) {
        const cn = ((sec.querySelector('.item_name') || {}).textContent || '').trim();
        if (!PART_CAT.test(cn)) continue;
        const tried = new Set();
        for (let g = 0; g < 150; g++) {
          const o = [...sec.querySelectorAll('.item_option')]
            .find((x) => !x.classList.contains('on') && RE.test(optName(x)) && !tried.has(optName(x)));
          if (!o) break;
          const nm = optName(o);
          tried.add(nm);
          const before = onCount(secByName('宝箱'));
          o.click(); await sleep(200);
          if (onCount(secByName('宝箱')) < before) {          // 撞上互斥,撤回
            o.click(); await sleep(150);
            skipped.push(nm);
            const c2 = secByName('宝箱');
            if (c2) n += await clickAllOff(c2, () => true);   // 被顶掉的宝箱补回来
          } else n++;
        }
      }

      added += n; lastSig = allNames();
      if (verbose) {
        const tail = skipped.length ? '(' + skipped.length + ' 项属另一组,已跳过:' + skipped.slice(0, 3).join('/') + '…)' : '';
        say(n ? '✅ 补勾 ' + n + ' 项(累计 ' + added + ')' + tail : '✅ 三类选项已全部勾上,没有漏的' + tail);
      }
      return n;
    }

    $('yswb-psel').addEventListener('click', async () => {
      say('勾选中…(只勾当前打开的那一页)');
      try { await sweep(true); } catch (e) { say('❌ ' + e.message); }
    });

    const autoBtn = $('yswb-pauto');
    $('yswb-pauto').addEventListener('click', async () => {
      autoOn = !autoOn;
      autoBtn.textContent = '🔁 切区自动勾:' + (autoOn ? '开' : '关');
      autoBtn.style.background = autoOn ? '#2e7d5b' : '';
      if (!autoOn) { say('已关闭自动勾选'); return; }
      say('已开启:每 1.2s 检查一次筛选器,换了区域/出现新选项就自动补勾');
      try { await sweep(true); } catch (e) { say('❌ ' + e.message); }
    });

    // 只靠“选项名单变了”触发,避免和用户手点打架
    const iv = setInterval(() => {
      if (!autoOn) return;
      const s = allNames();
      if (s === lastSig || !s) return;
      lastSig = s;
      clearTimeout(timer);
      timer = setTimeout(() => { sweep(true).catch(() => {}); }, 900);
    }, 1200);
    window.addEventListener('beforeunload', () => clearInterval(iv));
    console.log('[yswb] v3 分类一键勾选已就绪(面板「本地库同步」里)');
  })();
}
