/* wallhere.cjs — wallhere.com（HTML 抓取，必须走代理）
 *
 * 实测（2026-11-30，取证细节见 ADR-0013）：
 *  · Node 直连 **超时**；代理 127.0.0.1:7890 下 200（2.8~4.9s，页面 65~81KB）。
 *  · 检索入口 **`/en/search?q=<kw>`**，`&page=<n>` 真翻页。
 *    形态陷阱：`/en/search/?q=`（多一个斜杠）→ **404**；`/en/wallpapers?q=` 也 200 且同样生效。
 *  · 区分度实测：`naruto` / `cyberpunk` / `space` / `nature` 两两交集全 0。
 *  · 列表页缩略图在 `data-src`，**一律带 `!s2` 后缀**（800×588 / 37,445B）。
 *    `!s1`=600×441 / 20,482B，`!d`=详情大图 257,845B。
 *  · 原图规则：`get.wallhere.com/photo/<任意前缀>-<id>.<jpg|png>` —— **按 ID 定位**，
 *    slug 可瞎写；跨 8 条抽检 8/8 命中。`/photo/<id>.jpg`（无前缀）404；`.webp` 404。
 *  · **站方没有可编程的分档**（这条最容易踩，单独说明）：
 *      · 五种分档前缀（`1920x1080-`、`3840x2160-`、`800x600-`、`/1920x1080/photo/`）实测
 *        全部返回**同一份 32,297,883B** 文件；
 *      · 详情页有 25 个分辨率按钮，但下载走 `POST /get/<id>` + reCAPTCHA，不可编程；
 *      · 所以本适配器**不产出 variants**，并声明 `hasVariants:false`。
 *        按 spec「站方无分档时如实不产出」，伪造前缀等于给用户一个
 *        「选了 1080p 却拿到 32MB 原图」的假功能。
 *  · 尺寸元数据：`ld+json` 的 `ImageObject.width/height` 才是壁纸尺寸（实测 `"3840px"`）；
 *    页面上的 `data-w=1200 data-h=675` 是**全站展示尺寸**，用它会把所有图都记成 1200×675。
 */
const BASE = 'https://wallhere.com'
const CDN = 'https://c.wallhere.com'
const GET = 'https://get.wallhere.com'

const ITEM_RE = /<a[^>]+href="\/en\/wallpaper\/(\d+)"[\s\S]{0,600}?data-src="(https:\/\/c\.wallhere\.com\/[^"]+)"/g

/**
 * 从搜索页解析条目。
 *
 * 关键自检：缩略图 URL 必然以 `-<id>.<ext>!s2` 结尾（hash 形态与 slug 形态都如此）。
 * 卡片之间只隔很少字节，正则的 `[\s\S]{0,600}` 很容易抓到**下一张卡片**的图；
 * 因此这里强制校验 id 与缩略图尾部一致，不一致就丢条（宁可少一条，不要错图）。
 */
function parseSearch(html, limit = 40) {
  const out = []
  let m
  ITEM_RE.lastIndex = 0
  while ((m = ITEM_RE.exec(html)) && out.length < limit) {
    const [, id, thumb] = m
    const okTail = new RegExp(`-${id}\\.(?:jpg|jpeg|png|webp)!s2$`, 'i').test(thumb)
    if (!okTail) continue
    out.push({ id, thumb })
  }
  return [...new Map(out.map((x) => [x.id, x])).values()]
}

/** `…-<id>.<ext>!s2` / `…!d` → 去掉后缀得到基址 */
function baseOf(thumb) {
  return String(thumb || '').replace(/![a-z0-9]+$/i, '')
}

/** 详情大图（`!d`，实测 257KB）：用于详情面板预览，不是原图 */
function detailPreviewOf(thumb) {
  const base = baseOf(thumb)
  return base ? `${base}!d` : null
}

/**
 * 原图地址：`get.wallhere.com/photo/x-<id>.jpg`。
 * 站方按 ID 定位，前缀随便写也能命中（实测 8/8）；
 * 但**必须带某个前缀**，`/photo/<id>.jpg` 会 404，所以用固定的 `x`。
 */
function originalOf(id) {
  return id ? `${GET}/photo/x-${id}.jpg` : null
}

/** 从详情页 ll+json 拿真实壁纸尺寸；回退到 title / og:description 里的 `<W>x<H>` */
function sizeOf(html) {
  const ld = /<script[^>]*application\/ld\+json[^>]*>([\s\S]{0,2000}?)<\/script>/i.exec(html || '')
  if (ld) {
    try {
      const obj = JSON.parse(ld[1])
      const w = Number(String(obj.width || '').replace(/px/i, ''))
      const h = Number(String(obj.height || '').replace(/px/i, ''))
      if (w > 0 && h > 0) return { width: w, height: h }
    } catch {
      /* 不是合法 JSON 就往下走 */
    }
  }
  const title = /<title[^>]*>([\s\S]{0,400}?)<\/title>/i.exec(html || '')
  const ogd = /<meta[^>]+property="og:description"[^>]+content="([^"]+)"/i.exec(html || '')
  for (const src of [title && title[1], ogd && ogd[1]]) {
    if (!src) continue
    const m = /(\d{3,4})x(\d{3,4})/.exec(src)
    if (m) return { width: Number(m[1]), height: Number(m[2]) }
  }
  return { width: null, height: null }
}

