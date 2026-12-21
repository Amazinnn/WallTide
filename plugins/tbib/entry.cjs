/* tbib.cjs — tbib.org（Gelbooru 系，JSON 里**不给 URL 字段**）
 *
 * 实测（2026-11-30 首版；2026-12-02 订正 sample 档，见文末）
 *  · `page=dapi&s=post&q=index&json=1&tags=<tag>` 真过滤（两个关键词 id 不同）。
 *  · 返回的字段只有 `directory` / `image` / `hash` / `sample`(bool) /
 *    `sample_width` / `sample_height` / `width` / `height`，
 *    **没有 preview_url / sample_url / file_url** —— 必须按站点命名规则自己拼。
 *  · 拼接规则（逐条实测）：
 *      原图     https://tbib.org/images/<directory>/<image>                     → 200
 *      缩略图   https://tbib.org/thumbnails/<directory>/thumbnail_<base>.jpg    → 200（2.2–8.5KB，约 150px）
 *      sample   https://tbib.org/samples/<directory>/sample_<base>.jpg          → 200（80–291KB，850px）
 *    注意：三档都用**完整 image 名去掉扩展名**后的 base，不是 hash —— 用 hash 会 404。
 *
 * ## sample 档的两条订正（2026-12-02，覆盖首版的错误结论）
 *
 * 首版注释写的是「sample → 404（该站不提供 sample 档）」，**这是错的**，
 * 而且错因很典型：当时只试了 `sample_<image>`（即带原扩展名），对 .png 原图必然 404，
 * 于是把「扩展名猜错」误判成「该站没有这一档」。
 *
 * 订正一：**sample 的扩展名恒为 `.jpg`，与原图扩展名无关**。
 *   实测 `.png` 原图 × 5 条：`sample_<base>.png` 全 404、`sample_<base>.jpg` 全 200。
 *   与缩略图恒 `.jpg` 是同一条规律（站方把两档预览都重编码成 jpg）。
 *
 * 订正二：**是否取 sample 由 API 的 `sample` 布尔 + `sample_width` 决定**。
 *   实测 20 条（`1girl` 10 条 + `transparent_background` 10 条）：
 *     · thumb 20/20 可达
 *     · sample.jpg 15/20 可达
 *     · 按「sample === true && sample_width > 0」预测可达性：**20/20，零失配**
 *   不可达的那 5 条全部是 `sample: false` 的小图（如 848×1200、1143×1143），
 *   站方本来就不给小图做 sample —— 所以这个布尔是站方自己算好的权威判据，
 *   比逐条 HEAD 探测便宜且更准。
 *
 * 结论：列表用 sample（850px / 百 KB 级）作预览，`sample: false` 的条目回落缩略图。
 * 首版固定用缩略图（约 150px）塞进 264px 宽的网格列里，正是「预览糊」的根因。
 */
const BASE = 'https://tbib.org'

const RATING_MAP = { safe: 'safe', sketchy: 'questionable', nsfw: 'explicit', all: null }

function extOfImage(image) {
  const m = /\.([a-z0-9]+)$/i.exec(String(image || ''))
  return m ? '.' + m[1].toLowerCase() : null
}

/**
 * 拼三档地址（实测规则，2026-12-02 订正）：
 *   原图    /images/<dir>/<image>                  → 200
 *   缩略图  /thumbnails/<dir>/thumbnail_<base>.jpg → 200（2.2–8.5KB，约 150px）
 *   sample  /samples/<dir>/sample_<base>.jpg       → 200（80–291KB，850px）
 *
 * 三个坑：
 *  1. 三档都用**完整 image 名去掉扩展名**后的 base，不是 hash（用 hash 会 404）；
 *  2. 缩略图与 sample **扩展名恒为 `.jpg`**，与原图是否为 `.png` 无关。
 *     实测：原图 `.png` 时 `sample_<base>.png` 与 `thumbnail_<base>.png` 都 404，
 *     换成 `.jpg` 都 200（5/5 吻合）。
 *  3. `sample: false` 的条目站方不生成 sample，此时 sample 地址 404 —— 由调用方
 *     `previewOf()` 按 `sample` 布尔回落，不要在这里猜。
 */
function urlsOf(a) {
  const dir = a.directory
  const image = a.image
  if (!dir || !image) return { thumb: null, sample: null, full: null }
  const base = String(image).replace(/\.[a-z0-9]+$/i, '')
  return {
    thumb: `${BASE}/thumbnails/${dir}/thumbnail_${base}.jpg`,
    // sample 恒 .jpg：`.png` 原图的 sample_<base>.png 实测 404（见文件头「订正一」）
    sample: `${BASE}/samples/${dir}/sample_${base}.jpg`,
    full: `${BASE}/images/${dir}/${image}`
  }
}

/**
 * 预览取哪一档（ADR-0012 订正 / CONTEXT「预览图」）：
 * 「该源当下能取到的最大可用压缩档」，不是站方最小的那张缩略图。
 *
 * 判据用 API 自带的 `sample` 布尔 + `sample_width`，不逐条 HEAD 探测：
 * 实测 20 条零失配（见文件头「订正二」），而 20 条 × 一次 HEAD 在
 * `minIntervalMs: 2000` 下会把预算吃穿（ADR-0013 教训 3）。
 *
 * 回落链：sample 可用 → sample；否则 → 缩略图。
 * 缩略图实测 20/20 可达，所以任何条目至少有一档可用，不会丢条。
 */
function previewOf(a, u) {
  const useSample = a.sample === true && Number(a.sample_width) > 0
  return (useSample && u.sample) || u.thumb
}

function normalize(a) {
  const u = urlsOf(a)
  const rating = a.rating === 'safe' ? 'safe' : a.rating === 'questionable' ? 'sketchy' : a.rating === 'explicit' ? 'nsfw' : null
  return {
    source: 'tbib',
    source_id: String(a.id),
    /** 预览取该条目能取到的最大压缩档（850px sample；小图回落缩略图），见 previewOf() */
    preview_url: previewOf(a, u),
    full_url: u.full,
    /** 壁纸尺寸：width/height 是原图尺寸（实测 1200×1200） */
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
    asset_ext: extOfImage(a.image)
  }
}

module.exports = {
  id: 'tbib',
  name: 'TBIB',
  needsReferer: true,
  refererOrigin: `${BASE}/`,
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,

  urlsOf,
  previewOf,

  buildQuery(q) {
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
    const list = Array.isArray(data) ? data : []
    let posts = list.map(normalize).filter((p) => !!p.preview_url && !!p.full_url)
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
      { source: this.id, referer: this.refererOrigin }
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
