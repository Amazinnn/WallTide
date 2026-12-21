/* net.cjs — HTTP with per-source rate gate + referer + backoff + 按源代理
 * 统一 Node http/https：代理请求走 HTTP CONNECT 隧道（零依赖原生实现）；
 * 直连请求直连。流式响应（Node 响应对象）供下载管线复用。 */
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const zlib = require('node:zlib')
const { setTimeout: sleep } = require('node:timers/promises')
const { URL } = require('node:url')

const MINUTE = 60 * 1000

/** 默认浏览器 UA：部分站点对非浏览器 UA 返回精简页/挑战页 */
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'

/**
 * 按源限速闸门（ADR-0020）。
 *
 * 两层语义必须分开，这里曾经把它们混成一个 `Math.max`：
 *  · **间隔闸门**（minIntervalMs）：同一源两次请求之间强制空等。默认**关闭**。
 *    实测它的行为不是「串行」而是「1 发 + N 齐射」：`acquire()` 读完 `last` 之后
 *    **在任何 await 之前**就写了 `last = now`，所以同一轮 microtask 里进来的并发
 *    全部看到同一个旧 `last`、算出同一个 wait、在同一毫秒一起放行。结果既没防住
 *    齐射（N 个请求同毫秒命中同一站点），又把 N 条详情补抓串成 N × interval 的
 *    线性耗时（moewalls 8 × 2500 = 20s，超过 12s 预算 → 整源在搜索里消失）。
 *  · **退避**（penalize → backoffUntil）：被 429/4xx/超时打到后指数退避。
 *    这一层**永远生效**，不受开关影响 —— 它才是真正防止把站点打爆的安全网。
 *
 * 关掉间隔闸门后，「不踩踏」的保障从「固定空等」换成「按实际反馈退避」：
 * 站点一有 429/超时立刻自我降速，比预先猜一个 interval 更准。
 */
class RateGate {
  constructor() {
    this.gates = new Map()   // sourceId -> { minIntervalMs, last: 0, backoffUntil: 0 }
    this.intervalEnabled = false
  }
  /** 开关间隔闸门（默认关）。退避不受影响，见类注释。 */
  setIntervalEnabled(on) {
    this.intervalEnabled = !!on
  }
  register(sourceId, minIntervalMs) {
    this.gates.set(sourceId, { minIntervalMs, last: 0, backoffUntil: 0 })
  }
  async acquire(sourceId, signal) {
    const g = this.gates.get(sourceId)
    if (!g) return
    const now = Date.now()
    // 退避永远优先，与间隔开关无关：被限速过的源必须等
    const backoffWait = g.backoffUntil - now
    if (backoffWait > 0) {
      await sleep(backoffWait, undefined, { signal })
      g.last = Date.now()
      return
    }
    if (!this.intervalEnabled) return   // 间隔闸门关闭 → 不空等，直接发
    const wait = g.last + g.minIntervalMs - now
    if (wait > 0) await sleep(wait, undefined, { signal })
    g.last = Date.now()
  }
  penalize(sourceId) {
    const g = this.gates.get(sourceId)
    if (!g) return
    const cur = Math.max(0, g.backoffUntil - Date.now())
    g.backoffUntil = Date.now() + Math.min(5 * MINUTE, 1000 * 2 ** Math.min(5, cur / 1000 + 1))
  }
  reset(sourceId) {
    const g = this.gates.get(sourceId)
    if (g) g.backoffUntil = 0
  }
  state() {
    const out = {}
    for (const [k, g] of this.gates) {
      out[k] = { backingOff: g.backoffUntil > Date.now(), until: g.backoffUntil }
    }
    return out
  }
}

const gate = new RateGate()

/** 每源代理开关与代理地址（主进程从设置加载） */
const sourceProxy = new Map()  // sourceId -> boolean
let proxyUrl = process.env.HTTP_PROXY || process.env.HTTPS_PROXY || 'http://127.0.0.1:7890'

function setSourceProxy(id, on) {
  sourceProxy.set(id, !!on)
}
function setProxyUrl(url) {
  if (url) proxyUrl = url
}
function sourceProxyMap() {
  return Object.fromEntries(sourceProxy)
}
function proxyOf() {
  return proxyUrl
}

/** CONNECT 隧道 agent：继承 http.Agent（https-proxy-agent 同款模式），
 *  createConnection 内完成 CONNECT 握手 + tls.connect，返回 TLS socket */
