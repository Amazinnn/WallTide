/* alphacoders — Wallpaper Abyss（wall.alphacoders.com）
 *
 * 第一个「页面需会话、字节不需会话」的源，也是 sessionPage / sessionAsset 分开声明的验收样本。
 *
 * 实测（2026-11，取证见 ADR-0017）：
 *  · **列表页受 Cloudflare 挑战**：Node 直连 / Electron net.fetch / curl_cffi 的多数指纹全 403
 *    「Just a moment」。可用配方：Chromium 网络栈 + 纯 Chrome UA（去掉 Electron/x.y）
 *    + 整套 client hints。只改 UA → 403；手工写 `Sec-Fetch-Mode` → net::ERR_INVALID_ARGUMENT。
 *    → 声明 sessionPage: true，由宿主 SessionFetcher.fetchPage 处理这些细节。
 *  · **图片直连 200**：imagesN.alphacoders.com 不设防 → sessionAsset: false。
 *  · 翻页：wall 站的 `?page=N` **被静默忽略**（返回同一批 30 张，交集 30/30）。
 *    真翻页在 SEO 站：`https://alphacoders.com/<tag>?page=N&quickload=1`（交集 0/0/0）。
 *    且 SEO 站 p1 与 wall 站 tag 页交集 30/30 —— 同一条流。
 *  · 卡片是 schema.org microdata：contentUrl/thumbnailUrl/width/height/fileFormat/keywords/author。
 *    分辨率与格式直接挂在条目上，不必进详情页。
 *  · 图床按 **id 前三位** 分片：`imagesN.alphacoders.com/<前3位>/<文件名>`。
 *    host 就在 contentUrl 里，**不能自己拼主域名**（拼错即 404）。
 *  · 档位（nativeImage 量出的真实像素）：
 *      thumb-350  350×219  .webp 16KB
 *      thumb-440  440×315  .webp 24KB
 *      thumb-800  800×573  .webp 61KB
 *      thumb-1920 1920×1376（跟随原图扩展名：png 原图 → .png；jpg 原图 → .jpg）
 *      <id>.<ext> 原图 3620×2594 / 13.5MB
 *    `thumb-500/1000/1280/1600/2560/3840` 全 404 —— 不按命名规律补档。
 */
const WALL = 'https://wall.alphacoders.com'
const SEO = 'https://alphacoders.com'
const PAGE_ITEMS = 30

/** 解析卡片（microdata）。以 `id="content_N"` 为锚点切块，属性顺序无关。 */
function parseCards(html, limit = PAGE_ITEMS) {
  const out = []
  const starts = []
  const re = /id="content_(\d+)"/g
  let m
  while ((m = re.exec(html))) starts.push({ at: m.index })
  for (let i = 0; i < starts.length && out.length < limit; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].at : Math.min(html.length, starts[i].at + 6000)
    const blk = html.slice(starts[i].at, end)
    const contentUrl = /itemprop="contentUrl"\s+content="([^"]+)"/.exec(blk)
    if (!contentUrl) continue
    out.push({
      contentUrl: contentUrl[1],
      thumb: (/itemprop="thumbnailUrl"\s+content="([^"]+)"/.exec(blk) || [])[1] || '',
      width: Number((/itemprop="width"\s+content="(\d+)"/.exec(blk) || [])[1] || 0) || null,
      height: Number((/itemprop="height"\s+content="(\d+)"/.exec(blk) || [])[1] || 0) || null,
      name: (/itemprop="name"\s+content="([^"]*)"/.exec(blk) || [])[1] || '',
      keywords: (/itemprop="keywords"\s+content="([^"]*)"/.exec(blk) || [])[1] || '',
      author: (/itemprop="author"\s+content="([^"]*)"/.exec(blk) || [])[1] || '',
      format: (/itemprop="fileFormat"\s+content="([^"]+)"/.exec(blk) || [])[1] || '',
      pageUrl: (/itemprop="url"\s+content="([^"]+)"/.exec(blk) || [])[1] || '',
      datePublished: (/itemprop="datePublished"\s+content="([^"]+)"/.exec(blk) || [])[1] || null
    })
  }
  return out.filter((c) => c.pageUrl)
}

/** contentUrl → 各档（host 与目录都从 URL 里取，不自己拼） */
function tiersOf(contentUrl, width, height) {
  const m = /https:\/\/(images\d*)\.alphacoders\.com\/(\d+)\/(\d+)\.(\w+)/.exec(contentUrl)
  if (!m) return []
  const [, host, seg, pid, ext] = m
  const base = `https://${host}.alphacoders.com/${seg}`
  const tiers = [
    { label: '缩略 350×219', width: 350, height: 219, url: `${base}/thumb-350-${pid}.webp`, ext: '.webp' },
    { label: '中等 440×315', width: 440, height: 315, url: `${base}/thumb-440-${pid}.webp`, ext: '.webp' },
    { label: '大图 800×573', width: 800, height: 573, url: `${base}/thumb-800-${pid}.webp`, ext: '.webp' }
  ]
  // thumb-1920 跟随原图扩展名：实测 png 原图 → thumb-1920-x.png；jpg 原图 → thumb-1920-x.jpg
  // 原图本身就不足 1920 时不加这档（实测 jpg 1920×1200 的 thumb-1920 与原点阵完全相同，加进去
  // 会出现「最大档不是原图」的假选项）
  if (width && height && width > 1920) {
    const ratio = width / height
    const w1920 = 1920
    const h1920 = Math.round(w1920 / ratio)
    tiers.push({
      label: `大屏 ${w1920}×${h1920}`,
      width: w1920,
      height: h1920,
      url: `${base}/thumb-1920-${pid}.${ext}`,
      ext: '.' + ext
    })
  }
  tiers.push({
    label: `原图 ${width || '?'}×${height || '?'}`,
    width: width || 0,
    height: height || 0,
    url: contentUrl,
    ext: '.' + ext
  })
  return tiers
}

