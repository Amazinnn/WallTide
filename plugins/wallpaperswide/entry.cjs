/* wallpaperswide.cjs — WallpapersWide（3 万+ 策展 4K，47 个真档位）
 *
 * 实测（2026-12，取证见 ADR-0018）：
 *  · **关键词检索被静默忽略**：`?s=space` 与 `?s=nature` 返回同一批 27 个 slug（交集 27/27），
 *    `/search/space` 与 `/search?q=` 都是 15KB 空壳。所以按**分类**检索，不装懂搜词。
 *  · 分类 RSS 是纯 XML、每页 12 个 item，且分类之间**交集 0**
 *    （实测 space/nature/anime/abstract 两两全 0）。比抓 HTML 稳得多，就用它。
 *  · RSS **不能翻页**：`/page/2/`、`/page/3/`、`?page=2` 都返回同一批 12 个（交集 12/12）
 *    → `paging: 'none'`，如实声明。
 *  · 缩略：`hd.wallpaperswide.com/thumbs/<slug>-t2.jpg`（实测 **510×330 / 26.7KB**）。
 *    注意是 `-t2` 不是 `-t1`（详情页里是 t2，列表页里也见过 t1；统一取 t2 并容错）。
 *  · 真分档：详情页列 **47 个** `/download/<slug>-wallpaper-<W>x<H>.jpg`。
 *    逐档实测像素完全吻合：3840×2160→3840×2160、1920×1200→1920×1200、
 *    2560×1440→2560×1440、3440×1440→3440×1440。这是本站最值钱的能力（16:10 / 21:9 / 32:9 全有）。
 *  · 抓详情页只为拿档位：每页 12 个条目若全抓 = 12 × (闸门 1.5s + 抓页) ≈ 30s，
 *    会顶穿预算。只抓**前 3 条**补档位，其余保持缩略+单档（如实，不伪造）。
 */
const BASE = 'https://wallpaperswide.com'
const HD = 'https://hd.wallpaperswide.com'
const PAGE_ITEMS = 12
const DETAIL_LIMIT = 3 // 3 × (1.5s 闸门 + ~1s) ≈ 8s，落在预算内

/** 分类 slug（RSS 里暴露的都是这些；中文词映射到它们） */
const CATEGORIES = {
  space: '太空',
  nature: '自然',
  anime: '动漫',
  abstract: '抽象',
  cars: '汽车',
  games: '游戏',
  animals: '动物',
  architecture: '建筑',
  city: '城市',
  fantasy: '奇幻',
  flowers: '花卉',
  food: '美食',
  holiday: '节日',
  love: '情感',
  military: '军事',
  movies: '影视',
  music: '音乐',
  people: '人物',
  sci_fi: '科幻',
  sport: '体育',
  technology: '科技',
  travel: '旅行',
  vehicles: '车辆',
  world: '世界'
}
const CATEGORY_SLUGS = Object.keys(CATEGORIES)

/** 中文词 → 分类 slug（≥2 字才做包含匹配，避免单字误命中） */
function matchCategories(keyword) {
  const kw = String(keyword || '').trim()
  if (!kw) return CATEGORY_SLUGS.slice()
  const lower = kw.toLowerCase()
  if (CATEGORY_SLUGS.includes(lower)) return [lower]
  const hits = []
  for (const [slug, zh] of Object.entries(CATEGORIES)) {
    if (kw.length >= 2 && (zh.includes(kw) || kw.includes(zh))) hits.push(slug)
    else if (lower.length >= 3 && (slug.includes(lower) || lower.includes(slug))) hits.push(slug)
  }
  return hits
}

function rssUrl(slug) {
  return `${BASE}/rss/${slug}-desktop-wallpapers.html`
}

