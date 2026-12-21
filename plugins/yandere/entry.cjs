/* yandere.cjs — yande.re（moebooru 系，但字段比 konachan 丰富）
 *
 * 为什么不用 booru.cjs 的工厂：yande.re 额外提供 sample_url / jpeg_url，
 * 四档资源（preview/sample/jpeg/original）齐全，用工厂会丢掉这些档位，
 * 让 1.7MB 的原图直接顶进列表（违反「列表只消耗站方压缩图」）。
 *
 * 实测（2026-11-29）：
 *  · `post.json?tags=<tag>` 真的按 tag 过滤（hatsune_miku 与 blue_archive 的 id 完全不同）
 *  · 多 tag 用 `+` 连接，站点原生 AND（hatsune_miku+vocaloid 的结果是两者交集）
 *  · 空 tags 返回最新榜，可用于热门流
 */
const BASE = 'https://yande.re'

/** yande.re 的 rating 用单字母：s=safe, q=questionable, e=explicit */
const RATING_MAP = { safe: 's', sketchy: 'q', nsfw: 'e', all: null }

function normalize(p) {
  return {
    source: 'yandere',
    source_id: String(p.id),
    // 列表用 sample 档（1200 宽，清晰度足够且体积远小于原图）；
    // 不用 preview（120×150，放 326px 卡片上会被放大 2 倍变糊）。
    preview_url: p.sample_url || p.preview_url || null,
    full_url: p.file_url || p.jpeg_url || null,
    /**
     * 壁纸尺寸用 width/height（原图尺寸，实测 2000×2500），**不是** sample_*。
     * 二者的职责分离见 ADR-0009：标签读壁纸尺寸，比例由实际加载到的图片校正。
     * 若这里错填 sample_*，标签就会把 1200×1500 当成壁纸分辨率。
     */
    width: p.width || p.jpeg_width || p.sample_width || null,
    height: p.height || p.jpeg_height || p.sample_height || null,
    page_url: `${BASE}/post/show/${p.id}`,
    uploader: p.author || null,
    uploader_name: p.author || null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: p.created_at ? Number(p.created_at) : null,
    tags: String(p.tags || '')
      .split(/\s+/)
      .filter(Boolean),
    // file_url 是原图（实测 10.9MB 级别），file_size 可佐证
    asset_kind: 'original',
    asset_ext: p.file_ext ? '.' + String(p.file_ext).toLowerCase() : null,
    /** 原图体积：站点直接给了，不必再 HEAD 探测（省一次请求） */
    asset_bytes: typeof p.file_size === 'number' ? p.file_size : null
  }
}

module.exports = {
  id: 'yandere',
  name: 'yande.re',
  needsReferer: false,
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,

  buildQuery(q) {
    const params = new URLSearchParams()
    const tags = [...(q.tags || [])]
    for (const t of q.exclude || []) tags.push('-' + t)
    const rating = RATING_MAP[q.rating]
    if (rating) tags.push(`rating:${rating}`)
    if (tags.length) params.set('tags', tags.join(' '))
    params.set('limit', '20')
    params.set('page', String(q.page || 1))
    return `${BASE}/post.json?${params.toString()}`
  },

  async search(q, net) {
    const data = await net.fetchJson(this.buildQuery(q), { source: this.id })
    let posts = (Array.isArray(data) ? data : []).map(normalize)
    // atleast 无原生参数，本地过滤（与 booru.cjs 同策略）
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts }
  },

  async detail(postId, net) {
    const data = await net.fetchJson(`${BASE}/post.json?tags=id:${encodeURIComponent(postId)}&limit=1`, { source: this.id })
    const p = Array.isArray(data) ? data[0] : null
    if (!p) throw new Error('post not found')
    return normalize(p)
  },

  async authorWorks(author, page, net) {
    const data = await net.fetchJson(
      `${BASE}/post.json?tags=${encodeURIComponent(author)}&limit=20&page=${page || 1}`,
      { source: this.id }
    )
    return { posts: (Array.isArray(data) ? data : []).map(normalize) }
  }
}
