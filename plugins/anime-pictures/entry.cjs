/* anime-pictures.cjs — api.anime-pictures.net v3
 *
 * 图片资源分两类（均为实测，见 ADR-0008）：
 *  1) 预览档（opreviews 子域，公开、无需会话）：
 *     _sp 150×82 / _cp 300×164 / _bp 600×329 / _lp 800×439（以 9900×5427 的图为基准）
 *     —— 列表用 _bp（600 宽，配 326px 卡片仍有余量），_lp 留作大图预览。
 *  2) 真原图（api 子域的 get_image，需浏览器会话）：
 *     https://api.anime-pictures.net/pictures/get_image/<id>-<W>x<H><ext>
 *     —— 只需 id 与 API 给的 width/height/ext，不需要 tags slug。
 *     主进程 Node 直连会 403（TLS 指纹被拦），必须走 BrowserWindow 会话（ipc/session-fetch.cjs）。
 */
const API = 'https://api.anime-pictures.net/api/v3'
const PREVIEW_HOST = 'https://opreviews.anime-pictures.net'
const GET_IMAGE = 'https://api.anime-pictures.net/pictures/get_image'

/** 预览档：列表用 bp（600 宽）而不是 sp（150 宽，放大 2 倍以上会明显糊） */
const LIST_PREVIEW_TIER = '_bp'
/** 详情/灯箱想要更大预览时用 lp（800 宽） */
const LARGE_PREVIEW_TIER = '_lp'

function previewUrl(md5, tier) {
  if (!md5) return null
  return `${PREVIEW_HOST}/${md5.slice(0, 3)}/${md5}${tier}.avif`
}

/**
 * 真原图地址：/<id>-<W>x<H><ext>。
 * 缺 id 或缺尺寸时返回 null —— 宁可没有原图，也不要编一个 404 的地址。
 */
function originalUrl(p) {
  if (!p || !p.id || !p.width || !p.height) return null
  const ext = /^\.[a-z0-9]+$/i.test(p.ext || '') ? p.ext.toLowerCase() : '.jpg'
  return `${GET_IMAGE}/${p.id}-${p.width}x${p.height}${ext}`
}

function normalize(p) {
  const md5 = p.md5
  return {
    source: 'anime-pictures',
    source_id: String(p.id),
    preview_url: previewUrl(md5, LIST_PREVIEW_TIER),
    // full_url 现在是**真原图**地址（需会话取图）；取不到时用最大预览 lp 兜底，
    // 由 asset_kind 告诉上层「这是不是真原图」。
    full_url: originalUrl(p) || previewUrl(md5, LARGE_PREVIEW_TIER),
    width: p.width || null,
    height: p.height || null,
    page_url: `https://anime-pictures.net/posts/${p.id}`,
    uploader: p.author || null,
    uploader_name: p.author || null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: p.pubtime ? Math.floor(new Date(p.pubtime).getTime() / 1000) : null,
    // 该站 API 不公开标签与作者（仅 tags_count）；用原始查询词回填，避免详情面板空白
    tags: Array.isArray(p.tags)
      ? p.tags.map((t) => (typeof t === 'string' ? t : t.tag || t.name)).filter(Boolean)
      : [],
    // 真原图地址存在 → original；否则只是预览档 → preview_only
    asset_kind: originalUrl(p) ? 'original' : 'preview_only',
    asset_ext: originalUrl(p) ? (/^\.[a-z0-9]+$/i.test(p.ext || '') ? p.ext.toLowerCase() : '.jpg') : '.avif',
    /** 该源的原图需要浏览器会话（主进程 Node 直连会被 403） */
    needs_session: originalUrl(p) ? 1 : 0
  }
}

module.exports = {
  id: 'anime-pictures',
  name: 'AnimePictures',
  needsReferer: false,
  minIntervalMs: 2000,
  baseUrl: 'https://anime-pictures.net',
  /**
   * 资产类型（ADR-0008）：本源**确实提供原图**，地址可由 API 字段拼出：
   *   /pictures/get_image/<id>-<W>x<H><ext>
   * 实测 4 条全部字节数与像素吻合（如 9900×5427 / 31.3MB）。
   * 但主进程 Node 直连会被 403，取图必须经浏览器会话 —— 见 needsSession。
   */
  assetKind: 'original',
  /** 该源资源需要浏览器会话取证，下载链路据此选择取字节方式 */
  needsSession: true,
  /**
   * 该源不给程序化请求看体积（ADR-0011）：`opreviews` 与 `api/pictures` 对 Node 直连
   * 一律 403（实测 `<img>` 渲染能出图 479×600，Node 探测却是 403）。
   * 声明这一位后，卡片不再对它的原图发 probeSize —— 免得每次都白等一个必然失败、
   * 还会让「原图是否存在」的判断失真。
   */
  probeUnsupported: true,

  buildQuery(q) {
    const params = new URLSearchParams()
    // 该站 API 用 search_tag（tags 会被静默忽略，导致任何查询都返回同一批图）。
    // 注意：search_tag 只接受 tag 词，塞入 rating:/排除词会让整个查询解析失败返回 0。
    const terms = q.tags.filter(Boolean)
    if (terms.length) params.set('search_tag', terms.join(' '))
    params.set('lang', 'en')
    params.set('page', String(q.page || 1))
    return `${API}/posts?${params.toString()}`
  },

  async search(q, net) {
    const data = await net.fetchJson(this.buildQuery(q), { source: this.id })
    const queryTags = [...q.tags]
    let posts = (data.posts || []).map((p) => {
      const base = normalize(p)
      // API 无标签字段：用查询词回填，保证详情面板的 tag chips 可用
      if (!base.tags.length) base.tags = queryTags
      return base
    })
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      posts = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
    }
    return { posts, total: data.response_posts_count ?? null }
  },

  async detail(postId, net) {
    const data = await net.fetchJson(`${API}/posts/${postId}?lang=en`, { source: this.id })
    const p = data.post || data
    const base = normalize(p)
    // 详情用稍大一点的预览档（_cp），原图地址由 normalize 依据 id/WxH/ext 拼出。
    if (p.md5) base.preview_url = previewUrl(p.md5, '_cp')
    if (Array.isArray(p.tags) && p.tags.length) {
      base.tags = p.tags.map((t) => (typeof t === 'string' ? t : t.tag || t.name)).filter(Boolean)
    }
    base.author = p.author || base.uploader_name
    base.uploader_name = base.author || null
    base.uploader = base.author || null
    return base
  },

  async authorWorks(author, page, net) {
    const params = new URLSearchParams({ tags: author, lang: 'en', page: String(page || 1) })
    const data = await net.fetchJson(`${API}/posts?${params.toString()}`, { source: this.id })
    return { posts: (data.posts || []).map(normalize) }
  }
}