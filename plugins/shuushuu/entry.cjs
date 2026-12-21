/* shuushuu.cjs — e-shuushuu.net（JSON API v1）
 *
 * 实测（2026-11-29）：
 *  · `GET /api/v1/images?tags=<tag_id>&limit=N` 返回 JSON，`total` 随 tag 变化
 *    （tag=1 → 23025；tag=2 → 320117），说明过滤真的生效。
 *  · **tag 参数吃的是 tag_id（数字），不是 tag 名** —— 传名字会被忽略而返回全站榜，
 *    这正是 ADR-0003 记的「静默忽略」陷阱。因此这里先用 `/tags` 把名字解析成 id，
 *    解析不到就返回空（绝不整组下发一个被忽略的参数）。
 *  · 图片分三档（实测同一张图）：
 *      缩略  https://cdn.e-shuushuu.net/medium/<filename>.<ext>   （336KB，实为中等图）
 *      大图  https://cdn.e-shuushuu.net/large/<filename>.<ext>    （732KB）
 *      原图  https://cdn.e-shuushuu.net/fullsize/<filename>.<ext> （1,893,799B = API 的 filesize）
 *    列表用 large（清晰且只有几百 KB），原图用 fullsize。
 */
const BASE = 'https://e-shuushuu.net'
const CDN = 'https://cdn.e-shuushuu.net'

/** 名字 → tag_id 的进程内缓存（一次会话内 tag 集合不大） */
const tagIdCache = new Map()

/**
 * 预览档选择。**不能只按固定档位拼 URL**——站点用 `medium`/`large` 两个标志位
 * 表示这张图有没有对应档位；小图可能两者都是 0（实测 image_id=1124033：
 * medium=0 large=0，/large/ 与 /medium/ 均 404，只有 /fullsize/ 返回 200）。
 * 过去照抄 /large/ 就出现「卡片空白 + 详情破图」。
 *
 * 实测三档规律：
 *  · 两个标志都 1 → 用 large（几百 KB，清晰）
 *  · 只有 medium  → 用 medium
 *  · 两者都 0     → 只有 fullsize 可用 → 用 fullsize（此时 preview 与原图同址，
 *                    但这张图本身就不大，符合「列表只加载压缩图」的精神；由
 *                    chooseTiers 保证不把几百 MB 的原图塞进列表）
 */
function chooseTiers(im) {
  const ext = /^[a-z0-9]+$/i.test(im.ext || '') ? im.ext.toLowerCase() : 'jpg'
  const full = im.filename ? `${CDN}/fullsize/${im.filename}.${ext}` : null
  const large = im.filename && Number(im.large) ? `${CDN}/large/${im.filename}.${ext}` : null
  const medium = im.filename && Number(im.medium) ? `${CDN}/medium/${im.filename}.${ext}` : null

  if (large) return { preview: large, full }
  if (medium) return { preview: medium, full }
  // 没有压缩档：只能退回原图（这些图体积不大，实测 271KB 量级）
  return { preview: full, full }
}

function normalize(im) {
  const tiers = chooseTiers(im)
  return {
    source: 'shuushuu',
    source_id: String(im.image_id ?? im.filename),
    preview_url: tiers.preview,
    full_url: tiers.full,
    /** 壁纸尺寸：用 API 的 width/height（原图尺寸） */
    width: Number(im.width) || null,
    height: Number(im.height) || null,
    page_url: `${BASE}/image/${im.image_id ?? ''}`,
    uploader: im.user?.username || null,
    uploader_name: im.user?.username || null,
    uploader_avatar: im.user?.avatar_url || null,
    is_video: 0,
    preview_frame: null,
    created_at: im.date_added ? Math.floor(new Date(im.date_added).getTime() / 1000) : null,
    // tags 是对象数组，取 title；类型信息（Artist/Source/Character）已在原字段里
    tags: Array.isArray(im.tags)
      ? im.tags.map((t) => (typeof t === 'string' ? t : t.title)).filter(Boolean)
      : [],
    asset_kind: 'original',
    asset_ext: /^[a-z0-9]+$/i.test(im.ext || '') ? '.' + im.ext.toLowerCase() : null,
    /** API 直接给了原图字节数（实测与 fullsize 实际字节一致） */
    asset_bytes: typeof im.filesize === 'number' ? im.filesize : null
  }
}

module.exports = {
  id: 'shuushuu',
  name: 'e-shuushuu',
  needsReferer: false,
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,

  /**
   * 把 tag 名解析成 tag_id。解析不到返回 null ——
   * 上层据此返回空结果，绝不用一个会被静默忽略的参数去换「看起来有结果」。
   *
   * 实测要点（2026-11-29）：
   *  · 只有 `search=` 参数有效；`name=` / `title=` 会被**静默忽略**并返回全站榜
   *    （total 236540），正是 ADR-0003 记的陷阱。
   *  · 站点的 tag 名是**带空格**的（"Hatsune Miku"）；查 `hatsune_miku` 返回空。
   *    所以查询时要把下划线换成空格，比较时两边都归一化。
   */
  async resolveTagId(tag, net) {
    const key = String(tag).toLowerCase().trim()
    if (tagIdCache.has(key)) return tagIdCache.get(key)
    const probe = key.replace(/_/g, ' ')
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s_]+/g, ' ').trim()
    try {
      const data = await net.fetchJson(`${BASE}/api/v1/tags?search=${encodeURIComponent(probe)}&limit=20`, {
        source: this.id
      })
      const list = Array.isArray(data?.tags) ? data.tags : []
      const hit =
        list.find((t) => norm(t.title) === norm(key)) ||
        list.find((t) => norm(t.title) === norm(probe)) ||
        (list.length === 1 ? list[0] : null)
      const id = hit ? hit.tag_id : null
      tagIdCache.set(key, id)
      return id
    } catch {
      tagIdCache.set(key, null)
      return null
    }
  },

  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    // 无查询词 → 站点最新/热门榜（tag 参数不传即可）
    const params = new URLSearchParams()
    params.set('limit', '20')
    params.set('page', String(q.page || 1))

    if (tags.length) {
      // 该源只吃单个 tag_id：多关键词交给主进程的「逐词各搜 + 交集」处理，
      // 这里只处理第一个词（sendQueryPlan 会为每个词各调一次）。
      const id = await this.resolveTagId(tags[0], net)
      if (!id) return { posts: [], unsupportedTag: true }
      params.set('tags', String(id))
    }

    const data = await net.fetchJson(`${BASE}/api/v1/images?${params.toString()}`, { source: this.id })
    let posts = (Array.isArray(data?.images) ? data.images : []).map(normalize)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, total: data?.total ?? null }
  },

  async detail(postId, net) {
    const data = await net.fetchJson(`${BASE}/api/v1/images/${encodeURIComponent(postId)}`, { source: this.id })
    const im = data?.image || data
    if (!im || !im.filename) throw new Error('post not found')
    return normalize(im)
  },

  async authorWorks(author, page, net) {
    const params = new URLSearchParams({ limit: '20', page: String(page || 1) })
    const data = await net.fetchJson(`${BASE}/api/v1/images?${params.toString()}&username=${encodeURIComponent(author)}`, {
      source: this.id
    })
    const list = Array.isArray(data?.images) ? data.images : []
    return { posts: list.filter((im) => (im.user?.username || '') === author).map(normalize) }
  }
}
