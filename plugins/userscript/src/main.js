/**
 * 原神双图工作台 —— 油猴脚本入口。
 *
 * 这里只做三件事:
 *   ① 共享核心(坐标换算 / 站点识别 / 找 Leaflet / 面板 DOM / lib / jump / paint)
 *   ② 依次启动各功能模块(每个模块一个文件,见 src/ 下的其余文件)
 *   ③ 收尾:modeHint / 定时 paint
 *
 * 功能模块统一收一个 `ctx`(就是核心那一堆名字),原来是闭包直接可见,
 * 现在显式解构出来 —— 只是把隐式依赖写明白,逻辑没动。
 */
import { spots } from './spots.js';
import { libsync } from './libsync.js';
import { idlabels } from './idlabels.js';
import { autofilter } from './autofilter.js';
import { screenshot } from './screenshot.js';
import { livemarks } from './livemarks.js';
import { drag } from './drag.js';

export function install() {
  /* ============ 坐标换算(v3 <-> 米哈游平面,双锚点拟合,残差<0.1) ============ */
  const S = 0.7496743260476404;
  const C_LAT = 2938.704591228009;
  const C_LNG = -1145.8587890335093;
  const conv = {
    v3ToMhy(a, b) { return { lat: S * b + C_LAT, lng: S * a + C_LNG }; },
    mhyToV3(lat, lng) { return { a: (lng - C_LNG) / S, b: (lat - C_LAT) / S }; },
  };

  /* ============ 站点识别(本脚本只会在两站触发) ============ */
  const host = location.hostname;
  const site = /mihoyo\.com|hoyolab\.com/i.test(host) ? 'mhy' : 'v3';
  const SITE_NAME = site === 'mhy' ? '米哈游官方地图' : '空荧酒馆 v3';

  /* ============ 找 Leaflet 实例(主世界;与页面同世界所以都能拿到) ============ */
  const isMap = (o) => !!o && typeof o === 'object' &&
    typeof o.setView === 'function' && typeof o.getCenter === 'function' &&
    o._leaflet_id != null;

  function findMap() {
    const r2 = document.querySelector('#root');
    if (r2 && r2.__vue__) {
      const seen = new Set(); let out = null;
      (function scan(vm, d) {
        if (!vm || seen.has(vm) || d > 90 || out) return;
        seen.add(vm);
        let m = null; try { m = vm.map; } catch {}
        if (isMap(m)) { out = m; return; }
        if (vm.$children) for (const c of vm.$children) { scan(c, d + 1); if (out) return; }
      })(r2.__vue__, 0);
      if (out) return out;
    }
    const a3 = document.querySelector('#q-app');
    if (a3 && a3.__vue_app__) {
      const seen = new Set();
      const stack = [a3.__vue_app__];
      while (stack.length && seen.size < 400000) {
        const o = stack.pop();
        if (!o || typeof o !== 'object' || seen.has(o)) continue;
        seen.add(o);
        if (isMap(o)) return o;
        let keys; try { keys = Object.keys(o); } catch { continue; }
        for (const k of keys) {
          if (k === 'window' || k === 'self' || k === 'globalThis') continue;
          let v; try { v = o[k]; } catch { continue; }
          if (v && typeof v === 'object') stack.push(v);
        }
      }
    }
    return null;
  }

  let cache = null;
  let containerSeen = null;
  function map() {
    const c = document.querySelector('.leaflet-container');
    if (cache && isMap(cache) && (containerSeen === c || (c && c._leaflet_id === cache._leaflet_id))) return cache;
    containerSeen = c;
    cache = findMap();
    if (!cache) throw new Error('地图尚未就绪(等页面地图显示后自动可用)');
    return cache;
  }
  function ready() { try { return !!map(); } catch { return false; } }
  function waitReady(ms) {
    const t0 = Date.now();
    return new Promise((res) => {
      (function once() {
        if (ready()) return res(true);
        if (Date.now() - t0 > (ms == null ? 10000 : ms)) return res(false);
        setTimeout(once, 250);
      })();
    });
  }
  const clamp = (m, z) => (z == null ? m.getZoom() : Math.min(m.getMaxZoom(), Math.max(m.getMinZoom(), +z)));
  const norm = (o, zoom, animate) => {
    let p = {};
    if (typeof o === 'number') p.zoom = o;
    else if (typeof o === 'boolean') p.animate = o;
    else if (o && typeof o === 'object') p = o;
    if (zoom !== undefined && p.zoom === undefined) p.zoom = zoom;
    if (animate !== undefined && p.animate === undefined) p.animate = animate;
    return p;
  };
  function doJump(ll, p) {
    const m = map();
    const z = clamp(m, p.zoom);
    if (p.animate === true) m.flyTo(ll, z, { duration: p.duration == null ? 1.2 : +p.duration });
    else m.setView(ll, z, { animate: false });
    return done(m);
  }
  function done(m) {
    const c = m.getCenter();
    return { ok: true, center: { lat: c.lat, lng: c.lng }, zoom: m.getZoom(), site };
  }
  async function guarded(exec) {
    if (ready()) return exec();
    const ok = await waitReady(12000);
    if (!ok) throw new Error('地图尚未就绪(已等待12s),请刷新页面后重试');
    return exec();
  }

  const lib = {
    version: '0.14.0', site, S, C_LAT, C_LNG, conv,
    ready, waitReady,
    map, // 原始实例
    center() {
      if (!ready()) return null;
      const c = map().getCenter();
      const lat = c.lat, lng = c.lng;
      // 统一到米哈游口径(lat=y_pos=游戏Z, lng=x_pos=游戏X);v3 站要换算再填 game
      const m = site === 'mhy' ? { lat, lng } : conv.v3ToMhy(lat, lng);
      const v = site === 'v3' ? { a: lat, b: lng } : conv.mhyToV3(lat, lng);
      return {
        lat, lng, zoom: map().getZoom(), site,
        mhy: m,
        v3: { a: v.a, b: v.b },
        game: { x: m.lng, z: m.lat },
      };
    },
    // 米哈游游戏坐标 x(东西)/z(南北),任何站自动换算
    game(x, z, o, zoom, animate) {
      const p = norm(o, zoom, animate), X = +x, Z = +z;
      return guarded(() => site === 'mhy'
        ? doJump({ lat: Z, lng: X }, p)
        : (() => { const v = conv.mhyToV3(Z, X); return doJump({ lat: v.a, lng: v.b }, p); })());
    },
    // v3 原生坐标 a(第一数)/b(第二数)
    v3(a, b, o, zoom, animate) {
      const p = norm(o, zoom, animate), A = +a, B = +b;
      return guarded(() => site === 'v3'
        ? doJump({ lat: A, lng: B }, p)
        : (() => { const m = conv.v3ToMhy(A, B); return doJump({ lat: m.lat, lng: m.lng }, p); })());
    },
    to(lat, lng, o, zoom, animate) {
      return guarded(() => doJump({ lat: +lat, lng: +lng }, norm(o, zoom, animate)));
    },
    fly(x, z, o) { return lib.game(x, z, Object.assign({}, o, { animate: true })); },
    setZoom(z, o) {
      return guarded(() => {
        const m = map();
        const zz = clamp(m, z);
        if (o && o.animate) m.setZoom(zz, { animate: true });
        else m.setView(m.getCenter(), zz, { animate: false });
        return done(m);
      });
    },
    getZoom() { return ready() ? map().getZoom() : null; },
  };
  window.__YSWork = lib;

  /* ============ 悬浮增强面板 ============ */
  const panel = document.createElement('div');
  panel.id = 'yswb-panel';
  panel.innerHTML = `
    <style>
      #yswb-panel{position:fixed;right:14px;bottom:14px;z-index:999999;width:264px;
        font:12px/1.55 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#e6ecf4;
        background:rgba(16,22,36,.94);border:1px solid #2c3a55;border-radius:12px;
        box-shadow:0 8px 28px rgba(0,0,0,.5);user-select:none;overflow:hidden}
      #yswb-panel .h{display:flex;align-items:center;gap:8px;padding:8px 10px;cursor:move;
        background:rgba(255,255,255,.04);border-bottom:1px solid #22304a}
      #yswb-panel .h b{font-size:12px}
      #yswb-panel .h .st{margin-left:auto;font-size:11px}
      #yswb-panel .h .st.ok{color:#37e0a0}.st.wait{color:#e8b93c}.st.err{color:#ff7b72}
      #yswb-panel .b{padding:8px 10px}
      #yswb-panel .r{display:flex;align-items:center;gap:6px;margin:4px 0}
      #yswb-panel input{flex:1;min-width:0;padding:3px 6px;border:1px solid #33415e;border-radius:6px;
        background:#0c1322;color:#eef;outline:none}
      #yswb-panel label{color:#9fb0cc;white-space:nowrap}
      #yswb-panel .btns{display:flex;gap:6px;margin:6px 0 2px}
      #yswb-panel button{flex:1;padding:4px 0;border:0;border-radius:6px;cursor:pointer;
        font-size:12px;background:#2a3a5c;color:#fff}
      #yswb-panel button.go{background:#3f6ef0}
      #yswb-panel .meta{margin-top:6px;font-size:11px;color:#8fa2c0;line-height:1.5;
        word-break:break-all;background:rgba(255,255,255,.03);border-radius:6px;padding:5px 7px}
      #yswb-panel .meta .k{color:#6f84a6}
      #yswb-panel .mode{font-size:11px;color:#b7c6de;margin:2px 0 4px}
      #yswb-panel select{background:#0c1322;color:#eef;border:1px solid #33415e;border-radius:6px}
      #yswb-panel .lnk{display:block;margin-top:6px;color:#7fa8ff;text-align:center;font-size:11px;
        text-decoration:none}
    </style>
    <div class="h" title="拖动移动面板">
      <b>🗺 ${SITE_NAME}</b>
      <span class="st" id="yswb-st">检测中…</span>
    </div>
    <div class="b">
      <div class="r"><label>口径</label>
        <select id="yswb-mode"></select></div>
      <div class="mode" id="yswb-modehint">—</div>
      <div class="r"><input id="yswb-a" placeholder="第一个坐标" /><input id="yswb-b" placeholder="第二个坐标" /></div>
      <div class="btns">
        <button class="go" id="yswb-jump">跳转</button>
        <button id="yswb-fly">飞行</button>
        <button id="yswb-copy">复制中心</button>
      </div>
      <div class="btns"><button id="yswb-synctoggle" style="display:none">🔗 同步两图:关</button></div>
      <div class="mode" id="yswb-syncstate" style="display:none">两个页面都开启后,一边移动另一边自动跟随</div>
      <div id="yswb-modules"></div>
      <div class="meta" id="yswb-meta">地图未就绪…</div>
      <a class="lnk" id="yswb-other" href="#" target="_blank">打开另一张地图 ↗</a>
    </div>`;
  document.body.appendChild(panel);

  const $ = (id) => panel.querySelector('#' + id);
  /* 有些控件已经按需求删掉了(清单逐跳/排查类按钮等),但对应的处理函数还在。
     这里统一给个占了位的空元素,免得 addEventListener 打在 null 上把整个模块搞崩。 */
  const $or = (h, id) => h.querySelector('#' + id) || document.createElement('button');
  /* 各功能模块统一往这个容器里追加,顺序就是代码顺序 ——
     以前大家各自 insertBefore 到别的模块旁边,删掉一个就全乱套。 */
  const modHost = $('yswb-modules');
  const addMod = (...els) => { for (const e of els) if (e) modHost.appendChild(e); return els[0]; };
  window.__yswbAddMod = addMod;
  const st = $('yswb-st'), meta = $('yswb-meta'), modeSel = $('yswb-mode');
  const iA = $('yswb-a'), iB = $('yswb-b');
  const OTHER = site === 'mhy'
    ? 'https://v3.yuanshen.site/'
    : 'https://act.mihoyo.com/ys/app/interactive-map/index.html?lang=zh-cn#/map/2';
  $('yswb-other').href = OTHER;

  // 口径随站点变化:
  //   mhy:只有“官方点位坐标 X/Z”(x_pos/y_pos 即游戏坐标,无需其它口径)
  //   v3 :v3 原生坐标 a/b 与 米哈游游戏坐标 X/Z(自动换算)两种
  const MODES = site === 'mhy'
    ? [{ v: 'game', t: '官方点位坐标 X / Z', h: 'X = 官方 x_pos(东西), Z = 官方 y_pos(南北)' }]
    : [
      { v: 'v3', t: 'v3 原生坐标 a / b', h: 'a = position 第一个数, b = 第二个数(v3 原生)' },
      { v: 'game', t: '米哈游游戏坐标 X / Z', h: '输入米哈游口径游戏坐标,自动换算到 v3' },
    ];
  const MODE_META = {};
  MODES.forEach((m) => {
    MODE_META[m.v] = m.h;
    const op = document.createElement('option');
    op.value = m.v;
    op.textContent = m.t;
    modeSel.appendChild(op);
  });

  function modeHint() {
    $('yswb-modehint').textContent = MODE_META[modeSel.value] || '';
  }
  modeSel.addEventListener('change', modeHint);

  const p2 = (v) => (+v).toFixed(2);
  function fmtCoord(c) {
    const lines = [];
    lines.push(`mhy(lat, lng): ${p2(c.mhy.lat)}, ${p2(c.mhy.lng)}`);
    if (site === 'v3') lines.push(`v3(a, b)      : ${p2(c.v3.a)}, ${p2(c.v3.b)}`);
    lines.push(`game(x, z)    : ${p2(c.game.x)}, ${p2(c.game.z)}`);
    return lines.join('\n');
  }
  function paint() {
    const ok = lib.ready();
    st.textContent = ok ? '地图就绪' : '等待地图…';
    st.className = 'st ' + (ok ? 'ok' : 'wait');
    if (ok) {
      const c = lib.center();
      meta.innerHTML = '<span class="k">zoom ' + c.zoom + ' · 中心</span><br>' +
        fmtCoord(c).replace(/\n/g, '<br>');
    }
  }
  async function jumpFromInputs(animate) {
    const a = parseFloat(iA.value), b = parseFloat(iB.value);
    if (!isFinite(a) || !isFinite(b)) { st.textContent = '坐标无效'; st.className = 'st err'; return; }
    try {
      await (modeSel.value === 'game' ? lib.game(a, b, { animate }) : lib.v3(a, b, { animate }));
      paint();
    } catch (e) { st.textContent = '失败:' + e.message; st.className = 'st err'; }
  }
  $('yswb-jump').addEventListener('click', () => jumpFromInputs(false));
  $('yswb-fly').addEventListener('click', () => jumpFromInputs(true));
  $('yswb-copy').addEventListener('click', async () => {
    const c = lib.center();
    if (!c) { st.textContent = '地图未就绪'; return; }
    try {
      await navigator.clipboard.writeText(fmtCoord(c));
      st.textContent = '已复制';
    } catch { st.textContent = '复制失败'; }
    setTimeout(paint, 1200);
  });


  /* ---------- 各功能模块:原来是这里的自包含 IIFE,现在各自一个文件 ---------- */
  const ctx = { S, C_LAT, C_LNG, conv, host, site, SITE_NAME, isMap, findMap, cache, containerSeen, map, ready, waitReady, clamp, norm, doJump, done, guarded, lib, panel, $, $or, modHost, addMod, st, meta, modeSel, iA, iB, OTHER, MODES, MODE_META, modeHint, p2, fmtCoord, paint, jumpFromInputs };
  spots(ctx);
  libsync(ctx);
  idlabels(ctx);
  autofilter(ctx);
  screenshot(ctx);
  livemarks(ctx);
  drag(ctx);

  /* ---------- 三个停用模块的占位说明(代码在 src/dead/) ---------- */
  // syncMode / oneClickMark / autoMarkPush 原本就在这里,都是开头 return;
  // 停用的,搬到 src/dead/ 下留档,不 import。

  modeHint();
  setInterval(paint, 700);
  paint();
  console.log('[yswb]', SITE_NAME, '增强面板就绪。用法: __YSWork.game(x, z, {zoom:0}) / __YSWork.v3(a,b) / __YSWork.center()');
}

// 原来的 IIFE 守卫:已经装过就不再装一次
if (!window.__YSWork && !document.getElementById('yswb-panel')) install();
