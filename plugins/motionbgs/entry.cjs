/* motionbgs.cjs — MotionBGs https://motionbgs.com
 *
 * 实测（2026-12-16，取证见 %TEMP%\wallpaper-src-verify-20261216\mb-*）：
 *  · 直连 200；分类页 `/tag:anime/`，第 2 页 `/tag:anime/2/` 真翻页（p1∩p2=0）。
 *  · 列表卡：`<a title="..." href=/slug>` + `src=/i/c/364x205/media/<id>/<slug>.<W>x<H>.jpg`
 *    + `<span class=frm> 4K </span>`。原片地址不用进详情页，按同一 media 路径构造：
 *    960x540（预览）/ 1920x1080（HD）/ 3840x2160（4K）—— 三个真实地址均 200（实测
 *    927,769B / 6,890,352B / 17,398,328B）。
 *  · 因此 search 不抓详情，一次列表页就能给出 is_video + preview_frame + 两档原片。
 *  · 只认固定分类词（anime/nature/...），多词由宿主逐词取交集（supportsTagSearch:false）。
 */
const BASE = 'https://motionbgs.com'
const LIST_TIMEOUT = 7000
const DETAIL_TIMEOUT = 7000
const KNOWN = new Set([
  'anime',
  'nature',
  'cars',
  'games',
  'superhero',
  'abstract',
  'fantasy',
  'scifi',
  'people',
  'sports',
  'technology',
  'space'
])

function buildUrl(q) {
  const tag = String((q.tags || [])[0] || '').trim().toLowerCase()
  const page = Math.max(1, Number(q.page) || 1)
  if (!tag) return page > 1 ? `${BASE}/${page}/` : `${BASE}/`
  const path = `/tag:${encodeURIComponent(tag)}/`
  return page > 1 ? `${BASE}${path}${page}/` : `${BASE}${path}`
}

function meta(html, prop) {
  const a = new RegExp(`<meta[^>]+property=["']?${prop}["']?[^>]+content=["']?([^"' >]+)`, 'i').exec(html)
  const b = new RegExp(`<meta[^>]+content=["']?([^"' >]+)["']?[^>]+property=["']?${prop}`, 'i').exec(html)
  return (a || b) ? (a || b)[1] : null
}

function postOf({ id, base, w, h, slug, previewFrame, title, pageUrl }) {
  const preview = `${BASE}/media/${id}/${base}.960x540.mp4`
  const full = `${BASE}/media/${id}/${base}.${w}x${h}.mp4`
  const hd = `${BASE}/media/${id}/${base}.1920x1080.mp4`
  const variants = [
    { label: `${w}×${h}`, width: w, height: h, url: full, ext: '.mp4' },
    ...(w !== 1920 || h !== 1080 ? [{ label: '1920×1080', width: 1920, height: 1080, url: hd, ext: '.mp4' }] : [])
  ]
  return {
    source: 'motionbgs',
    source_id: slug,
    preview_url: preview,
    full_url: full,
    width: w,
    height: h,
    page_url: pageUrl || `${BASE}/${slug}`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 1,
    preview_frame: previewFrame,
    created_at: null,
    tags: ['live', ...slug.split('-').filter((t) => t.length > 2)].slice(0, 8),
    title: title || null,
    asset_kind: 'original',
    asset_ext: '.mp4',
    variants
  }
}

function parsePage(html) {
  const out = []
  const re = /<a title="([^"]+)" href=(?:"([^"]+)"|(\/[^ >]+))>([\s\S]*?)<\/a>/g
  let m
  while ((m = re.exec(html))) {
    const title = m[1]
    const href = m[2] || m[3]
    const block = m[4]
    const img = /src=["']?(\/i\/c\/364x205\/media\/(\d+)\/([^/"' >]+)\.(\d+)x(\d+)\.jpg)["']?/.exec(block)
    if (!img) continue
    const slug = href.replace(/^\//, '').replace(/\/$/, '')
    if (!slug || slug.includes('/')) continue
    out.push(
      postOf({
        id: img[2],
        base: img[3],
        w: Number(img[4]),
        h: Number(img[5]),
        slug,
        previewFrame: `${BASE}${img[1]}`,
        title,
        pageUrl: `${BASE}/${slug}`
      })
    )
  }
  return out
}

module.exports = {
  id: 'motionbgs',
  name: 'MotionBGs',
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.mp4',
  supportsTagSearch: false,
  paging: 'page',
  hasVariants: true,
  maxItems: 24,
  buildUrl,
  parsePage,

  async search(q, net) {
    const tag = String((q.tags || [])[0] || '').trim().toLowerCase()
    if (tag && !KNOWN.has(tag)) return { posts: [], unsupportedTag: true }
    const html = await net.fetchText(buildUrl(q), { source: this.id, timeout: LIST_TIMEOUT })
    let posts = parsePage(html)
    if (!posts.length) throw new Error('MotionBGs 列表结构变了（没有可解析的卡片）')
    if (tag) for (const p of posts) if (!p.tags.includes(tag)) p.tags.unshift(tag)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (!filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts: posts.slice(0, this.maxItems), maxItems: posts.length }
  },

  async detail(id, net) {
    const slug = String(id).replace(/^\//, '').replace(/\/$/, '')
    const url = `${BASE}/${slug}`
    const html = await net.fetchText(url, { source: this.id, timeout: DETAIL_TIMEOUT })
    const frame = meta(html, 'og:image')
    const video = meta(html, 'og:video')
    if (!frame || !video) throw new Error('MotionBGs 详情缺 og:image/og:video')
    const mm = /\/media\/(\d+)\/([^/]+)\.(\d+)x(\d+)\.jpg$/.exec(frame)
    if (!mm) throw new Error('MotionBGs 详情图片地址形态变了')
    return postOf({
      id: mm[1],
      base: mm[2],
      w: Number(mm[3]),
      h: Number(mm[4]),
      slug,
      previewFrame: frame,
      title: meta(html, 'og:title'),
      pageUrl: url
    })
  },

  async authorWorks() {
    return { posts: [] }
  }
}