/** 关键词 → 可检索标签：microdata 的 keywords 是逗号分隔的现成标签 */
function tagsOf(keywords, name) {
  const out = []
  const push = (t) => {
    const v = String(t || '').replace(/\s+/g, ' ').trim().toLowerCase()
    if (!v || v.length > 24 || !/^[a-z0-9 _-]{2,}$/i.test(v)) return
    if (!out.includes(v)) out.push(v)
  }
  for (const t of String(keywords || '').split(',')) {
    push(t)
    if (out.length >= 12) break
  }
  if (!out.length && name) push(name)
  return out
}

function normalize(card) {
  const tiers = tiersOf(card.contentUrl, card.width, card.height)
  const full = card.contentUrl
  const ext = '.' + (card.format || 'jpg')
  return {
    source: 'alphacoders',
    source_id: card.pageUrl ? String((/big\.php\?i=(\d+)/.exec(card.pageUrl) || [])[1] || card.pageUrl) : '',
    preview_url: card.thumb || tiers[0]?.url || full,
    full_url: full,
    width: card.width,
    height: card.height,
    page_url: card.pageUrl,
    uploader: card.author || null,
    uploader_name: card.author || null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: card.datePublished
      ? Math.floor(new Date(card.datePublished + 'T00:00:00Z').getTime() / 1000)
      : null,
    tags: tagsOf(card.keywords, card.name),
    title: card.name,
    asset_kind: 'original',
    asset_ext: ext,
    variants: tiers
  }
}

/** 第 1 页走 wall 站 tag 页（免 SEO 站的 quickload 参数），第 N 页走 SEO 站
 *
 * **下划线必须转连字符**：实测 `tag/hatsune_miku/` → 404，`tag/hatsune-miku/` → 200。
 * 应用内统一查询语法的下划线名（`hatsune_miku`）在这个站上要用连字符形态。
 */
function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ')
  const page = Math.max(1, Number(q.page) || 1)
  const slug = kw.replace(/_/g, '-').replace(/ /g, '%20')
  if (!slug) return null
  if (page === 1) return `${WALL}/tag/${slug}/`
  return `${SEO}/${slug}?page=${page}&quickload=1`
}

module.exports = {
  id: 'alphacoders',

  async search(query, host) {
    const tags = (query.tags || []).filter(Boolean)
    if (!tags.length) return { posts: [], unsupportedTag: true }
    // 只支持单关键词：源站搜索是 tag 页，多词拼成 path 会 404；多词交给宿主的逐词交集
    const url = buildUrl({ tags: [tags[0]], page: query.page })
    if (!url) return { posts: [], unsupportedTag: true }

    const html = await host.sessionPage(url)
    const cards = parseCards(html, PAGE_ITEMS)
    if (!cards.length) return { posts: [], maxItems: 0 }

    let posts = cards.map(normalize).filter((p) => p.source_id && p.full_url)

    if (query.atleast) {
      const [w, h] = query.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: cards.length }
  },

  async detail(id, host) {
    const pid = String(id)
    const html = await host.sessionPage(`${WALL}/big.php?i=${encodeURIComponent(pid)}`)
    const title = (/<title[^>]*>([^<]+)<\/title>/.exec(html) || [])[1] || ''
    const og = (/<meta property="og:image" content="([^"]+)"/.exec(html) || [])[1] || ''

    // 详情页**没有 microdata**（itemprop 实测 0 个，那是列表页的东西）。
    // 能拿到的只有：title 里的 `| WxH |` 段，以及 og:image 的 thumb-1920 档。
    // thumb-1920-<id>.<ext> 去掉前缀就是原图 —— 与列表页 contentUrl 同一地址。
    const dims = /(\d{3,5})\s*[×x]\s*(\d{3,5})/.exec(title)
    const width = dims ? Number(dims[1]) : null
    const height = dims ? Number(dims[2]) : null
    const full = og ? og.replace(/thumb-1920-/, '') : ''
    const ext = (/^https?:[^]*?\.(\w+)$/.exec(full) || [])[1] || 'jpg'

    if (!full) throw new Error('详情页没拿到图片地址（站点可能已改版）')

    return {
      source: 'alphacoders',
      source_id: pid,
      preview_url: og || full,
      full_url: full,
      width,
      height,
      page_url: `${WALL}/big.php?i=${pid}`,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: tagsOf('', title),
      title: title.replace(/\s*\|\s*\d+\s*[×x]\s*\d+\s*\|.*$/, '').replace(/\s*\|.*$/, '').trim(),
      asset_kind: 'original',
      asset_ext: '.' + ext,
      variants: tiersOf(full, width, height)
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
