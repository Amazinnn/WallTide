/* electron/plugins/host.cjs — 宿主代发层（插件拿到的 host 对象）
 *
 * 契约（plugins/README.md）：插件 MUST NOT 自己持有 HTTP 客户端，全部请求经 host 发出，
 * 宿主统一过该源的闸门。插件因此绕不过**退避**（429/4xx/超时后该源指数退避），多源并发不会互相踩踏。
 * 注意：`minIntervalMs` 的间隔空等默认**关闭**（ADR-0020）—— 它原实现是「1 发 + N 齐射」，
 * 既没防住同毫秒打满同一站点，又把 N 条详情补抓串成固定空等。开关在 `net.gate.setIntervalEnabled()`。
 *
 * 能力：
 *  · fetchText            普通直连/代理，返回解压后的文本
 *  · fetchJson            同上，解析 JSON
 *  · fetchTextWithCookie  带上该源站点的 cookie（给需要登录态的源用）
 *  · fetchJsonWithCookie  同上，解析 JSON
 *  · hasSession           该域当前是否有登录态（只给布尔，不泄露 cookie 值）
 *  · sessionPage          经 Chromium 网络栈取文本页面（仅清单声明 sessionPage 的源可用）
 *  · sessionBytes         经隐藏浏览器窗口取字节（仅清单声明 sessionAsset 的源可用）
 *  · probeSize            体积探测
 *
 * sessionPage / sessionBytes 未声明时**直接抛错**，不静默降级成直连 —— 降级会让
 * 「明明声明了却拿到 403」变成没法定位的谜题。
 */
const netLib = require('../net.cjs')

const COOKIE_SESSION_PARTITION = 'persist:session-fetch'

/**
 * 从共享 Chromium 会话读取指定域的 cookie，拼成 Cookie 请求头值。
 * 没登录（或没有该域 cookie）返回空串 —— 空 cookie 不是错误，只是没有登录态。
 */
async function sessionCookieHeader(domain) {
  if (!domain) return ''
  try {
    const { session } = require('electron')
    const sess = session.fromPartition(COOKIE_SESSION_PARTITION)
    const list = await sess.cookies.get({ domain })
    if (!list.length) return ''
    return list.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch {
    return ''
  }
}

/**
 * @param {{ net: typeof netLib, sessionFetcher?: object|null }} deps
 * @param {{ id: string, sessionPage?: boolean, sessionAsset?: boolean, sessionHome?: string|null }} meta
 */
function makeHost(deps, meta) {
  const { net, sessionFetcher } = deps
  const source = meta.id

  return {
    /** 取文本（HTML/JSON 原文）。自动解压 gzip/deflate/br。 */
    fetchText(url, opts = {}) {
      return net.fetchText(url, { ...opts, source })
    },

    /** 取 JSON。 */
    fetchJson(url, opts = {}) {
      return net.fetchJson(url, { ...opts, source })
    },

    /** 取文本页面，经 Chromium 网络栈（sessionPage）。未声明则抛错。 */
    async sessionPage(url, opts = {}) {
      if (!meta.sessionPage) {
        throw new Error(`源 ${source} 未声明 sessionPage，不能使用会话取页面`)
      }
      if (!sessionFetcher) {
        throw new Error('会话取页面不可用（SessionFetcher 未初始化）')
      }
      const r = await sessionFetcher.fetchPage(url, {
        referer: opts.referer || null,
        headers: opts.headers || {},
        timeout: opts.timeout || 30000
      })
      if (!r.ok) throw new Error(r.error || `会话取页面失败（HTTP ${r.status}）`)
      return r.text
    },

    /** 取资源字节，经隐藏浏览器窗口（sessionAsset）。未声明则抛错。 */
    async sessionBytes(url, opts = {}) {
      if (!meta.sessionAsset) {
        throw new Error(`源 ${source} 未声明 sessionAsset，不能使用会话取字节`)
      }
      if (!sessionFetcher) {
        throw new Error('会话取字节不可用（SessionFetcher 未初始化）')
      }
      const r = await sessionFetcher.fetch(source, url, {
        maxBytes: opts.maxBytes || 128 * 1024 * 1024,
        home: meta.sessionHome
      })
      if (!r.ok) throw new Error(r.error || '会话取字节失败')
      return { bytes: r.bytes, contentType: r.contentType }
    },

    /**
     * 带该源站点 cookie 的取文本（给需要登录态的源用）。
     *
     * cookie 从**共享 Chromium 会话**取（用户在应用里登录过一次就会带上来），
     * 插件自己不持有凭据、也看不到 cookie 值，只声明域。
     * 没登录时 cookie 为空，请求照发 —— 这不报错，只是拿不到登录专属内容。
     */
    async fetchTextWithCookie(url, opts = {}) {
      const cookie = await sessionCookieHeader(opts.cookieDomain)
      const headers = cookie ? { ...(opts.headers || {}), Cookie: cookie } : opts.headers || {}
      return net.fetchText(url, { ...opts, headers, source })
    },

    /** 同上，返回解析后的 JSON */
    async fetchJsonWithCookie(url, opts = {}) {
      const cookie = await sessionCookieHeader(opts.cookieDomain)
      const headers = cookie ? { ...(opts.headers || {}), Cookie: cookie } : opts.headers || {}
      return net.fetchJson(url, { ...opts, headers, source })
    },

    /** 该源站点当前是否有登录态（仅返回布尔，不泄露 cookie 值） */
    async hasSession(cookieDomain) {
      const cookie = await sessionCookieHeader(cookieDomain)
      return !!cookie
    },

    /** 体积探测（可信探测：2xx + 媒体类型 + 长度可信，见 ADR-0011） */
    probeSize(url, opts = {}) {
      return net.probeSize(url, { ...opts, source })
    },

    /** 源 id（个别插件需要拼 Referer 时用） */
    id: source
  }
}

module.exports = { makeHost }
