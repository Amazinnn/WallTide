/* wallpaper/index.cjs — 壁纸子系统的装配入口
 *
 * main.cjs 只需要 `initWallpaper({...})` 一行，其余都在这里：
 *   缓存目录 → 管线 → 轮播状态机 → 系统调用与动效 → 托盘 → IPC
 *
 * 平台门控：非 Windows 直接返回 null（壁纸入口整体隐藏，koffi 不加载）。
 *
 * 渲染层协作：webp/avif 与滤镜合成必须在渲染层 canvas 做（主进程 nativeImage
 * 实测解不了 webp）。走「请求 id + invoke 回传」的配对机制；窗口不可用时
 * 明确失败，让轮播跳过该图，绝不留半成品文件。
 */
const fs = require('node:fs')
const path = require('node:path')
const repo = require('./repo.cjs')
const pipelineMod = require('./pipeline.cjs')
const windowsWallpaper = require('./native.cjs')
const { createRotation, SKIPPED_FRAME, CANCELLED_FRAME } = require('./rotation.cjs')
const { createMotion, transitionOptions, visualOptions, visualProfiles } = require('./motion.cjs')
const data = require('../ipc/data.cjs')

/** settings 键（全部走现有 settings 表，key → JSON） */
const KEYS = {
  folder: 'wallpaper.folder',
  intervalSec: 'wallpaper.intervalSec',
  order: 'wallpaper.order',
  fillMode: 'wallpaper.fillMode',
  paused: 'wallpaper.paused',
  cursor: 'wallpaper.cursor',
  seed: 'wallpaper.seed',
  filters: 'wallpaper.filters',
  cacheMaxMB: 'wallpaper.cacheMaxMB',
  cacheMaxAgeDays: 'wallpaper.cacheMaxAgeDays',
  trayResident: 'wallpaper.trayResident',
  spectrum: 'wallpaper.spectrum',
  spectrumPresets: 'wallpaper.spectrumPresets'
}
const RECORDS_KEY = 'wallpaper.profiles'

const DEFAULT_INTERVAL = 300
/** 全屏检测轮询间隔：2 秒够用，且用户感知不到延迟 */
const FULLSCREEN_POLL_MS = 2000

/**
 * 覆盖层位置（百分比 0–1）放在 **filters** 里，不放 settings：
 * 时钟/文字是烧进图片像素的，位置变了成品就变了，必须参与 filtersHash。
 * 放 settings 会导致「挪了位置但桌面上的文字不动」。
 */
const DEFAULT_OVERLAY_X = pipelineMod.DEFAULT_OVERLAY_X
const DEFAULT_OVERLAY_Y = pipelineMod.DEFAULT_OVERLAY_Y

