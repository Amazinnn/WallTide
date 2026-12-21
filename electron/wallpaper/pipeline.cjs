/* wallpaper/pipeline.cjs — 取图 → 转码/滤镜 → 落缓存（ADR-0028 D6/D7）
 *
 * 分工原则（ADR-0028 D6）：
 *   - **填充模式走系统原生**（注册表 WallpaperStyle），不进这里 ——
 *     由系统按屏幕实际分辨率缩放，多分辨率与 DPI 变化下永远正确；
 *   - **滤镜与格式转码走渲染层 canvas**，因为主进程 nativeImage 解不了 webp/avif
 *     （实测：webp 返回空图，png/jpg 正常）。
 *
 * 缓存 key 含滤镜指纹：同一张图配不同滤镜是两份缓存（各自被 LRU 管），
 * 这样调滑块不会把「无滤镜原图」一起污染掉。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

/** Windows 桌面壁纸原生支持的格式（无需转码） */
const NATIVE_EXTS = new Set(['jpg', 'jpeg', 'png', 'bmp'])

/**
 * 默认滤镜：全 0 / 不叠加。指纹固定，保证「不调滤镜」永远命中同一份缓存。
 *
 * overlayX/overlayY 放在这里而不是 settings：时钟/文字是**烧进图片像素**的，
 * 位置变了成品就变了，必须参与 filtersHash。否则挪一下位置，桌面上的文字会停在原处。
 */
const DEFAULT_OVERLAY_X = 0.92
const DEFAULT_OVERLAY_Y = 0.93
const DEFAULT_FILTERS = Object.freeze({
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  blur: 0,
  grayscale: 0,
  vignette: 0,
  noise: 0,
  clock: false,
  text: '',
  overlayX: DEFAULT_OVERLAY_X,
  overlayY: DEFAULT_OVERLAY_Y
})

/** 从 URL 猜扩展名（拿不到就是空串 → 交给渲染层判断） */
function extFromUrl(url) {
  try {
    const p = new URL(url).pathname
    const m = /\.([a-z0-9]{2,5})$/i.exec(p)
    return m ? m[1].toLowerCase() : ''
  } catch {
    return ''
  }
}

function isDefaultFilters(f) {
  if (!f) return true
  for (const k of Object.keys(DEFAULT_FILTERS)) {
    if (k === 'text') {
      if ((f.text || '') !== '') return false
    } else if (k === 'clock') {
      if (f.clock === true) return false
    } else if (k === 'overlayX') {
      // 位置只有「非默认」才算改了，否则默认滤镜永远命不中 dflt
      if (Math.abs(Number(f.overlayX ?? DEFAULT_OVERLAY_X) - DEFAULT_OVERLAY_X) > 1e-6) return false
    } else if (k === 'overlayY') {
      if (Math.abs(Number(f.overlayY ?? DEFAULT_OVERLAY_Y) - DEFAULT_OVERLAY_Y) > 1e-6) return false
    } else if (Number(f[k] || 0) !== 0) return false
  }
  return true
}

/** 滤镜指纹：稳定序列化后取短哈希。默认滤镜固定返回 'dflt' */
function filtersHash(f) {
  if (isDefaultFilters(f)) return 'dflt'
  const norm = {}
  for (const k of Object.keys(DEFAULT_FILTERS).sort()) {
    norm[k] = f[k] === undefined ? DEFAULT_FILTERS[k] : f[k]
  }
  const h = crypto.createHash('sha1').update(JSON.stringify(norm)).digest('hex').slice(0, 10)
  return h
}

/** 补边成品额外按主屏尺寸区分 */
function cacheKey(postId, filters, blurredSides) {
  const key = `${postId}::${filtersHash(filters)}`
  return blurredSides ? `${key}::blurred-sides@${blurredSides.width}x${blurredSides.height}` : key
}

const MAX_IMAGE_BYTES = 40 * 1024 * 1024

/**
 * @param {object} deps
 * @param {object} deps.net             electron/net.cjs
 * @param {Map} [deps.registry]         实时来源注册表
 * @param {object} [deps.sessionFetcher] 与下载器共用的浏览器会话取图器
 * @param {(dir:string)=>any} deps.repo  electron/wallpaper/repo.cjs
 * @param {string} deps.cacheDir        已解析好的缓存目录
 * @param {(buf:Buffer, opts:object)=>Promise<Buffer|null>} deps.render
 *        渲染层合成（转码 + 滤镜）；渲染层不可用时应 resolve(null) 而不是抛
 * @param {()=>object} [deps.getSettings] 取 `{ maxMB, maxAgeDays }`，用于 gc
 */
