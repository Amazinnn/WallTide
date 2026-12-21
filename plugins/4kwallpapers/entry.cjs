/* 4kwallpapers.cjs — 4KWallpapers.com https://4kwallpapers.com
 *
 * 实测（2026-12-16，取证见 %TEMP%\wallpaper-candidates\4k-*）：
 *  · 直连 200；动漫分类 `/anime/` 24 卡/页，共 83 页；`?page=2` 与 p1 交集 0。
 *  · 列表卡是 `/anime/<slug>-<id>.html` + `/images/walls/thumbs/<id>.jpg`。
 *  · 原图在详情页：`/images/wallpapers/<slug>-<W>x<H>-<id>.jpg`，同时给 4K / 5K /
 *    ultrawide / 手机档；实测 5K 档 5120×2880 / 6,073,744B。
 *  · 缩略图不带 Referer 也 200；原图 GET 不带 Referer 也 200（HEAD 会被 403，
 *    所以不要用 HEAD 判断可下载性）。下载管线不需要额外 Referer。
 *  · 关键词 `/search/?q=` 可用但只有单页（第 2 页 404）；动漫分类承担翻页浏览。
 *  · Node https 直连 HTML 被站方按 TLS 指纹 403（curl/Chromium 均 200），所以清单声明
 *    sessionPage:true，列表与详情走宿主 Chromium 网络栈；缩略图/原图仍由渲染层/下载管线直连。
 */
const BASE = 'https://4kwallpapers.com'
const LIST_TIMEOUT = 7000
const DETAIL_TIMEOUT = 7000
const BATCH = 6

function buildUrl(q) {
  const tag = String((q.tags || [])[0] || '').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const isAnime = !tag || tag.toLowerCase() === 'anime'
  if (isAnime) return page > 1 ? `${BASE}/anime/?page=${page}` : `${BASE}/anime/`
  // 关键词搜索只有一页，第 2 页明确返回空，不重复第 1 页
  return page > 1 ? null : `${BASE}/search/?q=${encodeURIComponent(tag)}`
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

function parseCards(html) {
  const out = []
  const seen = new Set()
  const re =
    /<a[^>]+href="(\/anime\/[^"]+-(\d+)\.html)"[^>]*>[\s\S]*?<img[^>]+src="(\/images\/walls\/thumbs\/\d+\.(?:jpe?g|png|webp))"/g
  let m
  while ((m = re.exec(html))) {
    const pagePath = m[1].replace(/^\//, '').replace(/\.html$/, '')
    const id = m[2]
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      source_id: pagePath,
      page_url: `${BASE}${m[1]}`,
      preview_url: `${BASE}${m[3]}`
    })
  }
  return out
}

function parseDetail(html, card) {
  const fullRe =
    /\/images\/wallpapers\/[^"']+?-(\d{3,5})x(\d{3,5})-(\d+)\.(jpe?g|png|webp)/g
  let best = null
  let m
  while ((m = fullRe.exec(html))) {
    if (m[3] !== card.id) continue
    const w = Number(m[1])
    const h = Number(m[2])
    if (!best || w * h > best.width * best.height) {
      best = { width: w, height: h, path: m[0], ext: m[4] }
    }
  }
  if (!best) throw new Error('4KWallpapers 详情没有该 id 的 images/wallpapers 链接')

  const thumb =
    (/<link itemprop="contentUrl" href="(\/images\/walls\/thumbs_2t\/[^"]+)"/.exec(html) || [])[1] ||
    card.preview_url
  const title =
    decode((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html) || [])[1] || '') || null
  const keywords =
    (/<meta itemprop="keywords" content="([^"]*)"/.exec(html) || [])[1] || ''
  const tags = keywords
    .split(',')
    .map((t) => decode(t))
    .filter((t) => t && t.length <= 40)
    .slice(0, 12)

  return {
    source: '4kwallpapers',
    source_id: card.source_id,
    preview_url: thumb,
    full_url: `${BASE}${best.path}`,
    width: best.width,
    height: best.height,
    page_url: card.page_url,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags,
    title,
    asset_kind: 'original',
    asset_ext: `.${best.ext.toLowerCase()}`
  }
}

async function detailFromCard(card, net) {
  const html = await net.sessionPage(card.page_url, { timeout: DETAIL_TIMEOUT })
  return parseDetail(html, card)
}

module.exports = {
  id: '4kwallpapers',
  name: '4KWallpapers',
  minIntervalMs: 1200,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  supportsTagSearch: false,
  paging: 'page',
  maxItems: 24,
  buildUrl,
  parseCards,
  parseDetail,

  async search(q, net) {
    const page = Math.max(1, Number(q.page) || 1)
    const url = buildUrl(q)
    if (!url) return { posts: [], maxItems: 0 }
    const html = await net.sessionPage(url, { timeout: LIST_TIMEOUT })
    const cards = parseCards(html)
    if (!cards.length) {
      if (page > 1) return { posts: [], maxItems: 0 }
      if (/no results|nothing found/i.test(html)) return { posts: [], maxItems: 0 }
      throw new Error('4KWallpapers 列表结构变了（没有 /anime 卡片）')
    }

    const picked = cards.slice(0, this.maxItems)
    const posts = []
    for (let i = 0; i < picked.length; i += BATCH) {
      const batch = picked.slice(i, i + BATCH)
      const settled = await Promise.allSettled(batch.map((c) => detailFromCard(c, net)))
      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) posts.push(r.value)
      }
    }
    if (!posts.length) throw new Error('4KWallpapers 详情全部解析失败')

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
    const path = String(id).replace(/^\/+/, '').replace(/\.html$/, '')
    const numeric = /-(\d+)$/.exec(path)?.[1]
    if (!numeric) throw new Error('4KWallpapers 详情 id 缺数字')
    const card = {
      id: numeric,
      source_id: path,
      page_url: `${BASE}/${path}.html`,
      preview_url: `${BASE}/images/walls/thumbs/${numeric}.jpg`
    }
    return detailFromCard(card, net)
  },

  async authorWorks() {
    return { posts: [] }
  }
}