/** 百分比坐标钳到 [0,1]：越界会让叠加文字跑到画面外，用户再也拖不回来 */
function clamp01(v, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return typeof dflt === 'number' ? dflt : 0
  return Math.min(1, Math.max(0, n))
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {object} deps.db
 * @param {object} deps.ipcMain
 * @param {()=>any} deps.getWin          取主窗口
 */
function initWallpaper(deps) {
  const { app, db, ipcMain, getWin } = deps
  const native = deps.nativeWallpaper || windowsWallpaper
  if (process.platform !== 'win32') return null
  const { readSpectrumBackground, encodeSpectrumImage } = deps.spectrumImages ?? require('./spectrum-host.cjs')
  // 探针不在用户托盘里留下图标。
  const noTray = deps.noTray === true

  const settings = {
    get: (k, d) => data.getSetting(db, k, d),
    set: (k, v) => data.setSetting(db, k, v)
  }

  // ---- 配置读取 ----
  const cfg = {
    folder: () => settings.get(KEYS.folder, null),
    intervalSec: () => Number(settings.get(KEYS.intervalSec, DEFAULT_INTERVAL)) || DEFAULT_INTERVAL,
    order: () => (settings.get(KEYS.order, 'sequential') === 'random' ? 'random' : 'sequential'),
    fillMode: () => settings.get(KEYS.fillMode, native.DEFAULT_FILL),
    paused: () => settings.get(KEYS.paused, false) === true,
    cursor: () => Number(settings.get(KEYS.cursor, 0)) || 0,
    seed: () => Number(settings.get(KEYS.seed, 1)) || 1,
    filters: () => settings.get(KEYS.filters, null),
    cacheMaxMB: () => Number(settings.get(KEYS.cacheMaxMB, repo.DEFAULT_MAX_MB)) || repo.DEFAULT_MAX_MB,
    cacheMaxAgeDays: () =>
      Number(settings.get(KEYS.cacheMaxAgeDays, repo.DEFAULT_MAX_AGE_DAYS)) || repo.DEFAULT_MAX_AGE_DAYS,
    trayResident: () => settings.get(KEYS.trayResident, true) === true
  }

  /** 当前滤镜（含覆盖层位置）。缺失字段用默认值补齐，避免老数据算出不同的指纹 */
  function currentFilters() {
    const stored = settings.get(KEYS.filters, null)
    if (!stored || typeof stored !== 'object') return null
    return {
      ...pipelineMod.DEFAULT_FILTERS,
      ...stored,
      overlayX: clamp01(stored.overlayX, DEFAULT_OVERLAY_X),
      overlayY: clamp01(stored.overlayY, DEFAULT_OVERLAY_Y)
    }
  }

  const savedFolder = cfg.folder()
  const profiles = settings.get(RECORDS_KEY, null) || {
    mode: savedFolder ? 'rotation' : null,
    single: null,
    rotation: savedFolder ? {
      folder: savedFolder, fillMode: cfg.fillMode(), filters: currentFilters(),
      order: cfg.order(), intervalSec: cfg.intervalSec()
    } : null,
    displayed: null
  }
  if (profiles.mode === 'rotation' && profiles.rotation && profiles.displayed && !profiles.rotation.image) {
    profiles.rotation.image = profiles.displayed
  }
  settings.set(RECORDS_KEY, profiles)
  const activeFolder = () => profiles.rotation?.folder ?? null
  const activeFilters = () => profiles.rotation?.filters ?? null

  const cacheDir = () => repo.resolveCacheDir(db, app)

  // ---- 渲染层桥：请求 id 配对 ----
  const pending = new Map()
  let seq = 0
  const RENDER_TIMEOUT = 20000

  ipcMain.handle('wallpaper:render-result', (_e, payload) => {
    const p = pending.get(payload && payload.id)
    if (!p) return { ok: false, error: '没有等待中的渲染请求' }
    pending.delete(payload.id)
    p.settle(payload.ok ? Buffer.from(payload.bytes) : null, payload.error)
    return { ok: true }
  })

  /** 交给渲染层合成；窗口不在时 resolve(null) → pipeline 判「渲染层不可用」 */
  function render(buf, opts) {
    const win = getWin && getWin()
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) {
      return Promise.resolve(null)
    }
    const id = ++seq
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve(null)
      }, RENDER_TIMEOUT)
      if (timer.unref) timer.unref()
      pending.set(id, {
        settle: (out) => {
          clearTimeout(timer)
          resolve(out)
        }
      })
      try {
        win.webContents.send('wallpaper:render-request', {
          id,
          // 复制成独立 ArrayBuffer：Buffer 底层可能指向更大的池，直接传会带上脏数据
          bytes: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          ext: opts.ext,
          filters: opts.filters,
          postId: opts.postId,
          blurredSides: opts.blurredSides
        })
      } catch {
        clearTimeout(timer)
        pending.delete(id)
        resolve(null)
      }
    })
  }

  const findDownload = db.prepare('SELECT url, file, bytes FROM downloaded_images WHERE post_id = ?')
  const pipeline = pipelineMod.createPipeline({
    net: require('../net.cjs'),
    registry: deps.registry,
    sessionFetcher: deps.sessionFetcher,
    repo,
    findDownload: (id) => findDownload.get(id),
    cacheDir: cacheDir(),
    render,
    getSettings: () => ({ maxMB: cfg.cacheMaxMB(), maxAgeDays: cfg.cacheMaxAgeDays() })
  })

  // ---- 取收藏夹条目（只留图片，视频一律跳过）----
  function readFolder(folder) {
    const rows = folder ? data.listFavorites(db, folder) : []
    return {
      items: rows.map((r) => r.post).filter((p) => p && !p.is_video && p.full_url),
      skippedVideo: rows.filter((r) => r.post?.is_video).length
    }
  }

  function firstImage(items, order) {
    return image(createRotation({ items, order, seed: rotation.state().seed }).nextItem())
  }

  function image(post) {
    return post ? {
      id: data.postId(post), url: post.preview_url || post.full_url,
      width: post.width, height: post.height
    } : null
  }

  let source = readFolder(activeFolder())
  let lastAppliedAt = null
  let busy = false
  let favoritesChanged = false
  let disposed = false
  let spectrum = visualOptions(settings.get(KEYS.spectrum, null))
  const spectrumPresets = visualProfiles(settings.get(KEYS.spectrumPresets, null))
  spectrumPresets[spectrum.shape] = spectrum
  let motionError = null
  let audioError = null
  let previewAudio = false
  let motionSuspended = false
  let transitionDirection = null
  let externalWallpaper = false
  let lastSystemWallpaper = native.getWallpaper?.() || ''
  let lastInstalledFile = lastSystemWallpaper
  let spectrumBackgroundRevision = 0
  const findPreviewPost = db.prepare('SELECT source, source_id, full_url FROM posts WHERE source = ? AND source_id = ?')
  function getPreviewPost(id) {
    const separator = id.indexOf(':')
    return findPreviewPost.get(id.slice(0, separator), id.slice(separator + 1))
  }
  const sameWallpaper = (left, right) => !!left && !!right &&
    path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase()
  const displayedKey = profiles.displayed?.cacheKey
  const recordedFile = profiles.appliedSystemFile || (displayedKey && repo.lookup(cacheDir(), displayedKey)?.file)
  let coverPost = sameWallpaper(recordedFile, lastSystemWallpaper) && profiles.displayed
    ? getPreviewPost(profiles.displayed.id) : null
  let installedFilters = coverPost ? profiles[profiles.mode]?.filters : null
  let installedFill = coverPost ? profiles[profiles.mode]?.fillMode : null
  let coverRequest
  let recordRequest

  function recordBackground() {
    const version = spectrumBackgroundRevision
    if (recordRequest?.version === version) return recordRequest.result
    const image = lastInstalledFile
    const fill = native.getFillMode() || 'fill'
    const post = coverPost
    const filters = installedFilters
    const blurredSides = blurredSidesFor(installedFill)
    const result = (async () => {
      if (post && filters?.blur > 0) {
        const sharp = await pipeline.ensure(post, { ...filters, blur: 0 }, { blurredSides, timeout: 8000 })
        if (sharp.ok) return { image: sharp.file, fill, keepSharp: true }
      }
      return { image, fill, keepSharp: false }
    })()
    recordRequest = { version, result }
    return result
  }

  function refreshRecordBackground() {
    if (!spectrum.enabled || spectrum.shape !== 'record-ring') return
    const version = spectrumBackgroundRevision
    const visual = spectrum
    requestMotion('recordBackground', { image: lastInstalledFile, fill: native.getFillMode() || 'fill' }, false)
    void recordBackground().then(background => {
      if (!disposed && spectrum === visual && spectrumBackgroundRevision === version && background.keepSharp)
        requestMotion('recordBackground', background, false)
    }).catch(() => {})
  }

  function spectrumImage() {
    const image = lastInstalledFile
    const version = spectrumBackgroundRevision
    const post = coverPost
    return { image, version, readCover() {
      if (coverRequest?.version === version) return coverRequest.bytes
      const bytes = (async () => {
        if (post) {
          try {
            const source = await pipeline.original(post, { persist: true, timeout: 8000 })
            const encoded = encodeSpectrumImage(source?.body)
            if (encoded) return encoded
          } catch { /* Keep a local image available when the source is unreachable. */ }
        }
        return readSpectrumBackground(image, version)
      })()
      if (version === spectrumBackgroundRevision) coverRequest = { version, bytes }
      return bytes
    } }
  }
  const queuedNext = []
  let navigating = false
  const motion = deps.motion || createMotion({
    packaged: app.isPackaged,
    executable: deps.motionExecutable,
    spectrumFactory: deps.spectrumFactory,
    onBands: bands => send('wallpaper:bands', bands),
    onAudioStatus: error => { audioError = error; notify() },
    onFailure: error => { motionError = error; notify() }
  })
  const canRotate = () => profiles.mode === 'rotation' && source.items.length > 0 && !disposed

  function blurredSidesFor(fillMode) {
    if (fillMode !== 'blurred-sides') return undefined
    const screen = primaryScreen()
    return screen ? {
      width: Math.round(screen.width * screen.scaleFactor),
      height: Math.round(screen.height * screen.scaleFactor)
    } : { width: 1920, height: 1080 }
  }

  async function install(post, filters, fillMode, isValid, direction) {
    const superseded = () => direction === 'next' && queuedNext.length > 0
    if (superseded()) return SKIPPED_FRAME
    const blurredSides = blurredSidesFor(fillMode)
    const rendered = await pipeline.ensure(post, filters, { blurredSides })
    if (direction) checkExternalWallpaper()
    if (direction && externalWallpaper) return CANCELLED_FRAME
    if (superseded()) return SKIPPED_FRAME
    if (!rendered.ok) throw new Error(rendered.error)
    if (disposed || !isValid()) throw new Error('壁纸来源已变化，请重新选择')
    const fill = blurredSides ? 'fill' : fillMode
    const transition = transitionOptions(profiles.rotation?.transition)
    if (direction && lastAppliedAt && transition.style !== 'none' && !motionError && !motionSuspended &&
      lastInstalledFile && lastInstalledFile !== rendered.file && fs.existsSync(lastInstalledFile)) {
      transitionDirection = direction
      try {
        await motion.request('transition', {
          from: lastInstalledFile, to: rendered.file, fromFill: native.getFillMode() || fill, fill, ...transition
        })
      } catch (error) {
        if (!superseded() && !externalWallpaper && !disposed) motionError = error.message
      } finally {
        transitionDirection = null
      }
      checkExternalWallpaper()
      if (disposed || externalWallpaper) return CANCELLED_FRAME
      if (superseded()) return SKIPPED_FRAME
      if (!isValid()) {
        requestMotion('clear', null, false)
        throw new Error('壁纸来源已变化，请重新选择')
      }
    }
    const previousFill = native.getFillMode()
    const applied = native.apply(rendered.file, fill)
    if (!applied.ok) {
      requestMotion('clear', null, false)
      const restored = previousFill && native.setFillMode(previousFill)
      const refreshed = restored?.ok && native.refresh()
      const suffix = previousFill && (!restored?.ok || !refreshed?.ok) ? '，恢复原填充方式失败' : ''
      throw new Error(applied.error + suffix)
    }
    lastInstalledFile = rendered.file
    spectrumBackgroundRevision++
    lastSystemWallpaper = native.getWallpaper?.() || rendered.file
    profiles.appliedSystemFile = lastSystemWallpaper
    coverPost = post
    installedFilters = filters
    installedFill = fillMode
    if (!direction) externalWallpaper = false
    if (spectrum.enabled) requestMotion('accent', spectrumImage(), false)
    refreshRecordBackground()
    requestMotion('clear', null, false)
    lastAppliedAt = Math.floor(Date.now() / 1000)
    return { ...image(post), cacheKey: rendered.key }
  }

  async function exclusively(action) {
    if (busy || disposed) return { ok: false, error: '正在处理壁纸，请稍后再试' }
    busy = true
    try {
      return await action()
    } catch (e) {
      return { ok: false, error: e.message || String(e) }
    } finally {
      busy = false
      if (!disposed) {
        if (favoritesChanged) {
          favoritesChanged = false
          reloadItems(false)
        }
        notify()
      }
    }
  }

  const rotation = createRotation({
    items: source.items,
    cursor: cfg.cursor(),
    order: profiles.rotation?.order ?? cfg.order(),
    seed: cfg.seed(),
    paused: cfg.paused(),
    intervalSec: profiles.rotation?.intervalSec ?? cfg.intervalSec(),
    onTick: (step, reschedule) => {
      if (!canRotate()) return
      if (busy) reschedule()
      else void changePicture(step)
    },
    onApply: async (post, _index, direction) => {
      const folder = activeFolder()
      const stillInFolder = () => canRotate() && (!favoritesChanged ||
        readFolder(folder).items.some(p => data.postId(p) === data.postId(post)))
      const result = await install(post, activeFilters(), profiles.rotation.fillMode, stillInFolder, direction)
      if (result === SKIPPED_FRAME || result === CANCELLED_FRAME) return result
      profiles.displayed = result
      profiles.rotation.image = profiles.displayed
      settings.set(RECORDS_KEY, profiles)
    },
    /**
     * 预取下一张：webp/avif 第一次被轮到才转码会有可感知的空窗，
     * 提前备好就不卡了。**失败静默** —— 预取失败不该记失败次数，
     * 也不该影响主流程（真正轮到它时再正常报错）。
     */
    onPrefetch: async (post) => {
      const r = await pipeline.ensure(post, activeFilters(), {
        prefetch: true, blurredSides: blurredSidesFor(profiles.rotation.fillMode)
      })
      if (!r.ok) throw new Error(r.error)
    },
    onState: (s) => {
      if (disposed) return
      // 游标/seed/暂停状态要跨重启保留（spec「暂停与续播」）
      try {
        settings.set(KEYS.cursor, s.cursor)
        settings.set(KEYS.seed, s.seed)
        settings.set(KEYS.paused, s.paused)
      } catch {
        /* 持久化失败不该带崩轮播 */
      }
      if (!busy) notify()
    }
  })

  // ---- 托盘 ----
  let tray = null
  function changePicture(action) {
    if (!canRotate()) return { ok: false, error: '收藏夹轮播未启用或没有可用图片' }
    if (externalWallpaper) return { ok: false, error: 'Windows 壁纸已更改，请先恢复轮播' }
    if (rotation.state().suspended) return { ok: false, error: '全屏程序运行中，轮播已暂停' }
    if (busy && navigating && action === rotation.step) {
      if (transitionDirection === 'next') requestMotion('cancel', null, false)
      return new Promise(resolve => queuedNext.push(resolve))
    }
    return exclusively(async () => {
      navigating = true
      try {
        let result = await action()
        const first = result
        while (queuedNext.length) {
          const resolve = queuedNext.shift()
          result = !disposed && !externalWallpaper && !rotation.state().suspended
            ? await rotation.step() : { ok: false, error: '轮播已暂停' }
          resolve(result)
        }
        return first
      } finally {
        navigating = false
        while (queuedNext.length) queuedNext.shift()({ ok: false, error: '轮播已暂停' })
      }
    })
  }

  const trayDeps = {
    onNext: () => changePicture(rotation.step),
    onPrevious: () => changePicture(rotation.previous),
    canRotate,
    isExternalWallpaper: () => externalWallpaper,
    canGoPrevious: () => rotation.state().canGoPrevious,
    onTogglePause: () => {
      if (!canRotate()) return
      if (rotation.state().paused) { externalWallpaper = false; rotation.resume() }
      else rotation.pause()
      refreshTray()
    },
    onOpenWallpaper: () => {
      if (deps.showWindow) return deps.showWindow(true)
      const win = getWin && getWin()
      if (win && !win.isDestroyed()) {
        win.show()
        win.focus()
        win.webContents.send('wallpaper:open-page')
      }
    },
    onShowWindow: () => {
      if (deps.showWindow) return deps.showWindow()
      const win = getWin && getWin()
      if (win && !win.isDestroyed()) {
        win.show()
        win.focus()
      }
    },
    onQuit: () => app.quit(),
    isPaused: () => rotation.state().paused,
    isSuspended: () => rotation.state().suspended,
    getStatus: () => {
      const s = rotation.state()
      if (profiles.mode === 'single') return '单张壁纸'
      const folder = activeFolder()
      if (!folder) return '未选择收藏夹'
      if (!s.count) return `${folder} · 没有可用的图片`
      // 全屏暂停要说清原因，否则用户以为是自己按的
      if (s.suspended) return `${folder} · ${s.count} 张 · 已暂停（${s.suspendedReason || '全屏'}）`
      if (externalWallpaper) return `${folder} · 已暂停（Windows 壁纸已更改）`
      return `${folder} · ${s.count} 张${s.paused ? ' · 已暂停' : ''}`
    }
  }
  function ensureTray() {
    if (noTray) return null
    if (tray) return tray
    try {
      tray = (deps.createTray ?? require('./tray.cjs').createTray)(trayDeps)
    } catch {
      tray = null // 托盘建不起来不该让壁纸功能整体失效
    }
    return tray
  }
  function refreshTray() {
    if (tray) tray.refresh()
  }

  function send(channel, payload) {
    const win = getWin && getWin()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }

  function notify() {
    refreshTray()
    send('wallpaper:state', state())
  }

  function requestMotion(type, args, startIfAbsent = true) {
    return motion.request(type, args, startIfAbsent).catch(error => {
      if (!disposed && type === 'visual') {
        motionError = error.message
        notify()
      }
    })
  }

  // ---- 全屏检测（全屏时暂停轮播，避免后台白耗 CPU/带宽）----
  let fsTimer = null
  /** 主屏尺寸。Electron 的 screen 必须在 app ready 后取，所以惰性读 */
  function primaryScreen() {
    if (deps.primaryScreen) return deps.primaryScreen()
    try {
      const { screen } = require('electron')
      const d = screen.getPrimaryDisplay()
      return {
        width: d.size.width,
        height: d.size.height,
        scaleFactor: d.scaleFactor || 1,
        workArea: d.workAreaSize
      }
    } catch {
      return null
    }
  }

  function checkExternalWallpaper() {
    const currentWallpaper = native.getWallpaper?.() || ''
    if (currentWallpaper && !sameWallpaper(currentWallpaper, lastSystemWallpaper)) {
      const previous = lastSystemWallpaper
      lastSystemWallpaper = currentWallpaper
      lastInstalledFile = currentWallpaper
      coverPost = null
      installedFilters = installedFill = null
      spectrumBackgroundRevision++
      if (previous && canRotate()) {
        externalWallpaper = true
        rotation.pause()
        requestMotion('cancel', null, false)
      }
      if (spectrum.enabled) requestMotion('accent', spectrumImage(), false)
      refreshRecordBackground()
      notify()
    }
  }

  function pollFullscreen() {
    checkExternalWallpaper()
    if (!canRotate() && !spectrum.enabled && !previewAudio) return
    const scr = primaryScreen()
    if (!scr) return
    const r = native.getForegroundFullscreen(scr, scr.scaleFactor)
    if (!r.ok) return
    const suspended = r.fullscreen === true
    if (suspended !== motionSuspended) {
      motionSuspended = suspended
      requestMotion('suspend', { enabled: suspended }, false)
    }
    rotation.setSuspended(canRotate() && !rotation.state().paused && suspended, '全屏程序运行中')
  }

  function startFullscreenWatch() {
    if (fsTimer) return
    fsTimer = setInterval(pollFullscreen, FULLSCREEN_POLL_MS)
    if (fsTimer.unref) fsTimer.unref()
  }
  function stopFullscreenWatch() {
    if (fsTimer) {
      clearInterval(fsTimer)
      fsTimer = null
    }
  }

  // ---- 对外状态 ----
  function state() {
    const s = rotation.state()
    return {
      ...s,
      mode: profiles.mode,
      single: profiles.single,
      rotation: profiles.rotation,
      displayed: profiles.displayed,
      nextImage: image(rotation.nextItem()),
      cache: repo.stats(cacheDir()),
      spectrum,
      spectrumPresets: { ...spectrumPresets },
      motionError,
      audioError,
      spectrumBackgroundRevision,
      externalWallpaper,
      trayResident: cfg.trayResident(),
      openAtLogin: deps.loginEnabled?.() ?? false,
      available: native.isAvailable(),
      lastAppliedAt: lastAppliedAt,
      skippedVideo: source.skippedVideo,
      cacheMaxMB: cfg.cacheMaxMB(),
      cacheMaxAgeDays: cfg.cacheMaxAgeDays(),
      screen: primaryScreen()
    }
  }

  function reloadItems(reapplySingle = true) {
    if (busy) {
      favoritesChanged = true
      return source.items.length
    }
    const next = readFolder(activeFolder())
    const changed = next.items.length !== source.items.length || next.items.some(
      (post, i) => data.postId(post) !== data.postId(source.items[i])
    )
    source = next
    if (changed) rotation.setItems(source.items)
    else notify()
    if ((changed || reapplySingle) && canRotate() && source.items.length === 1 && rotation.isRunning()) {
      void changePicture(rotation.step)
    }
    return source.items.length
  }

  async function applyDraft(draft) {
    const { mode, folder, imageId, fillMode, order, intervalSec, filters } = draft || {}
    if (mode !== 'single' && mode !== 'rotation') throw new Error('请选择壁纸模式')
    if (typeof folder !== 'string' || !folder.trim()) throw new Error('请选择收藏夹')
    if (fillMode !== 'blurred-sides' && !Object.hasOwn(windowsWallpaper.FILL_MODES, fillMode)) throw new Error('填充方式无效')
    if (mode === 'rotation' && order !== 'sequential' && order !== 'random') throw new Error('轮播顺序无效')
    if (mode === 'rotation' && (!Number.isInteger(intervalSec) || intervalSec < 1 || intervalSec > 2147483)) {
      throw new Error('轮播间隔应为 1 到 2147483 秒的整数')
    }
    const defaults = pipelineMod.DEFAULT_FILTERS
    const look = { ...defaults }
    for (const key of Object.keys(defaults)) {
      const value = filters?.[key]
      if (typeof defaults[key] === typeof value && (typeof value !== 'number' || Number.isFinite(value))) {
        look[key] = value
      }
    }
    look.overlayX = clamp01(look.overlayX, DEFAULT_OVERLAY_X)
    look.overlayY = clamp01(look.overlayY, DEFAULT_OVERLAY_Y)

    const next = readFolder(folder)
    const post = next.items.find((p) => data.postId(p) === imageId)
    if (!post) throw new Error('所选图片已不可用，请重新选择')
    const sameFolder = folder === activeFolder()
    const editingCurrent = mode === 'rotation' && profiles.mode === 'rotation' && sameFolder &&
      next.items.some((p) => data.postId(p) === profiles.displayed?.id)
    if (editingCurrent && imageId !== profiles.displayed.id) throw new Error('轮播已切图，请确认新预览后再应用')
    if (mode === 'rotation' && !editingCurrent) {
      const keptOrder = sameFolder && order === rotation.state().order
      const expected = keptOrder ? image(rotation.nextItem()) : firstImage(next.items, order)
      if (expected?.id !== imageId) throw new Error('轮播预览已变化，请重新选择来源')
    }
    const applied = await install(post, look, fillMode, () =>
      !favoritesChanged || readFolder(folder).items.some((p) => data.postId(p) === imageId)
    )

    profiles.mode = mode
    profiles.displayed = applied
    if (mode === 'single') {
      profiles.single = { folder, fillMode, filters: look, image: profiles.displayed }
      rotation.stop()
      rotation.setSuspended(false)
      if (!spectrum.enabled && !previewAudio) stopFullscreenWatch()
    } else {
      const orderChanged = order !== rotation.state().order
      const wasPaused = rotation.state().paused
      const itemsChanged = next.items.length !== source.items.length ||
        next.items.some((p, i) => data.postId(p) !== data.postId(source.items[i]))
      profiles.rotation = { folder, fillMode, filters: look, intervalSec, order, image: applied,
        transition: transitionOptions(draft.transition) }
      source = next
      if (!sameFolder || itemsChanged) rotation.setItems(source.items)
      if (orderChanged) rotation.setOrder(order)
      if (!editingCurrent) rotation.acceptApplied(source.items.indexOf(post))
      else rotation.refreshCurrent()
      rotation.setInterval(intervalSec)
      if (!editingCurrent || !wasPaused) rotation.resume()
      startFullscreenWatch()
    }
    settings.set(RECORDS_KEY, profiles)
    return { ok: true }
  }

  // ---- IPC ----
  ipcMain.handle('wallpaper:state', () => state())
  ipcMain.handle('wallpaper:spectrumApply', async (_e, draft) => {
    const next = visualOptions(draft)
    try {
      await motion.request('visual', { visual: next, ...spectrumImage() }, next.enabled)
      spectrum = next
      refreshRecordBackground()
      spectrumPresets[next.shape] = next
      settings.set(KEYS.spectrum, spectrum)
      settings.set(KEYS.spectrumPresets, spectrumPresets)
      if (spectrum.enabled) startFullscreenWatch()
      else if (!canRotate() && !previewAudio) stopFullscreenWatch()
      motionError = null
      notify()
      return { ok: true, state: state() }
    } catch (error) {
      return { ok: false, error: error.message, state: state() }
    }
  })
  ipcMain.handle('wallpaper:spectrumPreview', async (_e, draft) => {
    const enabled = draft?.enabled === true || draft === true
    try {
      await motion.request('audio', { enabled, waveform: draft?.waveform === true }, enabled)
      previewAudio = enabled
      if (previewAudio) startFullscreenWatch()
      else if (!spectrum.enabled && !canRotate()) stopFullscreenWatch()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('wallpaper:spectrumBackground', async (_e, cover) => {
    if (cover === 'record') {
      const version = spectrumBackgroundRevision
      const { image, fill } = await recordBackground()
      return { fill, bytes: await readSpectrumBackground(image, version) }
    }
    const fill = native.getFillMode?.() || 'fill'
    return { fill, bytes: await (cover === true ? spectrumImage().readCover() :
      readSpectrumBackground(lastInstalledFile, spectrumBackgroundRevision)) }
  })
  ipcMain.handle('wallpaper:recordPreview', async (_e, mode) => {
    const record = mode === 'single' ? profiles.single : mode === 'rotation' ? profiles.rotation : null
    const saved = record?.image
    if (!saved) return null
    const post = getPreviewPost(saved.id)
    const key = saved.cacheKey || pipelineMod.cacheKey(saved.id, record.filters, blurredSidesFor(record.fillMode))
    const body = await pipeline.cachedPreview(saved.id, post, key)
    return body ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : null
  })
  ipcMain.handle('wallpaper:choices', (_e, folder) => {
    const { items, skippedVideo } = readFolder(typeof folder === 'string' && folder.trim() ? folder : null)
    return { images: items.map(image), randomFirst: firstImage(items, 'random'), skippedVideo }
  })
  ipcMain.handle('wallpaper:originalPreview', async (_e, selection) => {
    const { folder, imageId, localOnly } = selection || {}
    if (typeof folder !== 'string' || !folder.trim() || typeof imageId !== 'string') {
      return { ok: false, error: '未选择壁纸图片' }
    }
    const post = readFolder(folder).items.find((item) => data.postId(item) === imageId)
    if (!post) return { ok: false, error: '所选图片已不可用' }
    try {
      const result = await pipeline.original(post, { persist: true, localOnly: localOnly === true })
      if (!result) return { ok: false, error: '没有可用的本地原图' }
      const { body, localVariant } = result
      if (localOnly !== true) notify()
      return { ok: true, bytes: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength), localVariant }
    } catch (error) {
      return { ok: false, error: String(error.message || error) }
    }
  })
  ipcMain.handle('wallpaper:next', async () => ({ ...await changePicture(rotation.step), state: state() }))
  ipcMain.handle('wallpaper:previous', async () => ({ ...await changePicture(rotation.previous), state: state() }))

  /** 主屏信息：预览框按真实比例画，所见即所得 */
  ipcMain.handle('wallpaper:screen', () => {
    const scr = primaryScreen()
    return scr ? { ok: true, ...scr } : { ok: false, error: '取不到屏幕信息' }
  })

  ipcMain.handle('wallpaper:pause', () => {
    if (canRotate()) rotation.pause()
    return state()
  })

  ipcMain.handle('wallpaper:resume', () => {
    if (canRotate()) { externalWallpaper = false; rotation.resume() }
    return state()
  })

  ipcMain.handle('wallpaper:applyNow', async (_e, draft) => {
    const result = await exclusively(() => applyDraft(draft))
    return { ...result, state: state() }
  })

  ipcMain.handle('wallpaper:reloadItems', () => {
    const count = reloadItems()
    return { ok: true, count, state: state() }
  })

  ipcMain.handle('wallpaper:cacheClear', () => {
    const r = pipeline.clearCache()
    return { ...r, state: state() }
  })

  ipcMain.handle('wallpaper:cacheGc', () => {
    const r = repo.gc(cacheDir(), { maxMB: cfg.cacheMaxMB(), maxAgeDays: cfg.cacheMaxAgeDays() })
    return { ...r, state: state() }
  })

  ipcMain.handle('wallpaper:openFolder', async () => {
    try {
      const error = await (deps.openPath ?? require('electron').shell.openPath)(cacheDir())
      return error ? { ok: false, error } : { ok: true }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })

  // ---- 启动 ----
  ensureTray()

  /**
   * 真正开始轮播。**必须等渲染层加载完再调** —— 首张图可能要走 canvas 转码，
   * webContents 还没 did-finish-load 时发请求必然拿不到回应，白白记一次失败。
   */
  function boot() {
    if (spectrum.enabled) {
      startFullscreenWatch()
      const initial = spectrum
      void requestMotion('visual', { visual: initial, ...spectrumImage() }).then(() => {
        if (!disposed && spectrum === initial && !motionError) refreshRecordBackground()
      })
    }
    if (!canRotate()) return false
    startFullscreenWatch()
    if (cfg.paused()) return false
    void changePicture(rotation.start)
    return true
  }

  return {
    state,
    boot,
    reloadItems,
    rotation,
    pipeline,
    cacheDir,
    refreshTray,
    hasTray: () => !!tray,
    isTrayResident: () => !!tray && cfg.trayResident(),
    /** 探针用：手动触发一次全屏检测，不必等 2 秒轮询 */
    pollFullscreen,
    primaryScreen,
    dispose: () => {
      disposed = true
      stopFullscreenWatch()
      rotation.dispose()
      pipeline.dispose()
      if (tray) tray.destroy()
      motion.dispose()
    }
  }
}

module.exports = {
  initWallpaper,
  KEYS,
  DEFAULT_INTERVAL,
  DEFAULT_OVERLAY_X,
  DEFAULT_OVERLAY_Y,
  clamp01
}
