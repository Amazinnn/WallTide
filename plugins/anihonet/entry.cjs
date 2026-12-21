/* anihonet.cjs — Anihonet Wallpaper https://anihonetwallpaper.com
 *
 * 实测（2026-12-16，取证见 %TEMP%\wallpaper-verify\anih_*）：
 *  · 直连 200；`/?s=アニメ` 43 件；`/page/2?s=` 真翻页（p1∩p2=0）。
 *  · 列表：每个 `<h3 class="posttitle">` 一块，块内 `<a href=".../image/....jpg" class="luminous">`
 *    是原图，`data-src="...-158x280.jpg"` 是缩略图；标题里带 `(4096×2341)` 可直接取原图尺寸。
 *  · 原图匿名直链（实测 2305×4096），站方不加水印；预览只有 158×280（站方没有中等档）。
 *  · 检索是 WordPress `?s=`，只认单词；多词由宿主逐词取交集（supportsTagSearch:false）。
 */
const BASE = 'https://anihonetwallpaper.com'
const LIST_TIMEOUT = 6000
const DETAIL_TIMEOUT = 6000

function buildUrl(q) {
  const tag = String((q.tags || [])[0] || '').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const suffix = tag ? `?s=${encodeURIComponent(tag)}` : ''
  return page > 1 ? `${BASE}/page/${page}${suffix}` : `${BASE}/${suffix}`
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

function extOf(url) {
  const m = /\.(jpe?g|png|webp)(?:$|\?)/i.exec(String(url))
  return m ? `.${m[1].toLowerCase()}` : '.jpg'
}

/** 从列表页切出每个 posttitle 块（列表项是嵌套 div，不能用正则闭合标签） */
function blocksOf(html) {
  const mainStart = html.indexOf('<main>')
  const mainEnd = html.indexOf('</main>')
  const main = mainStart >= 0 && mainEnd > mainStart ? html.slice(mainStart, mainEnd) : html
  const cuts = []
  const re = /<h3 class="posttitle">/g
  let m
  while ((m = re.exec(main))) cuts.push(m.index)
  return cuts.map((start, i) => {
    const next = cuts[i + 1]
    const pageBreak = main.indexOf('<div class="post_box2"', start)
    const end = Math.min(next || main.length, pageBreak > start ? pageBreak : main.length)
    return main.slice(start, end)
  })
}

function parsePage(html) {
  const out = []
  for (const block of blocksOf(html)) {
    const tl = /<a href="([^"]+)">([\s\S]*?)<\/a>/.exec(block)
    if (!tl) continue
    const pageUrl = tl[1]
    const title = decode(tl[2])
    const preview = (/data-src="([^"]+)"/.exec(block) || [])[1]
    // 部分卡片没有 <a href="原图">，只有 -158x280 / -320x183 缩略；去掉尺寸后缀即原图。
    // 另一些缩略走 Jetpack（i0.wp.com/...?fit=480,480），剥掉代理前缀与查询串还原原图。
    const full =
      (/href="(https:\/\/anihonetwallpaper\.com\/image\/[^"]+\.(?:jpe?g|png|webp))"/i.exec(block) || [])[1] ||
      (preview && /^https:\/\/anihonetwallpaper\.com\/image\//.test(preview)
        ? preview.replace(/-\d+x\d+(?=\.(?:jpe?g|png|webp)$)/i, '')
        : preview && /^https:\/\/i\d\.wp\.com\/anihonetwallpaper\.com\/image\//.test(preview)
          ? 'https://' + preview.replace(/^https:\/\/i\d\.wp\.com\//, '').replace(/\?.*$/, '')
          : null)
    if (!full || !preview || full === preview) continue
    // source_id 带路径：站内既有 /post/62122，也有 /iphone.../17041，单凭数字无法还原详情地址
    const id = pageUrl.replace(BASE, '').replace(/^\//, '').replace(/\/$/, '')
    const tags = []
    for (const t of block.matchAll(
      /<a href="https:\/\/anihonetwallpaper\.com\/(?:tag|images)\/[^"]+"[^>]*>([\s\S]*?)<\/a>/g
    )) {
      const tag = decode(t[1])
      if (tag && !tags.includes(tag)) tags.push(tag)
    }
    const dim = /\((\d{3,5})[x×](\d{3,5})\)/.exec(title)
    const d = /投稿日：(\d{4})\/(\d{2})\/(\d{2})/.exec(block)
    const created = d ? Date.parse(`${d[1]}-${d[2]}-${d[3]}T00:00:00Z`) / 1000 : null
    out.push({
      source: 'anihonet',
      source_id: id,
      preview_url: preview,
      full_url: full,
      width: dim ? Number(dim[1]) : null,
      height: dim ? Number(dim[2]) : null,
      page_url: pageUrl,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: Number.isFinite(created) ? created : null,
      tags: tags.slice(0, 12),
      title,
      asset_kind: 'original',
      asset_ext: extOf(full)
    })
  }
  return out
}

module.exports = {
  id: 'anihonet',
  name: 'Anihonet Wallpaper',
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  supportsTagSearch: false,
  paging: 'page',
  hasVariants: false,
  maxItems: 20,
  buildUrl,
  parsePage,

  async search(q, net) {
    const html = await net.fetchText(buildUrl(q), { source: this.id, timeout: LIST_TIMEOUT })
    if (/投稿数\s*:\s*0\s*件/.test(html)) return { posts: [], maxItems: 0 }
    const posts = parsePage(html)
    if (!posts.length) throw new Error('Anihonet 列表结构变了（没有可用 posttitle 块）')
    const tag = String((q.tags || [])[0] || '').trim()
    if (tag) for (const p of posts) if (!p.tags.includes(tag)) p.tags.unshift(tag)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (!filtered.length) return { posts: [], unsupportedAtleast: true }
      return { posts: filtered, maxItems: posts.length }
    }
    return { posts, maxItems: posts.length }
  },

  async detail(id, net) {
    const url = `${BASE}/${String(id).replace(/^\//, '')}`
    const html = await net.fetchText(url, { source: this.id, timeout: DETAIL_TIMEOUT })
    const full = (/<div class="post-img">[\s\S]*?data-src="([^"]+)"/.exec(html) || [])[1]
    if (!full) throw new Error('Anihonet 详情里没有 post-img')
    const dim = /画像サイズ\s*:\s*(\d{3,5})x(\d{3,5})/.exec(html)
    const title = decode((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html) || [])[1] || '')
    const tagSet = []
    for (const t of html.matchAll(/<a href="https:\/\/anihonetwallpaper\.com\/tag\/[^"]+"[^>]*>([\s\S]*?)<\/a>/g)) {
      const v = decode(t[1])
      if (v && !tagSet.includes(v)) tagSet.push(v)
    }
    return {
      source: this.id,
      source_id: String(id),
      // 站方只生成两种缩略：竖图 -158x280、横图 -320x183；按原图比例选
      preview_url: full.replace(
        /(\.(?:jpe?g|png|webp))$/i,
        `${dim && Number(dim[2]) > Number(dim[1]) ? '-158x280' : '-320x183'}$1`
      ),
      full_url: full,
      width: dim ? Number(dim[1]) : null,
      height: dim ? Number(dim[2]) : null,
      page_url: url,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: tagSet.slice(0, 12),
      title: title || null,
      asset_kind: 'original',
      asset_ext: extOf(full)
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