/** RSS 解析：<link> → slug，<title> → 标题。不依赖 CDATA */
function parseRss(xml, limit = PAGE_ITEMS) {
  const out = []
  const blocks = [...xml.matchAll(/<item>([\s\S]{0,4000}?)<\/item>/g)]
  for (const b of blocks.slice(0, limit)) {
    const inner = b[1]
    const link = (/<link>(https:\/\/wallpaperswide\.com\/([a-z0-9_-]+)-wallpapers\.html)<\/link>/.exec(inner) || [])
    if (!link) continue
    const title = (/<title>(?:<![CDATA[)?([^<\]]+)/.exec(inner) || [])[1] || ''
    out.push({ slug: link[2], pageUrl: link[1], title: title.trim() })
  }
  return out
}

function thumbOf(slug) {
  return `${HD}/thumbs/${slug}-t2.jpg`
}

/** 详情页 → 档位表：`/download/<slug>-wallpaper-<W>x<H>.jpg` */
function parseTiers(html) {
  const seen = new Map()
  const re = /\/download\/[^"'\s]+-wallpaper-(\d{3,5})x(\d{3,5})\.jpg/g
  let m
  while ((m = re.exec(html))) {
    const w = Number(m[1])
    const h = Number(m[2])
    if (!(w > 0) || !(h > 0)) continue
    const key = `${w}x${h}`
    if (seen.has(key)) continue
    seen.set(key, {
      label: `${w}×${h}`,
      width: w,
      height: h,
      url: `${BASE}${m[0]}`,
      ext: '.jpg'
    })
  }
  // 按像素面积降序（默认档 = 最大档）
  return [...seen.values()].sort((a, b) => b.width * b.height - a.width * a.height)
}

function normalize(item, slug) {
  const catZh = CATEGORIES[slug] || slug
  return {
    source: 'wallpaperswide',
    source_id: item.slug,
    preview_url: thumbOf(item.slug),
    /** 列表阶段还不知道真实档位：先用 t2 缩略之外的「下载 1920×1200」作可靠默认，
     *  详情页抓到真档位后再用它自己的最大档覆盖（见 search 里的 applyDetail） */
    full_url: `${BASE}/download/${item.slug}-wallpaper-1920x1200.jpg`,
    width: 1920,
    height: 1200,
    page_url: item.pageUrl,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: [catZh, slug, ...item.title.split(/[,\s]+/).filter((t) => t.length >= 3).slice(0, 4).map((t) => t.toLowerCase())],
    title: item.title || item.slug.replace(/_/g, ' '),
    asset_kind: 'original',
    asset_ext: '.jpg'
  }
}

/** 抓详情页补真档位；失败就保留 1920×1200 单档（不丢条、不伪造） */
async function applyDetail(post, host, slug) {
  try {
    // 详情页在 Node 直连下 403（实测），必须走会话取页面
    const html = await host.sessionPage(post.page_url)
    const tiers = parseTiers(html)
    if (tiers.length) {
      post.variants = tiers
      post.full_url = tiers[0].url
      post.width = tiers[0].width
      post.height = tiers[0].height
    } else {
      post.variants = [{ label: '1920×1200', width: 1920, height: 1200, url: post.full_url, ext: '.jpg' }]
    }
  } catch {
    post.variants = [{ label: '1920×1200', width: 1920, height: 1200, url: post.full_url, ext: '.jpg' }]
  }
  return post
}

module.exports = {
  id: 'wallpaperswide',
  name: 'WallpapersWide',
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  supportsTagSearch: true,
  /** RSS 不能翻页（实测 /page/2、/page/3、?page=2 全返同一批 12 个） */
  supportsPaging: false,
  paging: 'none',
  hasVariants: true,
  maxItems: PAGE_ITEMS,
  CATEGORIES,
  CATEGORY_SLUGS,
  matchCategories,
  rssUrl,
  parseRss,
  parseTiers,
  thumbOf,

  async search(query, host) {
    const tags = (query.tags || []).filter(Boolean)
    const slugs = tags.length ? matchCategories(tags[0]) : CATEGORY_SLUGS.slice(0, 1)
    if (!slugs.length) return { posts: [], unsupportedTag: true }
    if (Number(query.page) > 1) return { posts: [], maxItems: 0 } // 声明了 none，翻页如实返回空

    const slug = slugs[0]
    const xml = await host.fetchText(rssUrl(slug), { referer: `${BASE}/` })
    let posts = parseRss(xml, PAGE_ITEMS).map((it) => normalize(it, slug))

    // 前 DETAIL_LIMIT 条补真档位（预算：3 × 闸门 ≈ 8s）
    for (const p of posts.slice(0, DETAIL_LIMIT)) await applyDetail(p, host, slug)
    // 其余保持单档形态（1920×1200），避免「有 variants 却没档位」的半成品
    for (const p of posts.slice(DETAIL_LIMIT)) {
      p.variants = [{ label: '1920×1200', width: 1920, height: 1200, url: p.full_url, ext: '.jpg' }]
    }

    if (query.atleast) {
      const [w, h] = query.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: posts.length }
  },

  async detail(id, host) {
    const slug = String(id)
    const html = await host.sessionPage(`${BASE}/${encodeURIComponent(slug)}-wallpapers.html`)
    const tiers = parseTiers(html)
    const title = (/<h1[^>]*>([^<]+)<\/h1>/.exec(html) || [])[1] || (/<title>([^<|]+)</.exec(html) || [])[1] || ''
    return {
      source: 'wallpaperswide',
      source_id: slug,
      preview_url: thumbOf(slug),
      full_url: tiers[0]?.url || `${BASE}/download/${slug}-wallpaper-1920x1200.jpg`,
      width: tiers[0]?.width || 1920,
      height: tiers[0]?.height || 1200,
      page_url: `${BASE}/${slug}-wallpapers.html`,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: [slug],
      title: title.replace(/\s*-\s*WallpapersWide.*$/, '').trim() || slug.replace(/_/g, ' '),
      asset_kind: 'original',
      asset_ext: '.jpg',
      variants: tiers
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
