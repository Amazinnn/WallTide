/* wallpaper/rotation.cjs — 轮播状态机（ADR-0028 D8）
 *
 * **不 require Electron，也不直接调系统**：它只回答「下一张/上一张是谁」，
 * 「怎么应用」交给注入的 onApply。这样后续的动态壁纸 change 能复用同一套
 * 顺序/随机/单图/跳过失败/续播逻辑，不必复制出第二个行为略有差异的轮播器。
 *
 * 状态（cursor / seed / paused / 覆盖层位置）全部可序列化，由调用方持久化到 settings。
 *
 * 暂停有两个来源，必须分开记：
 *   · paused     —— 用户主动按的暂停，只有用户能恢复
 *   · suspended  —— 外部强制（检测到全屏程序），全屏退出后自动恢复
 * 合成一个布尔会出 bug：用户暂停着看视频，视频退出后会被「自动恢复」意外解除。
 */

/** 确定性 PRNG：同一 seed 永远产出同一序列（跨重启续播要可复现） */
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Fisher-Yates 洗牌，用给定 PRNG */
function shuffled(arr, rnd) {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** 历史栈上限：只为了「上一张」，没必要无限增长 */
const HISTORY_MAX = 50
const SKIPPED_FRAME = Symbol('skipped wallpaper frame')
const CANCELLED_FRAME = Symbol('cancelled wallpaper frame')

/**
 * @param {object} opts
 * @param {Array} opts.items      条目数组（决定了顺序与数量）
 * @param {number} [opts.cursor]  当前游标（顺序模式即下标；随机模式是「已播个数」）
 * @param {'sequential'|'random'} [opts.order]
 * @param {number} [opts.seed]    随机模式的洗牌种子
 * @param {boolean} [opts.paused]
 * @param {(item:any, index:number)=>Promise<any>} opts.onApply  应用某项
 * @param {(item:any, index:number)=>any} [opts.onPrefetch]      预取某项（失败忽略）
 * @param {(err:any, item:any)=>void} [opts.onError]             某项失败
 * @param {number} [opts.maxConsecutiveFailures] 连续失败达此数则暂停；默认 = 条目数（一轮全失败）
 * @param {(state:object)=>void} [opts.onState]  状态变化回调（供持久化）
 * @param {number} [opts.intervalSec]            间隔秒数
 * @param {(fn:Function, ms:number)=>any} [opts.setTimer] 可注入定时器（测试用）
 */
function createRotation(opts) {
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer || ((t) => clearTimeout(t))
  const onState = opts.onState || (() => {})

  let items = Array.isArray(opts.items) ? opts.items.slice() : []
  let order = opts.order === 'random' ? 'random' : 'sequential'
  let cursor = Number.isFinite(opts.cursor) ? opts.cursor : 0
  let seed = Number.isFinite(opts.seed) ? opts.seed : 1
  let paused = opts.paused === true
  let suspended = false
  let suspendedReason = null
  let intervalSec = Math.max(1, Number(opts.intervalSec) || 300)
  // 阈值与收藏夹规模相称：不用固定小数（收藏夹只有 2 张时固定 3 会永远不触发暂停）
  let maxConsecutiveFailures =
    Number.isFinite(opts.maxConsecutiveFailures) && opts.maxConsecutiveFailures > 0
      ? opts.maxConsecutiveFailures
      : Math.max(2, items.length)

  let consecutiveFailures = 0
  let lastError = null
  let timer = null
  let running = false
  /** 随机模式下的本轮船次（每洗完一轮 +1，换新 seed） */
  let round = 0
  let roundOrder = null
  /** 最近成功应用的条目下标栈（「上一张」靠它，不能靠 seed 反推随机序列） */
  let history = []

  function snapshot() {
    return {
      cursor,
      seed,
      order,
      paused,
      suspended,
      suspendedReason,
      /** 合成视图：界面显示「已暂停」时两者都算 */
      idle: paused || suspended,
      intervalSec,
      consecutiveFailures,
      lastError: lastError ? String(lastError.message || lastError) : null,
      count: items.length,
      round,
      canGoPrevious: history.length >= 2,
      lastAppliedIndex: history.length ? history[history.length - 1] : null
    }
  }
  function emit() {
    onState(snapshot())
  }

  /** 随机模式下按 seed 生成本轮的播放顺序 */
  function ensureRoundOrder() {
    if (order !== 'random') return
    if (roundOrder && roundOrder.length === items.length) return
    roundOrder = shuffled(
      items.map((_, i) => i),
      mulberry32(seed)
    )
  }

  /** 取下标的「实际条目下标」 */
  function indexAt(pos) {
    if (!items.length) return -1
    if (order === 'random') {
      ensureRoundOrder()
      return roundOrder[pos % items.length]
    }
    return pos % items.length
  }

  /** 推进游标；随机模式走完一轮就重洗 */
  function advance() {
    cursor = cursor + 1
    if (order === 'random' && items.length && cursor % items.length === 0) {
      // 一轮播完 → 用新 seed 重洗，避免每次循环都是同一顺序
      round += 1
      roundOrder = null
      seed = (seed * 1103515245 + 12345) >>> 0
    }
    return cursor
  }

  function pushHistory(idx) {
    history.push(idx)
    if (history.length > HISTORY_MAX) history.shift()
  }

  function clear() {
    if (timer) {
      clearTimer(timer)
      timer = null
    }
  }

  function schedule() {
    clear()
    if (paused || suspended || !running) return
    // 单图不轮播：应用一次后不再挂定时器（spec「单图收藏夹不轮播」）
    if (items.length <= 1) return
    timer = setTimer(() => {
      timer = null
      if (opts.onTick) opts.onTick(step, schedule)
      else void step()
    }, intervalSec * 1000)
    if (timer && timer.unref) timer.unref()
  }

  /** 预取下一张：失败静默忽略（预取不该影响主流程，也不该记失败次数） */
  function prefetchNext() {
    if (!opts.onPrefetch || items.length <= 1) return
    const idx = indexAt(cursor)
    const item = items[idx]
    if (item === undefined) return
    try {
      const r = opts.onPrefetch(item, idx)
      if (r && typeof r.catch === 'function') r.catch(() => {})
    } catch {
      /* 预取失败无所谓 */
    }
  }

  /**
   * 应用「下一张」。失败就跳到再下一张（最多尝试一整轮），
   * 连续失败达阈值则暂停并上报原因。
   */
  async function step() {
    if (!items.length) {
      lastError = new Error('收藏夹为空')
      paused = true
      emit()
      return { ok: false, error: '收藏夹为空' }
    }
    const attempts = Math.max(1, items.length)
    for (let i = 0; i < attempts; i++) {
      const idx = indexAt(cursor)
      const item = items[idx]
      try {
        const applied = await opts.onApply(item, idx, 'next')
        if (applied === CANCELLED_FRAME) return { ok: false, error: '轮播已暂停' }
        if (applied === SKIPPED_FRAME) {
          advance()
          emit()
          schedule()
          return { ok: true, skipped: true }
        }
        consecutiveFailures = 0
        lastError = null
        pushHistory(idx)
        advance()
        emit()
        // 每次成功应用后**重排**定时器 = 间隔重新计时，
        // 而不是固定节拍：某张失败被跳过时用户的「这张该停留多久」不会被压缩
        schedule()
        prefetchNext()
        return { ok: true, index: idx }
      } catch (e) {
        consecutiveFailures++
        lastError = e
        if (opts.onError) {
          try {
            opts.onError(e, item)
          } catch {
            /* onError 自己炸了不能连带轮播一起挂 */
          }
        }
        advance()
        if (consecutiveFailures >= maxConsecutiveFailures) {
          // state 里的 lastError 要是「为什么停了」，而不是最后一条原始错误 ——
          // 界面要显示的是「连续 3 次失败」，不是孤零零的「全挂」
          const reason = `连续 ${consecutiveFailures} 次失败，已暂停：${(e && e.message) || e}`
          lastError = new Error(reason)
          lastError.cause = e
          paused = true
          clear()
          emit()
          return { ok: false, error: reason }
        }
      }
    }
    // 一整轮都没成功但没到阈值（条目很少时可能）：
    // 必须重排定时器，否则轮播就这么静静停了 —— 没有暂停提示，也没人知道
    emit()
    schedule()
    return { ok: false, error: '这一轮没有可用的条目' }
  }

  /**
   * 回到上一张。用历史栈而不是反推：
   * 随机模式的序列依赖 seed 与 round，反推会在跨轮边界上出错。
   */
  async function previous() {
    if (history.length < 2) {
      return { ok: false, error: '没有上一张' }
    }
    const idx = history[history.length - 2]
    const item = items[idx]
    if (item === undefined) {
      return { ok: false, error: '上一张已不在收藏夹里' }
    }
    try {
      if (await opts.onApply(item, idx, 'previous') === CANCELLED_FRAME) {
        return { ok: false, error: '轮播已暂停' }
      }
      history.pop()
      // 顺序模式把游标拨回这张之后，否则下一张会跳过一个
      if (order === 'sequential') cursor = idx + 1
      consecutiveFailures = 0
      lastError = null
      emit()
      schedule()
      // 回退之后继续预取「下一张」（此时就是刚被退掉的那张）
      prefetchNext()
      return { ok: true, index: idx }
    } catch (e) {
      consecutiveFailures++
      lastError = e
      if (opts.onError) {
        try {
          opts.onError(e, item)
        } catch {
          /* 同上 */
        }
      }
      emit()
      return { ok: false, error: (e && e.message) || String(e) }
    }
  }

  /** 开始轮播：先立刻应用一张，再挂定时器 */
  async function start() {
    running = true
    paused = false
    emit()
    const r = await step()
    if (!r.ok) {
      running = false
    }
    return r
  }

  function pause() {
    paused = true
    clear()
    emit()
  }

  function resume() {
    if (!items.length) {
      paused = true
      emit()
      return false
    }
    paused = false
    running = true
    emit()
    schedule()
    return true
  }

  /** 外部强制暂停（全屏检测）。只动 suspended，绝不碰用户的 paused */
  function setSuspended(next, reason) {
    const v = next === true
    if (suspended === v) return
    suspended = v
    suspendedReason = v ? reason || '全屏程序运行中' : null
    if (v) {
      clear()
    } else if (!paused && running) {
      schedule()
    }
    emit()
  }

  function stop() {
    running = false
    clear()
    emit()
  }

  /** 换收藏夹 / 换条目列表：游标归零，随机重洗，历史清空 */
  function setItems(next) {
    items = Array.isArray(next) ? next.slice() : []
    cursor = 0
    round = 0
    roundOrder = null
    consecutiveFailures = 0
    lastError = null
    history = []
    maxConsecutiveFailures = Math.max(2, items.length)
    // 单图 / 空夹不该挂着定时器
    if (items.length <= 1) clear()
    else if (!paused && !suspended && running) schedule()
    emit()
  }

  function setOrder(next) {
    order = next === 'random' ? 'random' : 'sequential'
    round = 0
    roundOrder = null
    cursor = 0
    // 换顺序后历史里存的是旧顺序下的下标，留着会让「上一张」跳到毫不相干的位置
    history = []
    emit()
  }

  function setInterval(sec) {
    const v = Number(sec)
    if (!Number.isFinite(v) || v <= 0) return false // spec：拒绝 0/负数/非数字
    intervalSec = Math.max(1, Math.floor(v))
    if (!paused && !suspended && running) schedule()
    emit()
    return true
  }

  // 应用编辑页确认的首图后，从该图之后继续走当前播放顺序。
  function acceptApplied(index) {
    let offset = index
    if (order === 'random') {
      ensureRoundOrder()
      offset = roundOrder.indexOf(index)
    }
    cursor = cursor - (cursor % items.length) + offset
    pushHistory(index)
    advance()
    refreshCurrent()
  }

  function refreshCurrent() {
    consecutiveFailures = 0
    lastError = null
    emit()
    prefetchNext()
  }

  return {
    start,
    step,
    previous,
    pause,
    resume,
    stop,
    setItems,
    setOrder,
    setInterval,
    setSuspended,
    nextItem: () => items[indexAt(cursor)],
    acceptApplied,
    refreshCurrent,
    state: snapshot,
    isRunning: () => running && !paused && !suspended,
    dispose: () => {
      running = false
      clear()
    }
  }
}

module.exports = { createRotation, mulberry32, shuffled, HISTORY_MAX, SKIPPED_FRAME, CANCELLED_FRAME }