const tls = require('node:tls')

class ProxyAgent extends http.Agent {
  constructor(proxy, signal) {
    super({ keepAlive: false })
    this._proxy = new URL(proxy)
    this._signal = signal
    // 声明为 https agent（协议校验 + 默认端口 443），与 https-proxy-agent 同款
    this.protocol = 'https:'
    this.defaultPort = 443
  }
  createConnection(opts, cb) {
    const p = this._proxy
    const socket = net.connect({ port: Number(p.port) || 7890, host: p.hostname, signal: this._signal }, () => {
      socket.write(`CONNECT ${opts.host}:${opts.port} HTTP/1.1\r\nHost: ${opts.host}:${opts.port}\r\n\r\n`)
    })
    let buffer = Buffer.alloc(0)
    socket.on('data', function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk])
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx === -1) return
      socket.removeListener('data', onData)
      socket.pause()
      const statusLine = buffer.slice(0, buffer.indexOf('\r\n')).toString()
      if (!/ 200 /.test(statusLine)) {
        socket.destroy()
        cb(new Error(`proxy CONNECT failed: ${statusLine}`))
        return
      }
      // CONNECT 响应后续 chunk 可能已捎带 TLS 数据，暂停后回放余量
      const leftover = buffer.slice(idx + 4)
      if (leftover.length) socket.unshift(leftover)
      const t = tls.connect({ socket, servername: opts.servername || opts.host }, () => cb(null, t))
      t.on('error', (e) => cb(e))
    })
    socket.on('error', (e) => cb(e))
  }
}

/** 统一请求：返回 Node 响应对象（可读流 + statusCode + headers.get） */
async function requestOnce(url, { headers = {}, timeout = 20000, proxy = false, signal }) {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const opts = {
    hostname: u.hostname,
    port: u.port,
    path: u.pathname + u.search,
    headers,
    signal,
    method: 'GET'
  }
  if (proxy && u.protocol === 'https:') opts.agent = new ProxyAgent(proxyUrl, signal)
  else if (proxy) {
    // http 目标走代理：直接向代理发绝对 URI
    opts.path = url
    opts.hostname = new URL(proxyUrl).hostname
    opts.port = new URL(proxyUrl).port
    opts.headers = { ...headers, host: u.host }
  }
  return await new Promise((resolve, reject) => {
    const req = lib.request(opts, (res) => resolve(res))
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

/** 文本响应的原始字节上限：超限明确报错，不静默截断（截断会让解析器给出半份数据） */
const MAX_TEXT_BYTES = 16 * 1024 * 1024

/**
 * 按 Content-Encoding 解压文本响应体（ADR-0013）。
 *
 * 为什么必须做：不同站点、甚至同一站点的不同路径，是否压缩不一致。实测
 * wallpaperscraft.com 的 `/catalog/*` 在**未声明 Accept-Encoding** 时也返回
 * `content-encoding: gzip` 且正文是压缩字节，而 `/search/` 与详情页是明文。
 * 只按 UTF-8 解码压缩体会得到一堆二进制，表现为「拿到了 200 但解析不出任何条目」
 * —— 典型的静默失败，所以解压放在传输层，任何一个源都不会再漏掉。
 *
 * @param {Buffer} buf 原始响应体
 * @param {string|undefined} contentEncoding 响应头 `content-encoding`
 * @returns {Buffer} 解压后的字节；非压缩体原样返回
 */
function decodeBody(buf, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase()
  const looksGzip = buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf)
    if (enc.includes('gzip') || looksGzip) return zlib.gunzipSync(buf)
    if (enc.includes('deflate')) return zlib.inflateSync(buf)
  } catch (e) {
    throw new Error(`响应解压失败（content-encoding=${enc || 'none'}）：${e.message}`)
  }
  return buf
}

/** 读文本：先解压再解码；超限抛错 */
async function readText(res) {
  const body = await new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    res.on('data', (c) => {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c)
      total += b.length
      if (total > MAX_TEXT_BYTES) {
        reject(new Error(`响应体过大（>${MAX_TEXT_BYTES} 字节），已中止读取`))
        res.destroy()
        return
      }
      chunks.push(b)
    })
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', reject)
  })
  return decodeBody(body, res.headers['content-encoding']).toString('utf8')
}

