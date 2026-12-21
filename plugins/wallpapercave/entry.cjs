/* wallpapercave.cjs — WallpaperCave https://wallpapercave.com
 *
 * 实测（2026-12-16，取证见 %TEMP%\wallpaper-candidates\wallpapercave*）：
 *  · 直连 200；搜索 `?q=naruto` 返回 48 个专辑；专辑 `naruto-wallpapers` 95 张。
 *  · 专辑页单图：原图 `/wp/wp<id>.jpg`（实测 3840×2160 / 815,840B），
 *    预览 `/dwp2x/wp<id>.jpg`（1400×787 / 350,067B），另有 `dwp1x` 700×393。
 *  · 全直连 200，无登录 / CAPTCHA / Referer 要求。
 *  · 搜索结果是专辑而非单图：本适配器只展开**第一个**专辑，按 maxItems 截断；
 *    搜索页没有可靠翻页，清单声明 paging:none。
 *  · 专辑页不提供单图宽高；列表先把 width/height 置 null，详情页的
 *    `og:image:width/height` 才给真实值（atleast 查询因此对本源返回 unsupported）。
 */
const BASE = 'https://wallpapercave.com'
const TIMEOUT = 12000
const MAX_ITEMS = 24

function buildUrl(q) {
  const tag = String((q.tags || [])[0] || '').trim() || 'anime'
  const page = Math.max(1, Number(q.page) || 1)
  return page > 1 ? null : `${BASE}/search?q=${encodeURIComponent(tag)}`
}

function decode(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseAlbums(html) {
  const out = []
  const seen = new Set()
  const re =
    /<div class="albumphoto" href="([^"]+)" title="([^"]*)">[\s\S]*?<p class="number">(\d+) wallpapers<\/p>/g
  let m
  while ((m = re.exec(html))) {
    const href = m[1]
    if (!href.startsWith('/') || href === '/' || seen.has(href)) continue
    seen.add(href)
    out.push({ href, title: decode(m[2]), count: Number(m[3]) })
  }
  return out
}

function parseAlbum(html, album, tag) {
  const fullRe = /(?:^|[^a-zA-Z])wp\/wp(\d+)\.(jpe?g|png|webp)/g
  const previewRe = /(?:^|[^a-zA-Z])dwp2x\/wp(\d+)\.(jpe?g|png|webp)/g
  const map = new Map()
  let m
  while ((m = fullRe.exec(html))) {
    const id = m[1]
    if (!map.has(id)) map.set(id, { fullExt: m[2], previewExt: null })
  }
  while ((m = previewRe.exec(html))) {
    const entry = map.get(m[1])
    if (entry) entry.previewExt = m[2]
  }

  const tags = [tag]
  for (const word of String(album.title || '').split(/[\s/]+/)) {
    const w = word.trim().toLowerCase()
    if (w.length >= 2 && !tags.includes(w)) tags.push(w)
  }

  const out = []
  for (const [id, { fullExt, previewExt }] of map) {
    out.push({
      source: 'wallpapercave',
      source_id: `wp${id}`,
      preview_url: `${BASE}/dwp2x/wp${id}.${previewExt || fullExt}`,
      full_url: `${BASE}/wp/wp${id}.${fullExt}`,
      width: null,
      height: null,
      page_url: `${BASE}/w/wp${id}`,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags,
      title: album.title || null,
      asset_kind: 'original',
      asset_ext: `.${fullExt.toLowerCase()}`
    })
    if (out.length >= MAX_ITEMS) break
  }
  return out
}

module.exports = {
  id: 'wallpapercave',
  name: 'WallpaperCave',
  minIntervalMs: 1200,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  supportsTagSearch: false,
  paging: 'none',
  maxItems: MAX_ITEMS,
  buildUrl,
  parseAlbums,
  parseAlbum,

  async search(q, net) {
    const url = buildUrl(q)
    if (!url) return { posts: [], maxItems: 0 }
    const html = await net.fetchText(url, { source: this.id, timeout: TIMEOUT })
    const albums = parseAlbums(html)
    if (!albums.length) {
      if (/no results|nothing found|0 wallpapers/i.test(html)) return { posts: [], maxItems: 0 }
      throw new Error('WallpaperCave 搜索结构变了（没有 albumphoto 专辑）')
    }

    const album = albums[0]
    const albumHtml = await net.fetchText(`${BASE}${album.href}`, {
      source: this.id,
      timeout: TIMEOUT
    })
    const posts = parseAlbum(albumHtml, album, String((q.tags || [])[0] || 'anime').trim() || 'anime')
    if (!posts.length) throw new Error('WallpaperCave 专辑页没有 wp 图片')

    // 列表没有宽高；atleast 不能假装满足
    if (q.atleast) return { posts: [], unsupportedAtleast: true }
    return { posts: posts.slice(0, this.maxItems), maxItems: posts.length }
  },

  async detail(id, net) {
    const key = String(id).replace(/^\/+/, '')
    if (!/^wp\d+$/.test(key)) throw new Error('WallpaperCave 详情 id 必须是 wp<数字>')
    const pageUrl = `${BASE}/w/${key}`
    const html = await net.fetchText(pageUrl, { source: this.id, timeout: TIMEOUT })
    const full =
      (/<meta property="og:image" content="([^"]+)"/.exec(html) || [])[1] ||
      `${BASE}/wp/${key}.jpg`
    const width = Number((/<meta property="og:image:width" content="(\d+)"/.exec(html) || [])[1] || 0) || null
    const height = Number((/<meta property="og:image:height" content="(\d+)"/.exec(html) || [])[1] || 0) || null
    const title = decode((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html) || [])[1] || '') || null
    const uploader = decode(
      (/<p id="uwpauthor">[\s\S]*?<a href="\/u\/[^"]+">[\s\S]*?<\/a>/.exec(html) || [])[0] || ''
    ) || null
    const ext = (full.match(/\.(jpe?g|png|webp)(?:\?|$)/i) || [])[1] || 'jpg'
    const preview = full.replace('/wp/wp', '/dwp2x/wp')
    return {
      source: 'wallpapercave',
      source_id: key,
      preview_url: preview,
      full_url: full,
      width,
      height,
      page_url: pageUrl,
      uploader: null,
      uploader_name: uploader,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: [],
      title,
      asset_kind: 'original',
      asset_ext: `.${ext.toLowerCase()}`
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