/** 详情页标题里的 tag 串：「Wallpaper : a, b, c …」 */
function tagsOf(html) {
  const title = /<title[^>]*>([\s\S]{0,400}?)<\/title>/i.exec(html || '')
  if (!title) return []
  const seg = /Wallpaper\s*:\s*([^0-9]{0,160})/.exec(title[1])
  const raw = seg ? seg[1] : ''
  return raw
    .split(/[,，]/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s && s.length < 40)
}

/** ld+json 里的作者名（该站有输出，实测 `moisesk380sv`） */
function authorOf(html) {
  const ld = /<script[^>]*application\/ld\+json[^>]*>([\s\S]{0,2000}?)<\/script>/i.exec(html || '')
  if (!ld) return { uploader: null, name: null }
  try {
    const obj = JSON.parse(ld[1])
    const n = obj.author && obj.author.name ? String(obj.author.name) : null
    return { uploader: n, name: n }
  } catch {
    return { uploader: null, name: null }
  }
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const params = new URLSearchParams()
  if (kw) params.set('q', kw)
  const page = Math.max(1, Number(q.page) || 1)
  if (page > 1) params.set('page', String(page))
  const qs = params.toString()
  return `${BASE}/en/search${qs ? '?' + qs : ''}`
}

function normalizeFromList(item) {
  const full = originalOf(item.id)
  const preview = item.thumb
  if (!full || !preview || preview === full) return null
  return {
    source: 'wallhere',
    source_id: String(item.id),
    preview_url: preview,
    full_url: full,
    /** 列表页不含尺寸（`data-w/h` 是展示尺寸，不能当壁纸尺寸）→ 留空，详情时补 */
    width: null,
    height: null,
    page_url: `${BASE}/en/wallpaper/${item.id}`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: [],
    /** 详情面板用的大图（`!d`，257KB），非原图也不是分档 */
    detail_preview_url: detailPreviewOf(preview),
    asset_kind: 'original',
    asset_ext: '.jpg'
  }
}

module.exports = {
  id: 'wallhere',
  name: 'WallHere',
  needsReferer: true,
  refererOrigin: `${BASE}/`,
  minIntervalMs: 2500,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,
  supportsPaging: true,
  /** 站方无真分档：五种前缀实测同一文件，分档下载需 reCAPTCHA → 如实不声明 */
  hasVariants: false,
  maxItems: null,
  buildUrl,
  parseSearch,
  originalOf,
  detailPreviewOf,
  sizeOf,

  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) {
      // 该站没有可翻页的无关键词浏览入口（`/en` 首页实测 404）
      return { posts: [], unsupportedTag: true }
    }
    const html = await net.fetchText(buildUrl(q), { source: this.id, referer: this.refererOrigin })
    let posts = parseSearch(html).map(normalizeFromList).filter(Boolean)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      // 列表页无尺寸可判 → 只能如实标注「该源不支持此过滤」，不做假过滤
      if (posts.length) return { posts, unsupportedAtleast: true, skippedAtleast: `${w}x${h}` }
    }
    return { posts }
  },

  async detail(postId, net) {
    const id = String(postId)
    const html = await net.fetchText(`${BASE}/en/wallpaper/${encodeURIComponent(id)}`, {
      source: this.id,
      referer: this.refererOrigin
    })
    const size = sizeOf(html)
    const author = authorOf(html)
    // 详情页里自己的缩略（`!s2`/`!d`）——用 id 自检，避免抓到页面里别人的推荐图
    const own = new RegExp(`https:\\/\\/c\\.wallhere\\.com\\/[^"'\\s]+-${id}\\.(?:jpg|jpeg|png|webp)!s2`, 'i').exec(html)
    const ownDetail = new RegExp(`https:\\/\\/c\\.wallhere\\.com\\/[^"'\\s]+-${id}\\.(?:jpg|jpeg|png|webp)!d`, 'i').exec(html)
    const preview = own ? own[0] : ownDetail ? baseOf(ownDetail[0]) + '!s2' : null
    return {
      source: 'wallhere',
      source_id: id,
      preview_url: preview,
      full_url: originalOf(id),
      width: size.width,
      height: size.height,
      page_url: `${BASE}/en/wallpaper/${id}`,
      uploader: author.uploader,
      uploader_name: author.name,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: tagsOf(html),
      detail_preview_url: ownDetail ? ownDetail[0] : preview ? detailPreviewOf(preview) : null,
      asset_kind: 'original',
      asset_ext: '.jpg'
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