function checkStatus(res, source) {
  if (res.statusCode === 429 || res.statusCode === 603) {
    if (source) gate.penalize(source)
    const err = new Error(`rate limited: ${res.statusCode}`)
    err.rateLimited = true
    throw err
  }
  if (res.statusCode >= 400) {
    if (source) gate.penalize(source)
    const err = new Error(`HTTP ${res.statusCode}`)
    err.status = res.statusCode
    throw err
  }
}

async function fetchJson(url, opts = {}) {
  const { source, referer, timeout = 20000 } = opts
  const proxy = source ? sourceProxy.get(source) : !!opts.proxy
  if (source) await gate.acquire(source)
  const headers = { 'User-Agent': opts.ua || 'Mozilla/5.0 WallpaperApp/0.1', Accept: 'application/json' }
  if (referer) headers.Referer = referer
  try {
    const res = await requestOnce(url, { headers, timeout, proxy })
    checkStatus(res, source)
    return JSON.parse(await readText(res))
  } catch (e) {
    if (!e.rateLimited && (e.name === 'TimeoutError' || e.status || /timeout|CONNECT/i.test(e.message || ''))) {
      if (source) gate.penalize(source)
    }
    throw e
  }
}

async function fetchText(url, opts = {}) {
  const { source, referer, timeout = 20000 } = opts
  const proxy = source ? sourceProxy.get(source) : !!opts.proxy
  if (source) await gate.acquire(source)
  // opts.headers：适配器需要的额外请求头（例如 dpm 的 `X-Requested-With: XMLHttpRequest`
  // —— 不带它站点会 302 到 /404.html，属于「静默失败」，只能靠调用方显式声明）
  const headers = { 'User-Agent': opts.ua || CHROME_UA, ...(opts.headers || {}) }
  if (referer) headers.Referer = referer
  try {
    const res = await requestOnce(url, { headers, timeout, proxy })
    checkStatus(res, source)
    return await readText(res)
  } catch (e) {
    if (!e.rateLimited && (e.name === 'TimeoutError' || e.status || /timeout|CONNECT/i.test(e.message || ''))) {
      if (source) gate.penalize(source)
    }
    throw e
  }
}

/** 下载管线专用：拿原始流响应
 *
 * **注意：这里不解压，按字节原样透传。** 下载的是图片/视频本体，不是文本；
 * 即便 CDN 对媒体返回 `content-encoding`，解压会破坏 Range 续传语义与体积统计。
 * 解压只发生在 `readText`（文本路径），不要把它搬到这里。 */
async function requestStream(url, { source, referer, headers: extra = {}, timeout = 60000, range, signal } = {}) {
  const proxy = source ? sourceProxy.get(source) : false
  try {
    if (source) await gate.acquire(source, signal)
    signal?.throwIfAborted()
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('等待网络退避超时'), { code: 'SOURCE_QUEUE_TIMEOUT' })
    throw error
  }
  const headers = { 'User-Agent': 'Mozilla/5.0 WallpaperApp/0.1', ...extra }
  if (referer) headers.Referer = referer
  if (range) headers.Range = range
  try {
    const res = await requestOnce(url, { headers, timeout, proxy, signal })
    if (res.statusCode === 429 || res.statusCode === 603) {
      res.destroy()
      if (source) gate.penalize(source)
      const err = new Error(`rate limited: ${res.statusCode}`)
      err.rateLimited = true
      throw err
    }
    if (res.statusCode >= 400) {
      res.destroy()
      if (source) gate.penalize(source)
      const err = new Error(`HTTP ${res.statusCode}`)
      // 带上状态码：调用方需要区分 416（Range 越界）这类「不是网络错误」的响应
      err.status = res.statusCode
      throw err
    }
    return res
  } catch (e) {
    if (!e.rateLimited && (e.name === 'TimeoutError' || e.status || /timeout|CONNECT/i.test(e.message || ''))) {
      if (source) gate.penalize(source)
    }
    throw e
  }
}

/** 只有这些 content-type 才可能是「图片/视频本体」，用于识破错误页与兜底图 */
const MEDIA_TYPE_RE = /^(image|video)\//i

/**
 * 探测远端媒体文件的体积。
 *
 * 纪律（ADR-0008 教训）：
 *  · **状态码必须是 2xx**。曾经不看状态码，于是 404 错误页的 content-length 被当成了文件体积；
 *  · **content-type 必须是 image/* 或 video/***。曾经只看长度，于是某些站对任意未知路径
 *    返回的同一张 5838 字节兜底图被当成「资源命中」；
 *  · HEAD 不可信时退回 `Range: bytes=0-0`，从 Content-Range 读总长；
 *  · 无法判定就返回 null —— 宁可「不知道」，也不给一个会让上层误判的数字。
 *
 * @returns {Promise<{bytes: number|null, contentType?: string|null, reason?: string}>}
 */
