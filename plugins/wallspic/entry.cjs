/* wallspic.cjs — Wallspic（Akspic）https://wallspic.com
 *
 * 实测（2026-12-16，取证见 %TEMP%\wallpaper-verify\wsp_*）：
 *  · 直连 200；`/search/anime` 99KB，`?page=2` 真翻页（p1∩p2=0）。
 *  · 列表页自带两段结构化数据：`window.mainAdaptiveGallery`（30 条：id / 页面地址 /
 *    原图宽高 / 500px 缩略）与 JSON-LD ImageObject 数组（contentUrl 原图 + 550px 缩略）。
 *    两者按 id 对齐即可，不依赖 CSS 选择器。
 *  · 原图匿名直链（实测 5120×2880、3840×2160 等），缩略 500×281；preview≠full。
 *  · 检索只认单关键词（路径 /search/<kw>），多词由宿主逐词取交集（supportsTagSearch:false）。
 *  · 详情页也有单条 ImageObject（ld+json），detail 用它还原。
 */
const BASE = 'https://wallspic.com'
const LIST_TIMEOUT = 6000
const DETAIL_TIMEOUT = 6000
const THUMB_RE = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g

function extOf(url) {
  const m = /\.(jpe?g|png|webp)(?:$|\?)/i.exec(String(url))
  return m ? `.${m[1].toLowerCase()}` : '.jpg'
}

function buildUrl(q) {
  const tag = String((q.tags || [])[0] || '').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const path = tag ? `/search/${encodeURIComponent(tag)}` : '/'
  return page > 1 ? `${BASE}${path}?page=${page}` : `${BASE}${path}`
}

/** 从两段结构化数据里取条目；缺任一段就返回空（不猜 CSS） */
function parsePage(html) {
  const gi = html.indexOf('window.mainAdaptiveGallery')
  const gs = html.indexOf('{"list"', gi)
  const ge = html.indexOf('"resolution":null}', gs)
  if (gi < 0 || gs < 0 || ge < 0) return []
  let gallery
  try {
    gallery = JSON.parse(html.slice(gs, ge + '"resolution":null}'.length))
  } catch {
    return []
  }

  let images = []
  for (const m of html.matchAll(THUMB_RE)) {
    try {
      const v = JSON.parse(m[1])
      if (Array.isArray(v)) images = v
    } catch {
      /* 非 JSON 的脚本跳过 */
    }
  }
  const byId = new Map()
  for (const o of images) {
    const id = String((o && o.contentUrl ? o.contentUrl : '').match(/\/(\d+)-/)?.[1] || '')
    if (id) byId.set(id, o)
  }

  return (gallery.list || [])
    .map((it) => {
      const page = it?.original?.link
      const ld = byId.get(String(it?.id))
      const full = ld?.contentUrl
      const preview = ld?.thumbnail?.contentUrl || it?.thumbnail?.link
      if (!page || !full || !preview || full === preview) return null
      const id = String(page).split('/').pop()
      const created = Date.parse(String(ld.datePublished || '').replace(' ', 'T') + 'Z') / 1000
      const tags = String(it?.labels?.href_title || '')
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t && t.length <= 32)
        .slice(0, 10)
      return {
        source: 'wallspic',
        source_id: id,
        preview_url: preview,
        full_url: full,
        width: Number(it?.original?.width) || null,
        height: Number(it?.original?.height) || null,
        page_url: page,
        uploader: null,
        uploader_name: null,
        uploader_avatar: null,
        is_video: 0,
        preview_frame: null,
        created_at: Number.isFinite(created) ? created : null,
        tags,
        title: String(it?.labels?.title || '').replace(/^Image\s+/i, '').trim() || null,
        asset_kind: 'original',
        asset_ext: extOf(full)
      }
    })
    .filter(Boolean)
}

module.exports = {
  id: 'wallspic',
  name: 'Wallspic',
  minIntervalMs: 1200,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  supportsTagSearch: false,
  paging: 'page',
  hasVariants: false,
  maxItems: 30,
  buildUrl,
  parsePage,

  async search(q, net) {
    const html = await net.fetchText(buildUrl(q), { source: this.id, timeout: LIST_TIMEOUT })
    const posts = parsePage(html)
    if (!posts.length) {
      if (/no results|nothing found|0 results/i.test(html)) return { posts: [], maxItems: 0 }
      throw new Error('Wallspic 列表结构变了（既无 mainAdaptiveGallery 也无可用条目）')
    }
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
    const url = `${BASE}/image/${encodeURIComponent(String(id))}`
    const html = await net.fetchText(url, { source: this.id, timeout: DETAIL_TIMEOUT })
    const lds = [...html.matchAll(THUMB_RE)].map((m) => {
      try {
        return JSON.parse(m[1])
      } catch {
        return null
      }
    })
    const o = lds.find((v) => v && !Array.isArray(v) && v.contentUrl)
    if (!o) throw new Error('Wallspic 详情里没有 ImageObject')
    const preview = o.thumbnail?.contentUrl
    const full = o.contentUrl
    if (!preview || !full) throw new Error('Wallspic 详情缺 preview/full')
    const dim = /(\d{3,5})x(\d{3,5})/.exec(String(o.description || ''))
    const title = (/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/.exec(html) || [])[1] || null
    const created = Date.parse(String(o.datePublished || '').replace(' ', 'T') + 'Z') / 1000
    return {
      source: this.id,
      source_id: String(id),
      preview_url: preview,
      full_url: full,
      width: dim ? Number(dim[1]) : null,
      height: dim ? Number(dim[2]) : null,
      page_url: url,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: Number.isFinite(created) ? created : null,
      tags: String(o.description || '').split('.')[0].split(',').map((t) => t.trim()).filter(Boolean).slice(0, 10),
      title,
      asset_kind: 'original',
      asset_ext: extOf(full)
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
