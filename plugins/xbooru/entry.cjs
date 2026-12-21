/* xbooru.cjs — xbooru.com（Gelbooru 系 API，可返回 JSON）
 *
 * 实测（2026-11-30）：
 *  · `page=dapi&s=post&q=index&json=1&tags=<tag>` 真的按 tag 过滤
 *    （hatsune_miku 与 blue_archive 的 id 完全不同）。
 *  · 三档资源齐全且都可达：thumbnails 7.8KB / samples 435KB / img 主机原图 3.6MB。
 *  · **原图在 `img.xbooru.com` 子域**，不是主域——照抄 file_url 才对，别自己拼。
 *  · rating 是完整单词（explicit/questionable/safe），与 safebooru 同类。
 */
const BASE = 'https://xbooru.com'

const RATING_MAP = { safe: 'safe', sketchy: 'questionable', nsfw: 'explicit', all: null }

function normalize(a) {
  const ext = (() => {
    const m = /\.([a-z0-9]+)(?:\?|$)/i.exec(String(a.image || a.file_url || '').split('?')[0])
    return m ? '.' + m[1].toLowerCase() : null
  })()
  const rating = a.rating === 'safe' ? 'safe' : a.rating === 'questionable' ? 'sketchy' : a.rating === 'explicit' ? 'nsfw' : null
  return {
    source: 'xbooru',
    source_id: String(a.id),
    /**
     * 列表用 sample（435KB / 通常 1000+ 宽）；thumbnails 只有 7.8KB、约 150px，
     * 放到 326px 卡片上会糊（与 e-shuushuu 那次同类问题）。
     * 若该条没有 sample（`sample === false`），退回 thumbnails。
     */
    preview_url: a.sample ? a.sample_url : a.preview_url || a.sample_url || null,
    full_url: a.file_url || null,
    /** 壁纸尺寸：用 width/height（原图尺寸），不是 sample_* */
    width: Number(a.width) || null,
    height: Number(a.height) || null,
    page_url: `${BASE}/index.php?page=post&s=view&id=${a.id}`,
    uploader: a.owner || null,
    uploader_name: a.owner || null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: Number(a.change) || null,
    tags: String(a.tags || '')
      .split(/\s+/)
      .filter(Boolean),
    rating,
    asset_kind: 'original',
    asset_ext: ext
  }
}

module.exports = {
  id: 'xbooru',
  name: 'xbooru',
  needsReferer: false,
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,

  buildQuery(q) {
    // 该站分级写进 tags 串（完整单词），tags 之间用空格
    const parts = []
    for (const t of q.tags || []) if (t) parts.push(t)
    for (const t of q.exclude || []) parts.push('-' + t)
    const rating = RATING_MAP[q.rating]
    if (rating) parts.push(`rating:${rating}`)
    const params = new URLSearchParams()
    params.set('page', 'dapi')
    params.set('s', 'post')
    params.set('q', 'index')
    params.set('json', '1')
    if (parts.length) params.set('tags', parts.join(' '))
    params.set('limit', '20')
    params.set('pid', String(Math.max(0, (q.page || 1) - 1)))
    return `${BASE}/index.php?${params.toString()}`
  },

  async search(q, net) {
    const data = await net.fetchJson(this.buildQuery(q), { source: this.id })
    // 该站在无结果时可能返回字符串提示而非数组
    const list = Array.isArray(data) ? data : []
    let posts = list
      .map(normalize)
      .filter((p) => !!p.preview_url && p.preview_url !== p.full_url)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts }
  },

  async detail(postId, net) {
    const data = await net.fetchJson(
      `${BASE}/index.php?page=dapi&s=post&q=index&json=1&id=${encodeURIComponent(postId)}`,
      { source: this.id }
    )
    const [a] = Array.isArray(data) ? data : []
    if (!a) throw new Error('post not found')
    return normalize(a)
  },

  async authorWorks(author, page, net) {
    const params = new URLSearchParams({
      page: 'dapi',
      s: 'post',
      q: 'index',
      json: '1',
      tags: `user:${author}`,
      limit: '20',
      pid: String(Math.max(0, (page || 1) - 1))
    })
    const data = await net.fetchJson(`${BASE}/index.php?${params.toString()}`, { source: this.id })
    return { posts: (Array.isArray(data) ? data : []).map(normalize) }
  }
}
