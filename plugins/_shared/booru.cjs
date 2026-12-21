/* booru.cjs — moebooru 系（Konachan）post.json 协议 */
function factory(cfg) {
  function normalize(p) {
    return {
      source: cfg.id,
      source_id: String(p.id),
      preview_url: p.preview_url || p.sample_url,
      full_url: p.file_url,
      width: p.width || null,
      height: p.height || null,
      page_url: `${cfg.baseUrl}/post/show/${p.id}`,
      uploader: p.author || null,
      uploader_name: p.author || null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: p.created_at ? Number(p.created_at) : null,
      tags: []
    }
  }
  return {
    id: cfg.id,
    name: cfg.name,
    needsReferer: false,
    minIntervalMs: 2000,
    baseUrl: cfg.baseUrl,
    // moebooru 的 file_url 是原图地址，可标「原图」
    assetKind: 'original',

    buildQuery(q) {
      const tags = [...q.tags]
      if (q.rating && q.rating !== 'all') tags.push(`rating:${q.rating[0]}`)
      const search = [...tags, ...q.exclude.map((t) => '-' + t)]
      if (q.atleast) search.push(`order:custom`) // 占位：尺寸过滤在结果侧标注
      const params = new URLSearchParams()
      params.set('tags', search.join(' '))
      params.set('page', String(q.page || 1))
      params.set('limit', '20')
      return `${cfg.baseUrl}/post.json?${params.toString()}`
    },

    async search(q, net) {
      const data = await net.fetchJson(this.buildQuery(q), { source: this.id })
      const posts = (Array.isArray(data) ? data : []).map(normalize)
      if (q.atleast) {
        const [w, h] = q.atleast.split('x').map(Number)
        // 本地过滤以保证 atleast 语义（booru 无原生尺寸过滤参数）
        const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
        return { posts: markUnsupported(q, filtered, posts) }
      }
      return { posts }
    },

    async detail(postId, net) {
      const data = await net.fetchJson(`${cfg.baseUrl}/post.json?tags=id:${postId}&limit=1`, { source: this.id })
      const p = Array.isArray(data) ? data[0] : null
      if (!p) throw new Error('post not found')
      return { ...normalize(p), tags: String(p.tags || '').split(/\s+/).filter(Boolean) }
    },

    async authorWorks(author, page, net) {
      const data = await net.fetchJson(
        `${cfg.baseUrl}/post.json?tags=${encodeURIComponent(author)}&page=${page || 1}&limit=20`,
        { source: this.id }
      )
      return { posts: (Array.isArray(data) ? data : []).map(normalize) }
    }
  }
}

function markUnsupported(q, filtered, original) {
  if (q.atleast && original.length && filtered.length === 0) {
    // 全部被本地尺寸过滤掉，保留原结果并打标由上层提示
    return original.map((p) => ({ ...p, _filtered_out: true }))
  }
  return filtered
}

module.exports = {
  konachan: () => factory({ id: 'konachan', name: 'Konachan', baseUrl: 'https://konachan.net' })
}