async function probeSize(url, { source, referer, timeout = 12000, depth = 0 } = {}) {
  const proxy = source ? sourceProxy.get(source) : false
  const headers = { 'User-Agent': CHROME_UA }
  if (referer) headers.Referer = referer

  const attempt = async (method, extra) => {
    const u = new URL(url)
    const lib = u.protocol === 'https:' ? https : http
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { ...headers, ...extra } }
    if (proxy && u.protocol === 'https:') opts.agent = new ProxyAgent(proxyUrl)
    return await new Promise((resolve, reject) => {
      const req = lib.request(opts, (res) => {
        const h = res.headers
        res.resume()
        resolve({ status: res.statusCode, headers: h })
      })
      req.setTimeout(timeout, () => req.destroy(new Error('probe timeout')))
      req.on('error', reject)
      req.end()
    })
  }

  const fromHeaders = (res) => {
    const ct = String(res.headers['content-type'] || '')
    if (!MEDIA_TYPE_RE.test(ct)) return { bytes: null, contentType: ct || null, reason: 'not-media:' + (ct || 'none') }
    const len = Number(res.headers['content-length'] || 0)
    if (len > 0) return { bytes: len, contentType: ct }
    return null
  }

  try {
    const head = await attempt('HEAD')
    if (head.status >= 300 && head.status < 400 && head.headers.location && depth < 4) {
      const next = new URL(head.headers.location, url).toString()
      return await probeSize(next, { source, referer, timeout, depth: depth + 1 })
    }
    // HEAD 成功且给出可信媒体长度 → 直接用。
    // 注意：HEAD 返回 405/403/501 是**常态**（很多 CDN 禁 HEAD），不能因此放弃，
    // 必须继续用 Range 探测；只有「明确不是媒体」（如 404）才提前收手。
    if (head.status === 200) {
      const viaHead = fromHeaders(head)
      if (viaHead && viaHead.bytes) return viaHead
      if (viaHead && !viaHead.bytes && head.headers['content-length']) {
        // 200 但类型不是媒体（错误页/兜底图）→ 不可能靠 Range 变好
        return viaHead
      }
    } else if (head.status === 404 || head.status === 410) {
      return { bytes: null, contentType: null, reason: 'http-' + head.status }
    }

    // HEAD 没给出可用长度（405/403/无 content-length/非媒体类型）→ 用 Range 取总长
    const r = await attempt('GET', { Range: 'bytes=0-0' })
    if (r.status >= 300 && r.status < 400 && r.headers.location && depth < 4) {
      const next = new URL(r.headers.location, url).toString()
      return await probeSize(next, { source, referer, timeout, depth: depth + 1 })
    }
    // 206 = 部分内容（正常）；200 = 站点忽略了 Range，也可接受但要校验类型
    if (r.status !== 206 && r.status !== 200) {
      return { bytes: null, contentType: null, reason: 'http-' + r.status }
    }
    const ct = String(r.headers['content-type'] || '')
    if (!MEDIA_TYPE_RE.test(ct)) {
      return { bytes: null, contentType: ct || null, reason: 'not-media:' + (ct || 'none') }
    }
    // 优先 Content-Range 的总长（最可信）
    const cr = String(r.headers['content-range'] || '')
    const m = /\/(\d+)$/.exec(cr)
    if (m) return { bytes: Number(m[1]), contentType: ct }
    // 站点忽略 Range 而返回了完整 200 + 长度：这个长度是可信的
    const full = Number(r.headers['content-length'] || 0)
    if (r.status === 200 && full > 0) return { bytes: full, contentType: ct }
    return { bytes: null, contentType: ct || null, reason: 'length-unknown' }
  } catch (e) {
    return { bytes: null, contentType: null, reason: 'error:' + ((e && e.message) || 'unknown') }
  }
}

module.exports = {
  RateGate, gate, fetchJson, fetchText, requestStream, requestOnce, probeSize,
  decodeBody, MAX_TEXT_BYTES,
  setSourceProxy, setProxyUrl, sourceProxyMap, proxyOf,
  __resetGate: () => gate
}
