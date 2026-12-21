/* ipc/download.cjs — 下载管理：队列、按源 Referer+代理、断点续传、并发上限
 *
 * 不变式（ADR-0007）：任一任务 MUST 最终落到 done / failed 之一。
 * 历史上的事故是「失败没有出口」——目录不存在 → createWriteStream ENOENT →
 * 写流错误无人接 → 主进程未捕获异常弹窗，而任务永远停在 downloading、进度条 0%。
 * 所以这里所有网络/写盘路径统一走 fail() 收口，且目录按需创建。
 */
const fs = require('node:fs')
const path = require('node:path')
const net = require('../net.cjs')
const { validateDir } = require('../download-dir.cjs')
const { postId } = require('./data.cjs')

/** 单个下载任务允许的最大体积（防止异常响应把内存/磁盘写爆） */
const MAX_BYTES = 512 * 1024 * 1024

class DownloadManager {
  constructor(registry, db, downloadDir) {
    this.registry = registry
    this.db = db
    this.downloadDir = downloadDir
    this.queue = [] // { id, post, filename, status, received, total, error }
    this.active = 0
    this.maxActive = 3
    this.listeners = new Set()
  }

  onChange(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  emit() {
    const snapshot = this.queue.map((t) => ({ ...t, post: { ...t.post } }))
    for (const fn of this.listeners) fn(snapshot)
  }

  /** 失败收口：置失败态、写原因、清理半成品、通知 UI。任何路径都只走这一处。 */
  fail(item, err) {
    item.status = 'failed'
    item.error = (err && (err.message || String(err))) || '下载失败'
    // 半成品清掉：否则下次续传会把坏字节当成已完成前缀
    try {
      if (item.target && fs.existsSync(item.target)) fs.rmSync(item.target, { force: true })
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    this.emit()
    return item
  }

  /** 目录按需创建（幂等）；失败即该任务失败，不让 ENOENT 变成主进程异常 */
  ensureDir() {
    fs.mkdirSync(this.downloadDir, { recursive: true })
  }

  /** 当前生效的下载目录（供 UI 显示） */
  getDownloadDir() {
    return this.downloadDir
  }

  /**
   * 切换下载目录（ADR-0026）。
   *
   * 只影响**此后新入队**的任务：`item.target` 是入队时就算好的契约
   * （`path.join(downloadDir, filename)`），这里绝不改写队列里已有的 target ——
   * 否则「重试一个已下了一半的文件」会变成「在另一个目录从头下」，而失败原因里毫无提示。
   *
   * 校验失败不抛异常，返回 `{ ok: false, error }`：设置页要能显示可读原因，
   * 且失败的设置请求不该让设置面板崩掉。
   */
  setDownloadDir(dir) {
    const v = validateDir(dir)
    if (!v.ok) return { ok: false, error: v.error }
    this.downloadDir = v.dir
    return { ok: true, dir: v.dir }
  }

  /**
   * 入队一个下载任务。
   *
   * ADR-0013：多档条目可以指定 `variant`，此时取该档地址、文件名带档位标记。
   * 不指定 variant 时行为与引入多档之前完全相同（`full_url` + asset_ext）。
   * ADR-0022：档位由渲染层的「下载质量」设置解析后传进来；主进程不判定质量。
   */
  async add(post, variant) {
    const chosen = variant && variant.url ? variant : null
    const url = chosen ? chosen.url : post.full_url
    const ext = guessExt(url, post.is_video, chosen ? chosen.ext : post.asset_ext)
    const filename = filenameOf(post, chosen, ext)
    const item = {
      id: idOf(post, chosen),
      post,
      url,
      variant: chosen,
      filename,
      target: path.join(this.downloadDir, filename),
      status: 'queued',
      received: 0,
      total: null,
      error: null
    }
    if (this.queue.some((t) => t.id === item.id)) return item
    this.queue.push(item)
    this.emit()
    this.pump()
    return item
  }

  /**
   * 批量入队（ADR-0023）：逐个按 id 幂等去重，已存在就跳过并计数。
   *
   * 刻意**不另写调度**：每个新任务都走上面那个 `add()`，它自己会 `pump()`，
   * 并发上限 `maxActive` 仍然只有一处（此处不碰 active / queue 的推进逻辑）。
   *
   * @returns {{ added:number, skipped:number, tasks:Array }}
   */
  async addMany(items) {
    const added = []
    let skipped = 0
    for (const it of Array.isArray(items) ? items : []) {
      if (!it || !it.post) {
        skipped++
        continue
      }
      const variant = it.variant && it.variant.url ? it.variant : null
      const id = idOf(it.post, variant)
      // 幂等：同条目同档已在队列（含已完成/失败）就不再重下
      if (this.queue.some((t) => t.id === id)) {
        skipped++
        continue
      }
      added.push(await this.add(it.post, variant))
    }
    return { added: added.length, skipped, tasks: added }
  }

  /**
   * 取消未开始的任务（ADR-0023）：只把 `queued` 的移出队列。
   *
   * 为什么不是新增 `cancelled` 终结态：`done`/`failed` 是既有不变式
   * （specs/wallpaper-download「下载任务必须进入终结态」）。用户主动取消
   * 还没开始的任务属于「从未发生」，不该污染失败列表、也不该被「重试全部失败」拉回来。
   * **绝不触碰 `downloading`** —— 半成品文件与写流都在跑，硬拔只会留下坏字节。
   */
  cancelQueued() {
    const before = this.queue.length
    this.queue = this.queue.filter((t) => t.status !== 'queued')
    const removed = before - this.queue.length
    if (removed > 0) this.emit()
    return { ok: true, removed }
  }

  /** 接收已转码好的字节直接落盘（AVIF→PNG 链路用，见 design D3） */
  async addBytes(post, bytes, ext, variant) {
    const chosen = variant && variant.url ? variant : null
    const safeExt = ext && /^\.(png|jpg|jpeg|webp|avif)$/i.test(ext) ? ext.toLowerCase() : '.png'
    const filename = filenameOf(post, chosen, safeExt)
    const id = idOf(post, chosen)
    // 结构化克隆过来的二进制可能是 ArrayBuffer / Uint8Array / Buffer，统一成 Buffer
    const buf = toBuffer(bytes)
    if (!buf) {
      return this.fail(
        {
          id,
          filename,
          target: path.join(this.downloadDir, filename),
          post,
          url: chosen ? chosen.url : post.full_url,
          variant: chosen,
          status: 'downloading',
          received: 0,
          total: null,
          error: null
        },
        new Error('转码结果为空或格式不可识别，未写入文件')
      )
    }
    const item = {
      id,
      post,
      url: chosen ? chosen.url : post.full_url,
      variant: chosen,
      filename,
      target: path.join(this.downloadDir, filename),
      status: 'downloading',
      received: 0,
      total: buf.length,
      error: null
    }
    // 同 id 已在队列里：替换为本次新任务（用户重新点了下载）
    const dup = this.queue.findIndex((t) => t.id === item.id)
    if (dup >= 0) this.queue.splice(dup, 1)
    this.queue.push(item)
    this.emit()
    try {
      this.ensureDir()
      fs.writeFileSync(item.target, buf)
      item.received = buf.length
      item.total = buf.length
      item.status = 'done'
      item.error = null
      this.recordDownload(item)
      this.emit()
    } catch (e) {
      this.fail(item, e)
    }
    return item
  }

  async pump() {
    while (this.active < this.maxActive) {
      const next = this.queue.find((t) => t.status === 'queued')
      if (!next) break
      next.status = 'downloading'
      this.active++
      this.emit()
      this.run(next).finally(() => {
        this.active--
        this.pump()
      })
    }
  }

  async run(item) {
    const a = this.registry.get(item.post.source)
    const target = item.target || path.join(this.downloadDir, item.filename)
    item.target = target
    try {
      this.ensureDir()

      // 需要浏览器会话的源（ADR-0008）：字节由 SessionFetcher 取回，这里只负责落盘与收口
      if (a?.sessionAsset && this.sessionFetcher) {
        const src = item.url || item.post.full_url
        const r = await this.sessionFetcher.fetch(item.post.source, src, { maxBytes: MAX_BYTES, home: a.sessionHome })
        if (!r.ok) throw new Error(r.error || '会话取图失败')
        const buf = r.bytes
        item.total = buf.length
        item.received = buf.length
        this.emit()
        fs.writeFileSync(target, buf)
        item.status = 'done'
        item.error = null
        this.recordDownload(item)
        this.emit()
        return
      }

      // 断点续传：已存在部分文件则 Range 续传
      const exist = fs.existsSync(target) ? fs.statSync(target).size : 0
      const srcUrl = item.url || item.post.full_url
      let res
      try {
        res = await net.requestStream(srcUrl, {
          source: item.post.source,
          referer: a?.needsReferer ? a.refererOrigin : null,
          range: exist > 0 ? `bytes=${exist}-` : undefined
        })
      } catch (e) {
        /**
         * **HTTP 416 = Range 越界**：本地那个文件已经是完整大小（常见于「上次其实下完了，
         * 但状态没落成 done」或用户重试了一个早已存在的文件）。这不是网络错误，
         * 也不该让任务失败 —— 把本地文件当成品收口即可。
         *
         * 批量下载会放大这个问题：一次入队多条历史文件时，每一条都白报一次 416 失败。
         */
        if (e && e.status === 416 && exist > 0) {
          item.received = exist
          item.total = exist
          item.status = 'done'
          item.error = null
          this.recordDownload(item)
          this.emit()
          return
        }
        throw e
      }
      const totalHdr = res.headers['content-length']
      item.total = totalHdr ? Number(totalHdr) + exist : null
      if (item.total && item.total > MAX_BYTES) {
        res.resume()
        throw new Error(`文件过大（${Math.round(item.total / 1048576)}MB，上限 ${MAX_BYTES / 1048576}MB）`)
      }

      const ws = fs.createWriteStream(target, exist > 0 ? { flags: 'a' } : {})
      let received = exist
      await new Promise((resolve, reject) => {
        let settled = false
        const done = (err) => {
          if (settled) return
          settled = true
          err ? reject(err) : resolve()
        }
        // 三条错误源全部接住：响应流、写流、以及 pipe 内部流转
        res.on('data', (c) => {
          received += c.length
          item.received = received
          if (received > MAX_BYTES) {
            res.destroy()
            ws.destroy()
            done(new Error('超出体积上限，已中断'))
            return
          }
          this.emit()
        })
        res.on('error', (e) => done(e))
        ws.on('error', (e) => done(e))
        res.on('end', () => ws.end())
        ws.on('finish', () => done())
        res.pipe(ws)
      })

      item.received = received
      item.total = item.total || received
      item.status = 'done'
      item.error = null
      this.recordDownload(item)
      this.emit()
    } catch (e) {
      this.fail(item, e)
    }
  }

  recordDownload(item) {
    if (!item.post.is_video && item.url && item.received > 0) {
      try {
        this.db.prepare('INSERT OR REPLACE INTO downloaded_images (post_id, url, file, bytes) VALUES (?, ?, ?, ?)')
          .run(postId(item.post), item.url, item.target, item.received)
      } catch (error) {
        console.warn('[download] 无法记录图片保存位置:', error.message)
      }
    }
    try {
      this.db
        .prepare(`INSERT OR REPLACE INTO interactions (post_id, kind, weight, at) VALUES (?, 'download', 1, ?)`)
        .run(item.id, Math.floor(Date.now() / 1000))
    } catch {
      /* 互动记录失败不该影响下载结果 */
    }
  }

  retry(id) {
    const t = this.queue.find((x) => x.id === id)
    if (t && t.status === 'failed') {
      t.status = 'queued'
      t.error = null
      t.received = 0
      this.emit()
      this.pump()
    }
  }

  clearDone() {
    this.queue = this.queue.filter((t) => t.status !== 'done')
    this.emit()
  }

  snapshot() {
    return this.queue.map((t) => ({ ...t, post: { ...t.post } }))
  }
}

/**
 * 任务 id：`源:源内 id` + 有档位时追加 `:WxH`。
 * 同一条目的不同档是不同任务（可并存、互不覆盖），这是 ADR-0013 的既有口径。
 * ADR-0023：批量入队靠它做幂等去重，所以**规则必须只有这一处**。
 */
function idOf(post, chosen) {
  return `${post.source}:${post.source_id}${chosen ? ':' + chosen.width + 'x' + chosen.height : ''}`
}

/**
 * 落盘文件名：`源-<id>` + 有档位时 `-WxH` + 扩展名。
 * ADR-0022：无档/单档条目**不带**分辨率的字段保持不变（文件名与引入多档前一致）。
 */
function filenameOf(post, chosen, ext) {
  return `${post.source}-${sanitize(post.source_id)}${
    chosen ? '-' + sanitize(`${chosen.width}x${chosen.height}`) : ''
  }${ext}`
}

/**
 * 把跨 IPC 过来的二进制统一成 Buffer。
 * 结构化克隆可能给出 ArrayBuffer / Uint8Array / Buffer（跨上下文后原型会变），
 * 也见过被 JSON 化后退化成 {0:..,1:..} 的形状 —— 一律按可识别形态兜住，
 * 认不出来就返回 null 让调用方明确失败，绝不写空文件。
 */
function toBuffer(bytes) {
  if (!bytes) return null
  if (Buffer.isBuffer(bytes)) return bytes
  if (bytes instanceof ArrayBuffer) return Buffer.from(new Uint8Array(bytes))
  if (ArrayBuffer.isView(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // 退化形态：类数组（{0:1,1:2,...,length:n}）
  if (typeof bytes === 'object' && typeof bytes.length === 'number' && bytes.length > 0) {
    try {
      return Buffer.from(Array.prototype.slice.call(bytes))
    } catch {
      return null
    }
  }
  return null
}

/**
 * 扩展名判定：优先用适配器声明的 asset_ext，其次看 URL 路径。
 * 绝不编造：URL 没有扩展名且没有声明时，按视频/图片给保守默认。
 */
function guessExt(url, isVideo, assetExt) {
  if (assetExt && /^\.[a-z0-9]+$/i.test(assetExt)) return assetExt.toLowerCase()
  const m = url ? /\.(jpg|jpeg|png|webp|avif|gif|mp4|webm|mov)$/i.exec(String(url).split('?')[0]) : null
  if (m) return '.' + m[1].toLowerCase()
  return isVideo ? '.mp4' : '.jpg'
}
function sanitize(s) {
  return String(s).replace(/[^\w.-]/g, '_').slice(0, 60)
}

module.exports = { DownloadManager, MAX_BYTES }
