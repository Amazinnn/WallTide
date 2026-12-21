/* 4kwallpapertop.cjs — 4kwallpaper.top（Z-Blog PHP，HTML 抓取，中英关键词均生效）
 *
 * 实测（2026-11-30，取证细节见 ADR-0013）：
 *  · 检索入口是 **`search.php?q=<kw>`**（表单 `action="/search.php"` `name="q"`）。
 *    陷阱：`/?s=space` 与 `/?keyword=space` 也返回 200，但它们是**首页同字节**，
 *    两个关键词交集 24/24 —— 被静默忽略的假参数（ADR-0003 那类陷阱）。
 *  · 区分度实测：`space` / `naruto` / `cyberpunk` / `星空`（中文）四词六组两两交集全 0。
 *  · 分页 `&page=<n>` 真生效（站内链接到 page=40）。
 *  · **列表页即可推原图，无需进详情页**：
 *      缩略  img.baizeku.cn/wallpapers/bthumb/<slug>.webp   （750×422 / 9.9KB）
 *      原图  img.baizeku.cn/wallpapers/photo/<slug>.webp    （3840×2160 / 98KB）
 *    两处 slug **完全一致**（跨 3 条抽检吻合），只换目录名。
 *    列表页里不出现 `/photo/`，天然满足「列表不拉原图」。
 *  · 详情页只有一个 `photo` 主图，`big/` `1600/` `无目录` 全 404 → **无分档**。
 *  · 条目 `alt` 实测带前导 `\r\n`，必须 trim。
 */
const BASE = 'https://4kwallpaper.top'
const IMG = 'https://img.baizeku.cn/wallpapers'

/** 单页条目上限（实测搜索结果固定 20 条） */
const PAGE_ITEMS = 20

/**
 * 从搜索页解析条目。
 * 卡片形态（实测）：
 *   <a href="https://4kwallpaper.top/post/<id>.html">
 *     <img class="lazyload" data-src="https://img.baizeku.cn/wallpapers/bthumb/<slug>.webp" alt=" 标题">
 *   </a>
 */
function parseSearch(html, limit) {
  const out = []
  const re = /<a[^>]+href="https:\/\/4kwallpaper\.top\/post\/(\d+)\.html"[^>]*>([\s\S]{0,400}?)<\/a>/g
  let m
  while ((m = re.exec(html)) && out.length < limit) {
    const [, id, inner] = m
    const img = /(?:data-src|src)="(https:\/\/img\.baizeku\.cn\/wallpapers\/[^"]+)"/.exec(inner)
    if (!img) continue
    const altM = /alt="([^"]*)"/.exec(inner)
    out.push({
      id,
      src: img[1],
      title: altM ? altM[1].replace(/\s+/g, ' ').trim() : ''
    })
  }
  return [...new Map(out.map((x) => [x.id, x])).values()]
}

/** `bthumb/<slug>.webp` → `photo/<slug>.webp`（同一 slug，只换目录） */
function toOriginal(thumbUrl) {
  return thumbUrl ? thumbUrl.replace(`${IMG}/bthumb/`, `${IMG}/photo/`) : null
}

/** 从 title（中文/英文混排）切出可检索标签 */
function tagsOf(title) {
  const clean = String(title || '').trim()
  if (!clean) return []
  // 中文站标题没有空格分词，退化为「去噪后的整串 + 分辨率标记」
  const tags = []
  const res = /(4k|5k|8k|2k)/i.exec(clean)
  if (res) tags.push(res[1].toLowerCase())
  const stripped = clean
    .replace(/(4k|5k|8k|2k)?\s*(电脑|手机)?壁纸|高清|超清|桌面|屏保|背景图?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped) tags.push(stripped.slice(0, 60))
  return tags
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const params = new URLSearchParams()
  if (kw) params.set('q', kw)
  const page = Math.max(1, Number(q.page) || 1)
  if (page > 1) params.set('page', String(page))
  const qs = params.toString()
  return `${BASE}/search.php${qs ? '?' + qs : ''}`
}

function normalize(item) {
  const full = toOriginal(item.src)
  if (!full) return null
  return {
    source: '4kwallpapertop',
    source_id: String(item.id),
    preview_url: item.src,
    full_url: full,
    // 列表页没有像素元数据（详情页若需再补），留空交给体积/详情按需判定
    width: null,
    height: null,
    page_url: `${BASE}/post/${item.id}.html`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: tagsOf(item.title),
    title: item.title,
    asset_kind: 'original',
    asset_ext: '.webp'
  }
}

module.exports = {
  id: '4kwallpapertop',
  name: '4KWallpaper.top',
  needsReferer: false,
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.webp',
  supportsTagSearch: true,
  supportsPaging: true,
  hasVariants: false,
  maxItems: PAGE_ITEMS,
  buildUrl,
  parseSearch,
  toOriginal,

  /**
   * 单次搜索只发 1 次请求（列表页）；原图由 slug 推导，不逐条进详情页。
   * 逐条进详情页会把单次搜索从 1 次请求变成 21 次，而详情页本身没有更多可用信息。
   */
  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) {
      // 该站没有「无关键词的浏览入口」可用（首页是编辑推荐位，不是可翻页列表）
      return { posts: [], unsupportedTag: true }
    }
    const html = await net.fetchText(buildUrl(q), { source: this.id })
    let posts = parseSearch(html, PAGE_ITEMS)
      .map(normalize)
      .filter((p) => !!p && !!p.preview_url && !!p.full_url)

    // atleast：站方无原生分辨率过滤 → 结果侧过滤；一条都不剩时如实标注
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      // 列表页没有尺寸元数据，这里等于「全部被滤掉」——如实说是「该源不支持此过滤」
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: PAGE_ITEMS }
  },

  async detail(postId, net) {
    const html = await net.fetchText(`${BASE}/post/${encodeURIComponent(postId)}.html`, { source: this.id })
    const photo = /background-image:url\('(https:\/\/img\.baizeku\.cn\/wallpapers\/photo\/[^']+)'\)/.exec(html)
      || /data-fancybox="images"><img[^>]+data-src="(https:\/\/img\.baizeku\.cn\/wallpapers\/photo\/[^"]+)"/.exec(html)
      || /<a href="(https:\/\/img\.baizeku\.cn\/wallpapers\/photo\/[^"]+)"/.exec(html)
    const thumb = /https:\/\/img\.baizeku\.cn\/wallpapers\/bthumb\/[^"'\s]+/.exec(html)
    const titleM = /<title[^>]*>([^<]+)<\/title>/.exec(html)
    if (!photo) throw new Error('post not found')
    const dims = /(\d{3,4})\s*[×x]\s*(\d{3,4})/.exec(html)
    return {
      source: '4kwallpapertop',
      source_id: String(postId),
      preview_url: thumb ? thumb[0] : photo[1],
      full_url: photo[1],
      width: dims ? Number(dims[1]) : null,
      height: dims ? Number(dims[2]) : null,
      page_url: `${BASE}/post/${postId}.html`,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: tagsOf(titleM ? titleM[1] : ''),
      title: titleM ? titleM[1].trim() : null,
      asset_kind: 'original',
      asset_ext: '.webp'
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
