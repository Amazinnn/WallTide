/* moewalls.cjs — HTML 刮削：列表页 permalink → 帖子页 og:image */
const BASE = 'https://moewalls.com'

/**
 * 预算纪律（ADR-0020）：本源 `timeoutMs: 12000` 是**整次 search 的软预算**，
 * 超了就会被上层 `withTimeout` 判超时、整源在这次搜索里消失（不是「少几条」，是「一条都不出现」）。
 *
 * 实测（闸门关闭）4 轮：6.9 / 7.3 / 9.7 / 11.6s —— 最差一轮贴死 12s 预算。
 * 所以详情补抓收到 3 条，留出 ≈2.4s 安全边际。清单已改为 `defaultProxy: false`：
 * 同一台机器上走代理实测 13.6 / 29.5 / 44.9 / 85.4s，预算内根本完不成。
 *
 * 两条 timeout 都必须显式传下去 —— 不传的话 net 层默认 20000，单条慢请求就能把整源打死。
 * 另：net 的 timeout 是**空闲超时**（socket 上无活动才触发），不是总时限；
 * 该站列表页 124KB / 详情页 153KB，持续吐字节时不会被掐断，真实耗时可远超这个值，
 * 所以真正的兜底是上层 timeoutMs —— 这也是条数必须收敛的原因。
 */
const LIST_TIMEOUT = 5000
const DETAIL_TIMEOUT = 6000
/** 详情补抓条数：每条一次真实 HTTP 请求，抓得越多整源越慢 */
const DETAIL_LIMIT = 3

function metaContent(html, prop) {
  const m = new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]+)"`, 'i').exec(html)
  return m ? m[1].replace(/&/g, '&') : null
}

/** 从 og:image:width / og:image:height 取原图真实尺寸（该站有输出） */
function ogDigits(html, prop) {
  const m = new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="(\\d+)"`, 'i').exec(html)
  return m ? Number(m[1]) : null
}

/**
 * 从列表页取出 limit 条**不重复**的 permalink。
 *
 * 踩过的坑：旧实现是「先按命中次数凑够 limit 再 `new Set()` 去重」——
 * 而该列表页每张壁纸会出现 2 次（32 次命中 / 16 条唯一），
 * 于是 `limit: 3` 实际只得到 2 条，配额被重复项吃掉，且**没有任何报错**：
 * 表现为「这个源总比别人少一条」，看代码看不出问题。
 * 现在边收边去重，凑够 limit 条唯一地址就停。
 */
function permalinks(html, limit) {
  const out = new Set()
  const re = /href="(https:\/\/moewalls\.com\/(?:[a-z-]+\/)?[a-z0-9-]+-live-wallpaper\/)"/g
  let m
  while ((m = re.exec(html)) && out.size < limit) out.add(m[1])
  return [...out]
}

module.exports = {
  id: 'moewalls',
  name: 'MoeWalls',
  needsReferer: false,
  // 间隔闸门已默认关闭（ADR-0020）。这个值现在只是「站方建议的最小间隔」的事实记录，
  // 不再造成空等；真正的降速由 429/超时触发的退避承担。若日后要回滚成限速，
  // 打开 net.gate.setIntervalEnabled(true) 即按此值空等。
  minIntervalMs: 2500,
  baseUrl: BASE,
  // 该源只给站方裁切/转码后的公开图（-364x205 之类）与视频封面帧，
  // 真正的 4K 视频文件需去原站 → 不标「原图」
  assetKind: 'preview_only',
  // 只认得几个固定分类词（anime/games/...），不是真正的 tag 搜索：
  // 多关键词必须走逐词搜索 + 交集，不能整组下发。
  supportsTagSearch: false,

  async search(q, net) {
    // MoeWalls 只有固定分类页：/anime/ /games/ /nature/ 等，没有真正的 tag 检索。
    // 不认识的词直接返回空（否则逐词交集会退化成「两边都是 anime 全量」，交集无意义）。
    const tag = (q.tags[0] || '').toLowerCase()
    const known = ['anime', 'games', 'superhero', 'nature', 'abstract', 'fantasy', 'scifi', 'people']
    if (tag && !known.includes(tag)) return { posts: [], unsupportedTag: true }
    const cat = known.includes(tag) ? tag : 'anime'
    const url = `${BASE}/${cat}/`
    const html = await net.fetchText(url, { source: this.id, timeout: LIST_TIMEOUT })
    // 详情页逐帖抓取成本高：限量 + 并发，保证整批落进本源的 12000 预算内。
    // 并发是安全的（ADR-0020）：宿主闸门的间隔空等已默认关闭，防踩踏靠站点
    // 反馈触发退避（429/超时 → penalize），不是靠预先猜一个固定间隔。
    const links = permalinks(html, DETAIL_LIMIT)
    const settled = await Promise.allSettled(links.map((link) => this.detailFromPage(link, net)))
    let posts = settled.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value)
    if (q.atleast) {
      const [w] = q.atleast.split('x').map(Number)
      posts = posts.filter((p) => !p.width || p.width >= w)
    }
    return { posts }
  },

  async detailFromPage(link, net) {
    const html = await net.fetchText(link, { source: this.id, timeout: DETAIL_TIMEOUT })
    const og = metaContent(html, 'og:image')
    const title = metaContent(html, 'og:title') || link
    if (!og) return null
    const id = link.replace(/\/$/, '').split('/').pop()
    // 站点公开资产：base thumb（最大）与 364x205 裁切（最小）。
    // preview 用最小裁切，full 用站方最大公开图；视频原文件需去原站（详情页有入口）。
    const isSized = /-\d+x\d+\.[a-z]+$/.test(og)
    const full = isSized ? og.replace(/-\d+x\d+(?=\.[a-z]+$)/, '') : og
    const small = full.replace(/\.jpg$/, '-364x205.jpg')
    const preview = isSized ? og : small
    // 真实原图尺寸：优先 og 元数据，其次从裁切后缀推算
    const ogW = ogDigits(html, 'og:image:width')
    const ogH = ogDigits(html, 'og:image:height')
    const suffixed = /-(\d+)x(\d+)\.[a-z]+$/.exec(full)
    return {
      source: 'moewalls',
      source_id: id,
      preview_url: preview,
      full_url: full,
      width: ogW || (suffixed ? Number(suffixed[1]) : null),
      height: ogH || (suffixed ? Number(suffixed[2]) : null),
      page_url: link,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 1, // MoeWalls 以动态壁纸为主，预览为静帧
      preview_frame: preview,
      created_at: null,
      tags: ['live', ...String(title).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2).slice(0, 5)]
    }
  },

  async detail(postId, net) {
    return this.detailFromPage(`${BASE}/anime/${postId}/`, net)
  },

  async authorWorks() {
    return { posts: [] }
  }
}