function createPipeline(deps) {
  const { net, registry, sessionFetcher, repo, cacheDir, render, getSettings, findDownload } = deps
  const incoming = new Map()
  let cacheGeneration = 0

  /** 把流全部读进内存。壁纸图一般几 MB，可控 */
  function readStream(res) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      res.on('data', (c) => {
        total += c.length
        if (total > MAX_IMAGE_BYTES) {
          res.destroy()
          reject(new Error(`图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB，放弃`))
          return
        }
        chunks.push(c)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    })
  }

  async function fetchOriginal(post, opts) {
    let body
    try {
      const adapter = registry?.get(post.source)
      if (adapter?.sessionAsset) {
        if (!sessionFetcher) throw new Error('浏览器会话取图器不可用')
        const result = await sessionFetcher.fetch(post.source, post.full_url, {
          maxBytes: MAX_IMAGE_BYTES,
          home: adapter.sessionHome
        })
        if (!result.ok) throw new Error(result.error || '会话取图失败')
        body = result.bytes
      } else {
        const res = await net.requestStream(post.full_url, {
          source: post.source,
          referer: opts.referer || (adapter?.needsReferer ? adapter.refererOrigin : null),
          timeout: opts.timeout || 45000
        })
        body = await readStream(res)
      }
    } catch (e) {
      throw new Error(`下载失败：${(e && e.message) || e}`)
    }
    if (!body?.length) throw new Error('下载到的内容为空')
    return body
  }

  function writeCache(key, ext, body) {
    const file = path.join(cacheDir, repo.cacheFileName(key, ext))
    fs.mkdirSync(cacheDir, { recursive: true })
    const tmp = `${file}.tmp`
    try {
      fs.writeFileSync(tmp, body)
      fs.renameSync(tmp, file)
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* 保留原始写入错误。 */ }
      throw e
    }
    repo.touch(cacheDir, key, file, body.length)
    scheduleGc()
    return file
  }

  function originalKey(post) {
    const urlHash = crypto.createHash('sha256').update(post.full_url).digest('hex')
    return `${post.source}:${post.source_id}::original::${urlHash}`
  }

  async function readCached(key) {
    const hit = repo.lookup(cacheDir, key)
    if (!hit) return null
    try {
      const body = await fs.promises.readFile(hit.file)
      return body.length ? body : null
    } catch {
      return null
    }
  }

  async function readDownload(entry) {
    if (!entry || entry.bytes <= 0 || entry.bytes > MAX_IMAGE_BYTES) return null
    try {
      const stat = await fs.promises.stat(entry.file)
      if (!stat.isFile() || stat.size !== entry.bytes) return null
      const body = await fs.promises.readFile(entry.file)
      return body.length === entry.bytes ? body : null
    } catch {
      return null
    }
  }

  async function cachedPreview(postId, post, appliedKey) {
    const raw = post?.full_url ? await readCached(originalKey(post)) : null
    return raw || await readDownload(findDownload?.(postId)) || readCached(appliedKey)
  }

  async function original(post, opts = {}) {
    if (!post?.full_url) throw new Error('这张图没有原图地址')
    const postId = `${post.source}:${post.source_id}`
    const key = originalKey(post)
    const ext = extFromUrl(post.full_url)
    const generation = cacheGeneration
    const download = findDownload?.(postId)
    if (download?.url === post.full_url) {
      const body = await readDownload(download)
      if (body) return { body, ext: path.extname(download.file).slice(1).toLowerCase(), localVariant: false, onDisk: true }
    }
    const cached = await readCached(key)
    if (cached) {
      if (!opts.prefetch) repo.markUsed(cacheDir, key)
      return { body: cached, ext, localVariant: false, onDisk: true }
    }
    if (NATIVE_EXTS.has(ext)) {
      // 无效果的原生格式成品与下载的原图是同一份字节。
      const uneditedKey = cacheKey(postId, null)
      const body = await readCached(uneditedKey)
      if (body) {
        if (!opts.prefetch) repo.markUsed(cacheDir, uneditedKey)
        return { body, ext, localVariant: false, onDisk: true }
      }
    }
    if (download && download.url !== post.full_url) {
      const body = await readDownload(download)
      if (body) return { body, ext: path.extname(download.file).slice(1).toLowerCase(), localVariant: true, onDisk: true }
    }
    if (opts.localOnly) return null

    let request = incoming.get(key)
    if (!request) {
      request = fetchOriginal(post, opts).finally(() => { incoming.delete(key) })
      incoming.set(key, request)
    }
    const body = await request
    if (opts.persist && generation === cacheGeneration && !repo.lookup(cacheDir, key)) {
      try { writeCache(key, 'original', body) } catch { /* 写入失败时仍可预览下载成功的图片。 */ }
    }
    return { body, ext, localVariant: false }
  }

  /**
   * 保证拿到一张可用的壁纸文件。
   *
   * @param {object} opts
   * @param {boolean} [opts.prefetch] 预取模式：**不更新 LRU 的 usedAt**
   *   （预取 ≠ 用过。若预取就算用过，那些从没真正上过桌面的图会一直躲过淘汰，
   *   反而把真正用过的图挤出去）
   * @returns {Promise<{ ok:true, file:string, bytes:number, fromCache:boolean, ext:string, key:string }
   *                  | { ok:false, error:string }>}
   */
  async function ensure(post, filters, opts = {}) {
    const { prefetch: isPrefetch = false, blurredSides } = opts
    if (!post || !post.full_url) return { ok: false, error: '这张图没有原图地址' }
    const postId = `${post.source}:${post.source_id}`
    const needFilters = !isDefaultFilters(filters)
    const generation = cacheGeneration
    let key = cacheKey(postId, filters, blurredSides)

    // ① 缓存命中
    const hit = repo.lookup(cacheDir, key)
    if (hit) {
      if (!isPrefetch) repo.markUsed(cacheDir, key)
      return { ok: true, file: hit.file, bytes: hit.bytes, fromCache: true, ext: path.extname(hit.file).slice(1), key }
    }

    // ② 下载原图
    let source
    try {
      source = await original(post, opts)
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }

    // ③ 判断要不要过渲染层
    const { body: buf, ext: srcExt } = source
    if (source.localVariant) {
      const digest = crypto.createHash('sha256').update(buf).digest('hex')
      key += `::download@${digest}`
      const variant = repo.lookup(cacheDir, key)
      if (variant) {
        if (!isPrefetch) repo.markUsed(cacheDir, key)
        return { ok: true, file: variant.file, bytes: variant.bytes, fromCache: true, ext: path.extname(variant.file).slice(1), key }
      }
    }
    const needConvert = !NATIVE_EXTS.has(srcExt)

    let out = buf
    let outExt = NATIVE_EXTS.has(srcExt) ? (srcExt === 'jpeg' ? 'jpg' : srcExt) : 'jpg'

    if (needConvert || needFilters || blurredSides) {
      let rendered = null
      try {
        rendered = await render(buf, { ext: srcExt, filters, postId, blurredSides })
      } catch (e) {
        return { ok: false, error: `渲染层合成失败：${(e && e.message) || e}` }
      }
      if (!rendered || !rendered.length) {
        // 渲染层不可用（窗口被销毁等）→ 明确失败，让轮播跳过这张，不要落一个坏文件
        return { ok: false, error: '渲染层不可用，无法转码/滤镜' }
      }
      out = rendered
      outExt = 'jpg'
    }

    // ④ 落盘
    let file
    try {
      file = writeCache(key, outExt, out)
    } catch (e) {
      return { ok: false, error: `写入缓存失败：${(e && e.code) || e}` }
    }

    if (out !== buf && !source.onDisk && generation === cacheGeneration) {
      const rawKey = originalKey(post)
      if (!repo.lookup(cacheDir, rawKey)) {
        try { writeCache(rawKey, 'original', buf) } catch { /* The installed wallpaper remains usable. */ }
      }
    }

    const bytes = out.length
    // 预取落盘后不标记 usedAt：它还没上过桌面，不能算「用过」
    if (isPrefetch) {
      // touch 会写 usedAt；预取场景把它改回 0，表示「新下载但未使用」
      repo.markUnused && repo.markUnused(cacheDir, key)
    }

    return { ok: true, file, bytes, fromCache: false, ext: outExt, key }
  }

  let gcTimer = null
  /** 合并短时间内的多次换图为一次清理，避免连播时反复扫目录 */
  function scheduleGc() {
    if (gcTimer) return
    gcTimer = setTimeout(() => {
      gcTimer = null
      try {
        const s = (getSettings && getSettings()) || {}
        repo.gc(cacheDir, { maxMB: s.maxMB, maxAgeDays: s.maxAgeDays })
      } catch {
        /* 清理失败不影响已生效的壁纸 */
      }
    }, 1500)
    if (gcTimer.unref) gcTimer.unref()
  }

  function dispose() {
    cacheGeneration++
    if (gcTimer) {
      clearTimeout(gcTimer)
      gcTimer = null
    }
  }

  function clearCache() {
    cacheGeneration++
    return repo.clear(cacheDir)
  }

  return { ensure, original, cachedPreview, clearCache, scheduleGc, dispose, cacheKey, filtersHash, isDefaultFilters }
}

module.exports = {
  createPipeline,
  cacheKey,
  filtersHash,
  isDefaultFilters,
  extFromUrl,
  DEFAULT_FILTERS,
  DEFAULT_OVERLAY_X,
  DEFAULT_OVERLAY_Y,
  NATIVE_EXTS
}
