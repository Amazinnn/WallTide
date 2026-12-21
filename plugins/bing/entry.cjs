/* bing.cjs — 必应壁纸归档 bing.ee123.net */
const BASE = 'https://bing.ee123.net'

function ymdList(html) {
  // 首页/归档页含 /detail/20261129 形式链接
  const out = []
  const re = /href="(\/detail\/(\d{8}))"/g
  let m
  while ((m = re.exec(html)) && out.length < 40) out.push(m[2])
  return [...new Set(out)]
}

function postFromYmd(ymd) {
  const y = ymd.slice(0, 4)
  const mo = String(Number(ymd.slice(4, 6)))
  const d = String(Number(ymd.slice(6, 8)))
  return {
    source: 'bing',
    source_id: ymd,
    preview_url: `${BASE}/img/cn/th/${y}/${mo}/${d}.jpg`,
    full_url: `${BASE}/img/?date=${ymd}&size=1920x1080&imgtype=jpg`,
    width: 1920,
    height: 1080,
    page_url: `${BASE}/detail/${ymd}`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: Math.floor(new Date(`${y}-${mo}-${d}T00:00:00Z`).getTime() / 1000),
    tags: ['bing', 'landscape', 'daily']
  }
}

module.exports = {
  id: 'bing',
  name: '必应壁纸',
  needsReferer: true,
  refererOrigin: `${BASE}/`,
  minIntervalMs: 1500,
  baseUrl: BASE,
  // 该源只提供 1920×1080 的重编码归档图，不是微软原始分辨率 → 不标「原图」
  assetKind: 'preview_only',
  // 此源不支持 tag 搜索（按规范由上层标注）
  supportsTagSearch: false,

  async search(q, net) {
    // 每日一图归档，无任何 tag/文本检索能力：
    // 有查询词时返回空（而非「最新归档」），否则逐词交集会退化成假命中。
    if (q.tags.length) return { posts: [], unsupportedTag: true }
    let html = ''
    try {
      html = await net.fetchText(`${BASE}/`, { source: this.id, referer: this.refererOrigin })
    } catch (e) {
      return { posts: [], error: e.message }
    }
    const posts = ymdList(html).map(postFromYmd)
    if (q.atleast) {
      const [w] = q.atleast.split('x').map(Number)
      if (w > 1920) return { posts: [], unsupportedAtleast: true }
    }
    return { posts }
  },

  async detail(postId, net) {
    const html = await net.fetchText(`${BASE}/detail/${postId}`, { source: this.id, referer: this.refererOrigin })
    const titleMatch = /<title>([^<]+)<\/title>/.exec(html)
    const post = postFromYmd(postId)
    if (titleMatch) post.tags = ['bing', 'daily', ...titleMatch[1].split(/[\s|,，]+/).filter(Boolean).slice(0, 6)]
    return post
  },

  async authorWorks() {
    return { posts: [] }
  }
}