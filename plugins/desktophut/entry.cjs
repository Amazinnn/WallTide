/* desktophut.cjs — DesktopHut https://www.desktophut.com
 *
 * 实测（2026-12-16，取证见 %TEMP%\wallpaper-src-verify-20261216\dh-*）：
 *  · **必须走代理**：直连超时，代理 200；搜索页 `/search/anime`，`?page=2` 真翻页。
 *  · 列表卡只有封面（480×270）与预览 MP4（`media.desktophut.com/previews/...`），
 *    没有 4K 原片地址；4K 在详情页 JSON-LD 的 VideoObject.contentUrl（实测 10.3MB，
 *    Range 206）。
 *  · 详情页 228KB/条，逐条抓会吃穿预算：只补前 3 条，其余不返回（不拿预览冒充原片）。
 *  · 每源 25000ms 预算：3 条详情 + 列表，走代理实测 8–12s；站方偶发 abort，失败重试一次。
 */
const BASE = 'https://www.desktophut.com'
const LIST_TIMEOUT = 7000
const DETAIL_TIMEOUT = 8000
const DETAIL_LIMIT = 3

function buildUrl(q) {
  const tag = String((q.tags || [])[0] || '').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const path = tag ? `/search/${encodeURIComponent(tag)}` : '/'
  return page > 1 ? `${BASE}${path}?page=${page}` : `${BASE}${path}`
}

/** 站方/代理偶发 abort（实测同一 URL 下一次就 200），失败重试一次再判死 */
async function get(net, url, opts) {
  try {
    return await net.fetchText(url, opts)
  } catch (e) {
    if (e.rateLimited || e.status === 404) throw e
    await new Promise((r) => setTimeout(r, 500))
    return net.fetchText(url, opts)
  }
}

function flattenLd(v) {
  if (!v || typeof v !== 'object') return []
  if (Array.isArray(v)) return v.flatMap(flattenLd)
  const out = [v]
  if (Array.isArray(v['@graph'])) out.push(...v['@graph'].flatMap(flattenLd))
  return out
}

function parseCards(html) {
  const out = []
  const re = /<a href="([^"]+)" class="wallpaper-card" title="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g
  let m
  while ((m = re.exec(html))) {
    const href = m[1]
    const title = m[2]
    const block = m[3]
    const img = (/<img src="([^"]+)"/.exec(block) || [])[1]
    const video = (/<video[^>]+data-src="([^"]+)"/.exec(block) || [])[1]
    if (!img || !video) continue
    const dim = /badge-res">(\d{3,5})x(\d{3,5})</.exec(block)
    out.push({
      slug: href.replace(/^\//, '').replace(/\/$/, ''),
      page_url: `${BASE}${href}`,
      title,
      preview_frame: img,
      preview_url: video,
      width: dim ? Number(dim[1]) : null,
      height: dim ? Number(dim[2]) : null
    })
  }
  return out
}

function parseDetail(html) {
  const objs = []
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      objs.push(...flattenLd(JSON.parse(m[1])))
    } catch {
      /* 跳过坏脚本 */
    }
  }
  const v =
    objs.find((o) => o && o['@type'] === 'VideoObject' && o.contentUrl) ||
    objs.find((o) => o && o.contentUrl && o.width)
  if (!v) return null
  const poster =
    (Array.isArray(v.thumbnailUrl) && v.thumbnailUrl[0]) ||
    (/<video[^>]+poster="([^"]+)"/.exec(html) || [])[1] ||
    null
  const preview = (/<source src="([^"]+)" type="video\/mp4"/.exec(html) || [])[1] || null
  const created = Date.parse(v.uploadDate || '') / 1000
  return {
    // contentUrl 里有未转义空格（实测 `_Red Eye.mp4`），new URL 会转成 %20，
    // 否则下载管线拿到未编码路径会直接 ERR_UNESCAPED_CHARACTERS
    full_url: new URL(String(v.contentUrl)).href,
    preview_url: preview,
    preview_frame: poster,
    width: Number(v.width) || null,
    height: Number(v.height) || null,
    title: v.name || null,
    created_at: Number.isFinite(created) ? created : null
  }
}

module.exports = {
  id: 'desktophut',
  name: 'DesktopHut',
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.mp4',
  supportsTagSearch: false,
  paging: 'page',
  hasVariants: false,
  maxItems: DETAIL_LIMIT,
  buildUrl,
  parseCards,
  parseDetail,

  async search(q, net) {
    const html = await get(net, buildUrl(q), { source: this.id, timeout: LIST_TIMEOUT })
    const cards = parseCards(html)
    if (!cards.length) throw new Error('DesktopHut 列表结构变了（没有 wallpaper-card）')

    const picked = cards.slice(0, DETAIL_LIMIT)
    // 每条详情 ~2–6s（走代理）；更多条并发会在用户同时翻页时被站方 abort。
    // 折中：3 条一批，单次搜索只补一批，落在 25000ms 预算内。
    const posts = []
    for (let i = 0; i < picked.length; i += 3) {
      const batch = picked.slice(i, i + 3)
      const settled = await Promise.allSettled(batch.map((c) => this.detail(c.slug, net)))
      for (let j = 0; j < settled.length; j++) {
        const r = settled[j]
        if (r.status !== 'fulfilled' || !r.value) continue
        const c = batch[j]
        posts.push({
          ...r.value,
          // 列表封面/预览 MP4 是站方公开档；详情只补 4K 原片
          preview_frame: c.preview_frame,
          preview_url: c.preview_url,
          width: r.value.width || c.width,
          height: r.value.height || c.height,
          tags: ['live', ...String(c.title).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2).slice(0, 6)]
        })
      }
    }
    if (!posts.length) throw new Error('DesktopHut 详情页解析失败（3 条都没有 4K 地址）')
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
    const slug = String(id).replace(/^\//, '').replace(/\/$/, '')
    const url = `${BASE}/${slug}`
    const html = await get(net, url, { source: this.id, timeout: DETAIL_TIMEOUT })
    const d = parseDetail(html)
    if (!d) throw new Error('DesktopHut 详情里没有 VideoObject')
    if (!d.preview_url) {
      d.preview_url = `https://media.desktophut.com/previews/${slug}-player.mp4`
    }
    return {
      source: 'desktophut',
      source_id: slug,
      preview_url: d.preview_url,
      full_url: d.full_url,
      width: d.width,
      height: d.height,
      page_url: url,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 1,
      preview_frame: d.preview_frame,
      created_at: d.created_at,
      tags: ['live', ...slug.split('-').filter((t) => t.length > 2)].slice(0, 8),
      title: d.title,
      asset_kind: 'original',
      asset_ext: '.mp4'
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
