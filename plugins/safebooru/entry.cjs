/* safebooru.cjs — safebooru.org（Gelbooru 系 API，返回 XML）
 *
 * 实测（2026-11-29）：
 *  · `page=dapi&s=post&q=index&tags=<tag>` 真的按 tag 过滤（hatsune_miku 与
 *    blue_archive 的 id 完全不同），不会静默返回默认榜单。
 *  · 多 tag 用空格连接即为 AND（Gelbooru 协议）。
 *  · 返回的是 **XML**，不是 JSON —— 要用 fetchText 自己解析。
 *  · 站名虽叫 "safe"，但**不能据此假设内容安全**：仍需把 rating 透传给上层。
 *  · 三档资源齐全：preview_url（缩略）/ sample_url（大图）/ file_url（原图）。
 */
const BASE = 'https://safebooru.org'

/**
 * 本站的分级语法是**完整单词**，不是 Gelbooru 常见的单字母。
 * 实测（2026-11-29，tags=hatsune_miku 基准）：
 *   rating:safe        → 67805 条（全 s）
 *   rating:questionable→ 253 条（全 q）
 *   rating:q / rating:g / rating:all → **0 条**（不是有效语法）
 *   不传               → 114371 条（s+q 混合）
 * 另外 `?rating=s` 这样的**独立参数会被静默忽略**（三种取值都返回 114371），
 * 必须写进 tags 串里。
 */
const RATING_MAP = { safe: 'safe', sketchy: 'questionable', nsfw: 'explicit', all: null }

/** 极简 XML 属性解析：只取 `<post ...attrs... />`，不做通用 XML 解析 */
function parsePosts(xml) {
  const out = []
  const re = /<post\s+([^>]*?)\/?>/g
  let m
  while ((m = re.exec(xml))) {
    const attrs = {}
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2]
    if (attrs.id) out.push(attrs)
  }
  return out
}

/**
 * 预览地址。硬约束：**preview_url 绝不能等于 full_url**（specs/source-adapter）。
 *
 * 实测（2026-11-29）该站有三种情形：
 *  1. 正常：`sample_url`（/samples/…）与 `file_url` 不同 → 用 sample；
 *  2. 小图：`sample_url` 为空 → 用 `preview_url`（/thumbnails/…）；
 *  3. **小图但 `sample_url` 就是 `file_url`（实测 8 条里有 3 条这样）** → 两者相同，
 *     绝不能拿它当预览（等于把原图顶进列表）。此时按站点既有的缩略图命名规则
 *     从 file_url 推导，推不出来就放弃这一条（不给图好过给原图）。
 *
 * 缩略图规则（实测可用）：
 *   images/<dir>/<md5>.<ext>  →  thumbnails/<dir>/thumbnail_<md5>.<ext>
 */
function deriveThumbnail(fileUrl) {
  const m = /^(https?:\/\/[^/]+\/)images\/(\d+)\/([^/]+?)(\.[a-z0-9]+)$/i.exec(fileUrl || '')
  if (!m) return null
  const [, origin, dir, base] = m
  return `${origin}thumbnails/${dir}/thumbnail_${base}.jpg`
}

function previewOf(a) {
  const file = a.file_url || null
  // 1) sample 有效且不同于原图
  if (a.sample_url && a.sample_url !== file) return a.sample_url
  // 2) 站点给的缩略图有效且不同于原图
  if (a.preview_url && a.preview_url !== file) return a.preview_url
  // 3) 都相同/缺失 → 按站点命名规则推导缩略图
  return deriveThumbnail(file)
}

function normalize(a) {
  const fileExt = (() => {
    const m = /\.([a-z0-9]+)(?:\?|$)/i.exec(String(a.file_url || '').split('?')[0])
    return m ? '.' + m[1].toLowerCase() : null
  })()
  const rating = a.rating === 's' ? 'safe' : a.rating === 'q' ? 'sketchy' : a.rating === 'e' ? 'nsfw' : null
  return {
    source: 'safebooru',
    source_id: String(a.id),
    preview_url: previewOf(a),
    full_url: a.file_url || null,
    /** 壁纸尺寸用 width/height（原图尺寸），不是 sample_* / preview_* */
    width: Number(a.width) || null,
    height: Number(a.height) || null,
    page_url: `${BASE}/index.php?page=post&s=view&id=${a.id}`,
    // Gelbooru 系把作者放在 creator_id（数字），没有可读名字，留空比编造好
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: Number(a.change) || null,
    tags: String(a.tags || '')
      .split(/\s+/)
      .filter(Boolean),
    /** 分级随条目一起传，避免上层把 questionable 当 safe */
    rating,
    asset_kind: 'original',
    asset_ext: fileExt
  }
}

module.exports = {
  id: 'safebooru',
  name: 'Safebooru',
  needsReferer: false,
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,

  buildQuery(q) {
    // 注意：该站的分级词必须写进 tags 串（`?rating=` 独立参数会被静默忽略），
    // 且 tags 之间用**空格**分隔（编码成 + 或 %20 都可以，实测两者等价）。
    const parts = []
    for (const t of q.tags || []) if (t) parts.push(t)
    for (const t of q.exclude || []) parts.push('-' + t)
    const rating = RATING_MAP[q.rating]
    if (rating) parts.push(`rating:${rating}`)
    const params = new URLSearchParams()
    params.set('page', 'dapi')
    params.set('s', 'post')
    params.set('q', 'index')
    if (parts.length) params.set('tags', parts.join(' '))
    params.set('limit', '20')
    params.set('pid', String(Math.max(0, (q.page || 1) - 1))) // Gelbooru 的 pid 从 0 开始
    return `${BASE}/index.php?${params.toString()}`
  },

  async search(q, net) {
    const xml = await net.fetchText(this.buildQuery(q), { source: this.id })
    // 没有可用预览图的条目直接丢弃：网格里放一张空白卡片比少一条更糟
    let posts = parsePosts(xml)
      .map(normalize)
      .filter((p) => !!p.preview_url)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts }
  },

  async detail(postId, net) {
    const xml = await net.fetchText(
      `${BASE}/index.php?page=dapi&s=post&q=index&id=${encodeURIComponent(postId)}`,
      { source: this.id }
    )
    const [a] = parsePosts(xml)
    if (!a) throw new Error('post not found')
    return normalize(a)
  },

  async authorWorks(author, page, net) {
    const xml = await net.fetchText(
      `${BASE}/index.php?page=dapi&s=post&q=index&tags=${encodeURIComponent('user:' + author)}&limit=20&pid=${Math.max(0, (page || 1) - 1)}`,
      { source: this.id }
    )
    return { posts: parsePosts(xml).map(normalize) }
  }
}
