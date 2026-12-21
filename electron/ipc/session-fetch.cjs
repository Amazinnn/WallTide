/* ipc/session-fetch.cjs — 用 Chromium 网络栈取「被反爬保护的站内资源」
 *
 * 为什么需要这一层（ADR-0008，均为实测结论）：
 *  · AnimePictures 的原图地址是 https://api.anime-pictures.net/pictures/get_image/<id>-<W>x<H><ext>
 *    （只需 id 与 WxH，无需 tags slug；实测 4 条全部字节数与像素吻合）。
 *  · 该地址在「主进程 Node https 直连」下返回 403；把会话 Cookie 抄给 Node 也仍是 403/307。
 *  · 但在 Chromium 渲染上下文里（同源页面内）请求就返回 200，且**不需要 cf_clearance**。
 *    即拦截依据是 TLS/HTTP2 指纹或浏览器行为特征，不是 Cookie。
 *  · 因此：预热一个隐藏窗口访问站点首页建立会话，之后在页面内 fetch，把字节交回主进程。
 *
 * ADR-0016 追加两种能力，语义独立（插件清单里是 sessionPage / sessionAsset 两个开关）：
 *  · fetchPage(url) —— 取**文本页面**（HTML/JSON）。用 `session.fetch`（Chromium 网络栈，不开窗）。
 *    实测 alphacoders：纯 Chrome UA 不够，还必须整套 client hints；且 `Sec-Fetch-*` 是
 *    Chromium 的 forbidden header，手工写 `Sec-Fetch-Mode: cors` 会 net::ERR_INVALID_ARGUMENT。
 *  · fetch(source, url) —— 取**资源字节**。走隐藏窗口内 fetch（跨子域、带站点会话）。
 *
 * 纪律：
 *  · 只对清单声明了对应开关的源启用，不改变其它源的网络路径。
 *  · 取不到就明确失败，不退化成「静默用预览图冒充原图」。
 *  · 会话预热目标由清单的 sessionHome 提供，**不再有硬编码的源清单**。
 */
const { BrowserWindow, session } = require('electron')

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'

/**
 * 让 Chromium 网络栈看起来完全是 Chrome（实测只有这一组能过 Cloudflare）：
 * UA 必须是纯 Chrome（Electron 默认 UA 带 `Electron/33.x`），
 * 并且必须显式带上 6 颗 client hints。缺 client hints 一样 403。
 */
const CHROME_HINTS = {
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-CH-UA': '"Chromium";v="133", "Not(A:Brand";v="24", "Google Chrome";v="133"',
  'Sec-CH-UA-Mobile': '?0',
  'Sec-CH-UA-Platform': '"Windows"',
  'Sec-CH-UA-Platform-Version': '"10.0.0"',
  'Sec-CH-UA-Arch': '"x86"',
  'Sec-CH-UA-Bitness': '"64"',
  'Sec-CH-UA-Full-Version-List': '"Chromium";v="133.0.0.0", "Not(A:Brand";v="24.0.0.0", "Google Chrome";v="133.0.0.0"'
}
const PAGE_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'

class SessionFetcher {
  constructor({ partition = 'persist:session-fetch', timeoutMs = 120000 } = {}) {
    this.partition = partition
    this.timeoutMs = timeoutMs
    this.win = null
    this.session = null
    this.warmed = new Map() // source -> ts
    this.queue = Promise.resolve()
    this.destroyed = false
    /** 代理地址：由 main.cjs 在读取设置后注入，保证与其它源的出网方式一致 */
    this.proxyUrl = null
    this.lastError = null
  }

  /** 由 main.cjs 注入：设置里改了代理地址要同步过来，否则隐藏窗口会绕开用户配置 */
  setProxyUrl(url) {
    if (!url) return
    this.proxyUrl = url
    if (this.session) {
      this.session.setProxy({ proxyRules: url }).catch(() => {})
    }
  }

  ensureSession() {
    if (!this.session) {
      this.session = session.fromPartition(this.partition)
      this.session.setUserAgent(CHROME_UA)
      if (this.proxyUrl) {
        // 与 net.cjs 的按源代理保持同一出口：否则「直连能通/不通」的行为会与其它源不一致
        this.session.setProxy({ proxyRules: this.proxyUrl }).catch(() => {})
      }
    }
    return this.session
  }

  /**
   * 取文本页面（sessionPage）。不开窗，用 Chromium 网络栈。
   * @returns {Promise<{ok: boolean, text?: string, status?: number, error?: string}>}
   */
  async fetchPage(url, { referer = null, headers = {}, timeout = 30000 } = {}) {
    if (this.destroyed) return { ok: false, error: '会话取页面已销毁' }
    const sess = this.ensureSession()
    const hdrs = {
      'User-Agent': CHROME_UA,
      Accept: PAGE_ACCEPT,
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Cache-Control': 'no-cache',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
      ...CHROME_HINTS,
      ...headers
    }
    if (referer) hdrs.Referer = referer
    try {
      const res = await Promise.race([
        sess.fetch(url, { headers: hdrs, redirect: 'follow' }),
        new Promise((_r, j) => setTimeout(() => j(new Error('会话取页面超时')), timeout))
      ])
      const text = await res.text()
      if (!res.ok) {
        this.lastError = `HTTP ${res.status}`
        return { ok: false, status: res.status, error: this.lastError }
      }
      this.lastError = null
      return { ok: true, status: res.status, text }
    } catch (e) {
      this.lastError = (e && e.message) || String(e)
      return { ok: false, error: this.lastError }
    }
  }

