/* wallhaven.cjs — Wallhaven REST API v1 (官方公开 API) */
const BASE = 'https://wallhaven.cc/api/v1'

function normalize(w) {
  return {
    source: 'wallhaven',
    source_id: String(w.id),
    preview_url: w.thumbs?.large || w.thumbs?.original || w.path,
    full_url: w.path,
    width: w.resolution ? Number(w.resolution.split('x')[0]) : null,
    height: w.resolution ? Number(w.resolution.split('x')[1]) : null,
    page_url: w.url,
    uploader: w.uploader?.username || null,
    uploader_name: w.uploader?.username || null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: w.created_at ? Math.floor(new Date(w.created_at).getTime() / 1000) : null,
    tags: []
  }
}

// rating:all → 1111（四档全开）；缺档时回落 sfw，绝不静默放大到更宽松的档位
const PURITY_MAP = { safe: 'sfw', sketchy: 'sketchy', nsfw: 'nsfw', all: '1111' }

module.exports = {
  id: 'wallhaven',
  name: 'Wallhaven',
  needsReferer: true,
  refererOrigin: 'https://wallhaven.cc/',
  minIntervalMs: 1100,
  baseUrl: BASE,
  // 该源 full_url (w.path) 就是原图（实测 1.7MB 级别），可标「原图」
  assetKind: 'original',

  buildQuery(q) {
    const params = new URLSearchParams()
    // Wallhaven API 的 q 为全文本搜索：tag 下划线须转空格，多 tag 用空格连接为 AND
    const terms = []
    for (const t of q.tags) terms.push(String(t).replace(/_/g, ' '))
    for (const t of q.exclude) terms.push('-' + String(t).replace(/_/g, ' '))
    if (terms.length) params.set('q', terms.join(' '))
    params.set('categories', '111') // general/anime/people
    const purity = PURITY_MAP[q.rating] || 'sfw'
    params.set('purity', purity)
    if (q.atleast) params.set('atleast', q.atleast)
    if (q.page) params.set('page', String(q.page))
    // 空查询（trending）走热门榜；不设空 q 参数（空值会让 API 返回 0）
    params.set('sorting', terms.length ? q.sorting || 'relevance' : 'favorites')
    return `${this.baseUrl}/search?${params.toString()}`
  },

  async search(q, net) {
    const data = await net.fetchJson(this.buildQuery(q), {
      source: this.id,
      referer: this.refererOrigin
    })
    return { posts: (data.data || []).map(normalize), total: data.meta?.total_count ?? null }
  },

  async detail(postId, net) {
    const data = await net.fetchJson(`${BASE}/w/${postId}`, { source: this.id, referer: this.refererOrigin })
    const w = data.data
    return { ...normalize(w), tags: (w.tags || []).map((t) => t.name) }
  },

  async authorWorks(author, page, net) {
    const data = await net.fetchJson(
      `${BASE}/search?q=@${encodeURIComponent(author)}&categories=111&purity=100&sorting=date_added&page=${page || 1}&order=desc`,
      { source: this.id, referer: this.refererOrigin }
    )
    return { posts: (data.data || []).map(normalize) }
  }
}