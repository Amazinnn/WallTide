/* wallpaperwaifu.cjs — WallpaperWaifu（WP 站，**视频拿不到，只接静帧**）
 *
 * 实测（2026-12，取证见 ADR-0015）：
 *  · 直连不通，必须走代理（清单标注代理 2.8s，实测代理 200 / 110KB）。
 *  · 检索 `/?s=<kw>` 真生效：`naruto`(22 卡) vs `cyberpunk`(22 卡) → **交集 0**；
 *    `/page/2/?s=` → **交集 0**（真翻页）。
 *  · 卡片结构：`<article data-id="post-<id>" … resolutions-3840x2160>` +
 *    `<a href="https://wallpaperwaifu.com/<分类>/<slug>/">` +
 *    `<img data-src="…-thumb-350x233.jpg">` + `<a href="…/resolution/3840x2160/">`。
 *    卡片的 `resolutions-*` CSS 类与 resolution 链接**直接给出该条目的分辨率**（不用进详情页）。
 *  · 图只有两档（实测）：
 *      缩略  `<slug>-thumb-350x233.jpg`   350×233 / 18KB
 *      静帧  `<slug>-thumb.jpg`          **1920×1080 / 380KB**（换去掉 `-350x233` 后缀）
 *    `<slug>.jpg` / `-thumb-1920x1080.jpg` / `-4k.jpg` 全 404。
 *  · **视频本体不可编程取**：`data-url` 是加密 token，`/dl`、`/download`、
 *    `/wp-json/wallpaperwaifu/v1/download` 实测全 404；页面零个 `.mp4`。
 *    所以本适配器声明 `is_video: 0` 并以静帧当条目 —— **不伪造视频能力**。
 *  · 站点把「分辨率」写进 URL 分类（`/resolution/<W>x<H>/`），这是筛选维度不是分档：
 *    同一张图并没有多档地址，因此 `hasVariants: false`。
 */
const BASE = 'https://wallpaperwaifu.com'
const PAGE_ITEMS = 22

/** 去掉 `-350x233` 这类缩略后缀，得到静帧地址（实测 1920×1080） */
function stillOf(thumbUrl) {
  if (!thumbUrl) return null
  const stripped = thumbUrl.replace(/-\d+x\d+(\.\w+)$/, '$1')
  return stripped === thumbUrl ? null : stripped
}

function tagsOf(item) {
  const out = []
  const push = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    if (!t || t.length > 20 || !/^[a-z0-9_-]{2,}$/i.test(t)) return
    if (!out.includes(t)) out.push(t)
  }
  for (const t of item.tags || []) push(t)
  return out.slice(0, 12)
}

/**
 * 列表解析。
 * 先按 `<article data-id="post-<id>"` 切块，再在块内取 href / data-src / resolution /
 * 标签。**不用一条大正则跨字段**：WP 的卡片之间只隔几十字节，跨字段正则容易串到隔壁卡片。
 */
function parseCards(html, limit = PAGE_ITEMS) {
  const out = []
  const re = /<article[^>]+data-id="post-(\d+)"[^>]*>([\s\S]{0,1600}?)<\/article>/g
  let m
  while ((m = re.exec(html)) && out.length < limit) {
    const [, id, inner] = m
    const href = /<a href="(https:\/\/wallpaperwaifu\.com\/[^"]+\/)"/.exec(inner)
    const img = /data-src="(https:\/\/wallpaperwaifu\.com\/wp-content\/uploads\/[^"]+)"/.exec(inner)
    if (!href || !img) continue
    // 分辨率：优先卡片上的 resolutions-<W>x<H> 类，其次 resolution 链接
    const resClass = /resolutions-(\d{3,4})x(\d{3,4})/.exec(m[0])
    const resLink = /\/resolution\/(\d{3,4})x(\d{3,4})\//.exec(inner)
    const w = resClass ? Number(resClass[1]) : resLink ? Number(resLink[1]) : null
    const h = resClass ? Number(resClass[2]) : resLink ? Number(resLink[2]) : null
    const title = /title="([^"]+)"/.exec(inner)
    const tags = [...inner.matchAll(/tag-([a-z0-9-]+)/gi)].map((x) => x[1])
    out.push({
      id,
      page: href[1],
      thumb: img[1],
      width: w,
      height: h,
      title: title ? title[1] : null,
      tags
    })
  }
  return [...new Map(out.map((x) => [x.id, x])).values()]
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const base = kw ? `${BASE}/?s=${encodeURIComponent(kw)}` : `${BASE}/`
  if (page <= 1) return base
  return kw ? `${BASE}/page/${page}/?s=${encodeURIComponent(kw)}` : `${BASE}/page/${page}/`
}

function normalize(item) {
  const still = stillOf(item.thumb)
  if (!still) return null
  return {
    source: 'wallpaperwaifu',
    source_id: String(item.id),
    preview_url: item.thumb,
    full_url: still,
    /** 卡片自带的分辨率（1920×1080 这种），拿不到就留空 */
    width: item.width || null,
    height: item.height || null,
    page_url: item.page,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    /* 站方的视频本体拿不到（需加密 token + 私有端点）→ **不标动态壁纸** */
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: tagsOf(item),
    title: item.title,
    asset_kind: 'original',
    asset_ext: '.jpg'
  }
}

module.exports = {
  id: 'wallpaperwaifu',
  name: 'WallpaperWaifu',
  needsReferer: false,
  /** 直连不通，必须走代理（清单与实测一致） */
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  supportsTagSearch: true,
  supportsPaging: true,
  paging: 'page',
  /** 同一张图只有缩略 + 静帧两档，没有可选分辨率 */
  hasVariants: false,
  maxItems: PAGE_ITEMS,
  stillOf,
  tagsOf,
  parseCards,
  buildUrl,

  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) return { posts: [], unsupportedTag: true }

    const html = await net.fetchText(buildUrl(q), { source: this.id })
    const cards = parseCards(html, PAGE_ITEMS)
    if (!cards.length) {
      // 有页面但 0 卡片 = 站方改版或该词真的没结果；区分不了时如实返回空并标注
      return { posts: [], maxItems: 0, emptyPage: true }
    }
    let posts = cards.map(normalize).filter(Boolean)

    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: cards.length }
  },

  async detail(postId, net) {
    throw new Error('WallpaperWaifu 的详情地址含站点内部 slug，无法仅由 id 还原；请从搜索结果进入')
  },

  async authorWorks() {
    return { posts: [] }
  }
}