  /** 隐藏窗口：只做「同源页面内 fetch」的载体，不加载用户界面 */
  ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win
    const sess = this.ensureSession()
    this.win = new BrowserWindow({
      show: false,
      width: 1400,
      height: 900,
      webPreferences: {
        session: sess,
        images: false, // 只为取字节，不需要解码
        javascript: true,
        webSecurity: false, // 允许跨子域 fetch（站点自身就是跨 api 子域取图）
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: true
      }
    })
    this.win.webContents.setUserAgent(CHROME_UA)
    return this.win
  }

  /** 预热：先访问站点首页，让 Cloudflare/站点发放会话凭据。home 由清单的 sessionHome 提供。 */
  async warm(source, home) {
    if (!home) return
    const last = this.warmed.get(source)
    // 10 分钟内复用同一会话，避免每次下载都重新握手（也减少被限流的概率）
    if (last && Date.now() - last < 10 * 60 * 1000) return
    const win = this.ensureWindow()
    const current = win.webContents.getURL()
    const alreadyHere = current && current.startsWith(home)
    if (!alreadyHere) {
      await win.loadURL(home)
    }
    // 等标题从挑战页变成真实标题（最多 30s）
    for (let i = 0; i < 30; i++) {
      const title = await win.webContents.executeJavaScript('document.title').catch(() => '')
      if (title && !/请稍候|Just a moment|attention required|^$/i.test(title)) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    this.warmed.set(source, Date.now())
  }

  /** 串行执行，避免并发把站点惹毛（也避免多份大字节同时驻留内存） */
  enqueue(fn) {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * 取一份资源字节（sessionAsset）。
   * @param {string} source 源 id
   * @param {string} url 资源地址
   * @param {{maxBytes?: number, home?: string}} opts home = 清单的 sessionHome（预热目标）
   * @returns {Promise<{ok: boolean, bytes?: Buffer, contentType?: string|null, error?: string}>}
   */
  fetch(source, url, { maxBytes = 128 * 1024 * 1024, home = null } = {}) {
    if (this.destroyed) return Promise.resolve({ ok: false, error: '取图器已销毁' })
    if (!home) {
      return Promise.resolve({ ok: false, error: `源 ${source} 未声明 sessionHome，无法建立会话` })
    }
    return this.enqueue(async () => {
      const started = Date.now()
      try {
        await this.warm(source, home)
        const win = this.ensureWindow()
        // 超时保护：31MB 级别的大图在慢线路上可能很久，但绝不能无限等（否则任务永不终结）
        const res = await Promise.race([
          win.webContents.executeJavaScript(`(async () => {
          const url = ${JSON.stringify(url)}
          const maxBytes = ${Number(maxBytes)}
          try {
            const r = await fetch(url, {
              credentials: 'include',
              referrer: ${JSON.stringify(home)},
              cache: 'no-store'
            })
            if (!r.ok) return JSON.stringify({ ok: false, error: 'HTTP ' + r.status })
            const buf = new Uint8Array(await r.arrayBuffer())
            if (buf.length > maxBytes) return JSON.stringify({ ok: false, error: '资源过大 ' + buf.length })
            // 分块转 base64，避免超长 apply 参数栈
            let s = ''
            for (let i = 0; i < buf.length; i += 8192) {
              s += String.fromCharCode.apply(null, buf.subarray(i, i + 8192))
            }
            return JSON.stringify({ ok: true, ct: r.headers.get('content-type'), b64: btoa(s) })
          } catch (e) {
            return JSON.stringify({ ok: false, error: String((e && e.message) || e) })
          }
        })()`),
          new Promise((resolve) =>
            setTimeout(
              () => resolve(JSON.stringify({ ok: false, error: `会话取图超时（${Math.round(this.timeoutMs / 1000)}s）` })),
              this.timeoutMs
            )
          )
        ])
        const parsed = typeof res === 'string' ? JSON.parse(res) : res
        if (!parsed || !parsed.ok) {
          this.lastError = (parsed && parsed.error) || '会话取图失败'
          return { ok: false, error: this.lastError }
        }
        const bytes = Buffer.from(parsed.b64 || '', 'base64')
        if (!bytes.length) {
          this.lastError = '取回内容为空'
          return { ok: false, error: this.lastError }
        }
        this.lastError = null
        return { ok: true, bytes, contentType: parsed.ct || null, elapsedMs: Date.now() - started }
      } catch (e) {
        this.lastError = (e && e.message) || String(e)
        return { ok: false, error: this.lastError }
      }
    })
  }

  destroy() {
    this.destroyed = true
    try {
      if (this.win && !this.win.isDestroyed()) this.win.destroy()
    } catch {
      /* ignore */
    }
    this.win = null
  }
}

module.exports = { SessionFetcher, CHROME_UA, CHROME_HINTS }
