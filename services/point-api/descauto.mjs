// ---------------------------------------------------------------
//  Genshin Real-time Location Tracker / explicit description queue
//
//  This queue is off by default. It only accepts nearby points after the user
//  explicitly enables it and then invokes a nearby lookup.
//      GET /v1/map/point/info?map_id=&point_id=   (免登录,见 crawler.fetchMhyPointInfo)
//  拿到就 write 回 mhy_point.desc_text / desc_img / desc_at / desc_raw。
//
//  几个刻意的取舍:
//   · 不阻塞 /api/nearby —— 本次响应立刻返回,补到的描述**下一次刷新**才看得到
//     (安卓端每次移动/间隔到了都会重拉;网页端同理)
//   · 判重看 mhy_point.desc_at IS NULL,也就是"从没抓过",而不是"desc_text 为空"。
//     单点详情接口实测约一半的点位本来就没有正文(只有配图),拿 desc_text 判重会
//     把这批点反复重抓。desc_at 由 setMhyDesc 写入,是"尝试过"的标记。
//   · 失败**不写库**:只在内存里记次数,同一个点最多试 3 次就放弃。
//     这样 desc_at IS NULL 始终等于"确实没成功过",不会往 desc_raw 里塞错误快照,
//     也不会因为一次网络抖动就把点位永久标成"试过但没正文"。
//   · 手动全量爬虫(POST /api/points/mhy/desc-crawl)在跑时让路。
// ---------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 同一个点最多试几次就放弃(仅本次进程内记忆) */
const MAX_TRIES = 3;

export function createDescAuto({
  db,
  fetchInfo,
  setMhyDesc,
  busy = () => false,     // 返回 true 时暂停(比如手动全量爬虫在跑)
  delay = 1000,           // 每条之间的间隔,毫秒
  maxDelay = 30000,
  maxQueue = 300,
  log = null,
} = {}) {
  const queue = [];
  const inq = new Set();     // 正在排队/在途的点位 id
  const tries = new Map();   // id -> 已试次数(到 MAX_TRIES 就不再排)

  const st = {
    on: false,
    running: false,
    queued: 0,          // 当前队列长度
    picked: 0,          // 累计入队条数
    done: 0,            // 累计成功抓到(不管有没有正文)
    withContent: 0,     // 其中真的有正文的
    empty: 0,           // 抓到了但接口本来就没正文
    failed: 0,          // 累计失败次数(会重试)
    gaveUp: 0,          // 试满 MAX_TRIES 放弃的
    skipped: 0,         // 因为池子满了 / 试满了 没入队的
    lastId: null,
    lastMsg: '空闲',
    lastAt: null,
  };

  /**
   * 把一批 /api/nearby 的行丢进来挑活干。
   * rows 里认 mhy_id 字段(附近结果每一行都带,配没配上对都有)。
   * @returns {{queued:number, pending:number}} 本次新入队条数 / 队列里还剩多少
   */
  function want(rows, map_id = '2') {
    if (!st.on) return { queued: 0, pending: queue.length, off: true };
    const mid = String(map_id || '2');
    const cand = [];
    for (const r of rows || []) {
      const id = Number(r && r.mhy_id);
      if (!Number.isFinite(id)) continue;
      if (inq.has(id)) continue;
      if ((tries.get(id) || 0) >= MAX_TRIES) { st.skipped++; continue; }
      cand.push(id);
    }
    if (!cand.length) return { queued: 0, pending: queue.length };

    // 一次查库确认哪些真的还没抓过(SQLite 变量上限保守按 400 一批)
    const need = new Set();
    for (let i = 0; i < cand.length; i += 400) {
      const part = cand.slice(i, i + 400);
      const ph = part.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT id FROM mhy_point WHERE id IN (${ph}) AND desc_at IS NULL`).all(...part)) {
        need.add(Number(r.id));
      }
    }
    let added = 0;
    for (const id of cand) {
      if (!need.has(id)) continue;
      if (queue.length >= maxQueue) { st.skipped++; continue; }
      inq.add(id);
      queue.push({ id, map_id: mid });
      added++;
    }
    st.queued = queue.length;
    st.picked += added;
    if (added) {
      if (log) log(`[descauto] 入队 ${added} 个待补描述的点位(队列 ${queue.length})`);
      kick();
    }
    return { queued: added, pending: queue.length };
  }

  function kick() {
    if (st.running) return;
    st.running = true;
    loop().catch((e) => {
      st.running = false;
      st.lastMsg = '队列线程异常:' + e.message;
      if (log) log('[descauto] 线程异常: ' + e.message);
    });
  }

  async function loop() {
    let wait = delay;
    try {
      while (queue.length && st.on) {
        if (busy()) { await sleep(1500); continue; }
        const it = queue.shift();
        st.queued = queue.length;
        let ok = false;
        try {
          const r = await fetchInfo(it.id, { mapId: Number(it.map_id) || 2 });
          setMhyDesc(db, [{
            id: it.id, desc: r.content, img: r.img,
            at: new Date().toISOString(), raw: r.raw,
          }]);
          ok = true;
          st.done++;
          if (r.content && r.content.trim()) st.withContent++;
          else st.empty++;
          tries.delete(it.id);
          wait = delay;
          st.lastMsg = `#${it.id} ${r.content && r.content.trim() ? '有描述' : '无正文(只有图)'}`;
        } catch (e) {
          st.failed++;
          if (e.stopCrawl) {
            st.on = false;
            queue.length = 0;
            st.queued = 0;
            inq.clear();
            st.lastMsg = `数据源拒绝或限流，已停止队列: ${e.message}`;
            if (log) log('[descauto] ' + st.lastMsg);
            break;
          }
          const n = (tries.get(it.id) || 0) + 1;
          tries.set(it.id, n);
          if (n >= MAX_TRIES) { st.gaveUp++; st.lastMsg = `#${it.id} 失败 ${n} 次,放弃:${e.message}`; }
          else st.lastMsg = `#${it.id} 第 ${n} 次失败(稍后重试):${e.message}`;
          wait = Math.min(Math.round(wait * 1.6), maxDelay);
        } finally {
          if (ok || (tries.get(it.id) || 0) >= MAX_TRIES) inq.delete(it.id);
          st.lastId = it.id;
          st.lastAt = new Date().toISOString();
        }
        await sleep(wait);
      }
    } finally {
      st.running = false;
    }
  }

  /** 手动全量爬虫跑完之后,把之前放弃/失败过的重新给一次机会 */
  function reset() {
    tries.clear();
    return { tries: 0, queued: queue.length };
  }

  function set(on) {
    st.on = !!on;
    if (st.on) kick();
    return { ...st, queue: undefined };
  }

  return {
    want,
    set,
    reset,
    status: () => ({ ...st, queue_head: queue.slice(0, 5) }),
  };
}
