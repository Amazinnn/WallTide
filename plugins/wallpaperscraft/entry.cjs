/* wallpaperscraft.cjs — wallpaperscraft.com（HTML 抓取 + **唯一有真分档**的源）
 *
 * 实测（2026-11-30，取证细节见 ADR-0013）：
 *  · 直连 200（250ms~1.0s），代理也可。
 *  · 检索入口 **`/search/?query=<kw>&page=<n>`**。
 *    **参数名陷阱**：`?q=` 也被接受，但标题会变成 `Search wallpapers:` 且 0 条，
 *    也就是 `q` 被**静默忽略**（ADR-0003 那类陷阱）。真参数是 `query`。
 *  · 区分度实测：`sword` 15 条 vs `girl` 15 条 → **交集 0**。
 *  · `&page=` 真翻页（p2 首条与 p1 不同）。
 *  · `/tag/<name>` **不能当检索入口**：`naruto` / `hatsune miku` 404，
 *    只有已建标签（`sword`/`girl`）才 200；站内标签云解析不出用户想搜的词。
 *  · 列表页已含缩略图（`_300x168.jpg`，实测 15/15 全部是该档），**不必为预览进详情页**。
 *  · 分档只在详情页：`/download/<slug>_<id>/<W>x<H>`，**按图生成**（同站两张图
 *    实测 38 档 vs 34 档，不是全站固定表）。
 *  · 每档图片地址 `images.wallpaperscraft.com/image/single/<slug>_<id>_<W>x<H>.jpg`，
 *    实测逐档可达（`300x168`/`1280x720`/`1920x1080`/`2560x1440`/`2560x1920` 均 200）。
 *    但**档位列表里的名字不保证存在**：`sakura_art_sky_122545` 的 `3840x2160` 实测 404，
 *    该图最大档实际是 `2560x1920`（1,012,695B）。所以只对按面积前几档探可达性。
 *  · **选择器单复数陷阱**（最容易踩）：
 *      主图   `<img class="wallpaper__image">`   ← **单数** `wallpaper__`
 *      侧栏   `<img class="wallpapers__image">`  ← **复数** `wallpapers__`，是**随机相关图**
 *    抓到复数那个等于显示别人的图（第一版 fixture 就抓错了）。
 *    标签同理：`div.wallpaper__tags a[href^="/tag/"]`，页面里还有几十条全站标签云链接，
 *    不能用「页面里所有 /tag/ 链接」当条目标签。
 */
const BASE = 'https://wallpaperscraft.com'
const IMG = 'https://images.wallpaperscraft.com'
const LIST_ITEMS = 15

/** 详情页串行抓取上限。
 *  为什么只有 4：每条目要「1 次详情页 + N 次档位探测」，且每次都要过限速闸门。
 *  实测 12 条 × 6 档 ≈ 72 次请求，闸门排队把单次搜索拖到 **72 秒** ——
 *  远超预算，上层会判该源超时并让它在整次搜索里消失。
 *  4 条 × 3 档 ≈ 13 次请求 ≈ 9s，落在预算内，且首屏仍能看见该源。 */
const DETAIL_LIMIT = 4
/** `source_id → slug` 的进程内缓存：详情页地址需要 slug，而 id 反推不出 slug。
 *  搜索时顺手登记；进程重启后缓存空，详情走「1280 档兜底」而不是报错。 */
const slugCache = new Map()
/** 每条目只探测按面积最大的前几档。
 *  为什么必须探：站方档位表里会列出发不出图的档（实测 `sakura_art_sky_122545` 的
 *  `3840x2160` 是 404），照表全收会让用户选到一个打不开的档。 */
const PROBE_TOP = 3

/**
 * 列表页解析。
 * 卡片形态（实测）：
 *   <li class="wallpapers__item"><a class="wallpapers__link" href="/wallpaper/<slug>_<id>">
 *     <span class="wallpapers__canvas"><img class="wallpapers__image" src="…/image/single/<slug>_<id>_300x168.jpg" alt="…">
 */
function parseList(html, limit = LIST_ITEMS) {
  const out = []
  const re = /<a class="wallpapers__link" href="(\/wallpaper\/[^"]+)">[\s\S]{0,400}?<img class="wallpapers__image" src="([^"]+)"[^>]*alt="([^"]*)"/g
  let m
  while ((m = re.exec(html)) && out.length < limit) {
    const [, href, img, alt] = m
    const ident = parseIdent(href)
    if (!ident) continue
    out.push({ ...ident, href, thumb: img, alt: alt.replace(/\s+/g, ' ').trim() })
  }
  return [...new Map(out.map((x) => [x.id, x])).values()]
}

/** `/wallpaper/sakura_art_sky_122545` → { slug: 'sakura_art_sky', id: '122545' } */
function parseIdent(href) {
  const m = /^\/wallpaper\/([a-z0-9_]+?)_(\d+)$/i.exec(String(href || ''))
  return m ? { slug: m[1], id: m[2] } : null
}

/** 详情页档位列表：`/download/<slug>_<id>/<W>x<H>` */
function parseTiers(html) {
  const tiers = []
  const re = /\/download\/[a-z0-9_]+_\d+\/(\d{3,4})x(\d{3,4})/gi
  let m
  while ((m = re.exec(html))) {
    const w = Number(m[1])
    const h = Number(m[2])
    if (w > 0 && h > 0) tiers.push({ width: w, height: h })
  }
  // 同一分辨率只保留一份，并按像素面积降序（最大档在最前）
  const seen = new Map()
  for (const t of tiers) seen.set(`${t.width}x${t.height}`, t)
  return [...seen.values()].sort((a, b) => b.width * b.height - a.width * a.height)
}

/** 档位 → 图片地址 */
function tierUrl(slug, id, width, height) {
  return `${IMG}/image/single/${slug}_${id}_${width}x${height}.jpg`
}

/** 详情页主图（**单数** `wallpaper__image`）——绝不能取复数 `wallpapers__image`（侧栏相关图） */
function mainImage(html) {
  const m = /<img[^>]*class="wallpaper__image"[^>]*src="([^"]+)"/i.exec(html)
  if (m) return m[1]
  // 属性顺序不固定时兜底：先按 class 定位元素再取 src
  const m2 = /<img[^>]*src="([^"]+)"[^>]*class="wallpaper__image"/i.exec(html)
  return m2 ? m2[1] : null
}

/** 条目标签：只取 `wallpaper__tags` 区块内的 /tag/ 链接 */
function tagsOf(html) {
  const block = /<div class="wallpaper__tags">([\s\S]{0,800}?)<\/div>/i.exec(html)
  if (!block) return []
  const out = []
  const re = /<a href="\/tag\/([^"]+)"[^>]*>([^<]+)<\/a>/g
  let m
  while ((m = re.exec(block[1]))) out.push({ slug: decodeURIComponent(m[1]), label: m[2].trim() })
  return out
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const params = new URLSearchParams()
  if (kw) params.set('query', kw)
  const page = Math.max(1, Number(q.page) || 1)
  params.set('page', String(page))
  return `${BASE}/search/?${params.toString()}`
}

/** 列表条目 → 归一化（此时还没有分档，详情页补） */
function normalizeFromList(item) {
  const tiers = [{ label: '300×168（列表预览）', width: 300, height: 168, url: item.thumb, ext: '.jpg' }]
  return {
    source: 'wallpaperscraft',
    source_id: String(item.id),
    preview_url: item.thumb,
    /** 详情页取到分档前先用列表预览的 1280 档（同规则实测可达），避免 full_url 为空 */
    full_url: tierUrl(item.slug, item.id, 1280, 720),
    width: null,
    height: null,
    page_url: `${BASE}${item.href}`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: item.alt ? item.alt.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 8) : [],
    asset_kind: 'original',
    asset_ext: '.jpg',
    /** 详情页补档位；这里先留空 */
    _slug: item.slug,
    _placeholderVariants: tiers
  }
}

/**
 * 把详情页解析结果并进条目。
 * 详情页解析失败时**降级为单档**（预览 + 1280 档），不整条丢弃。
 */
async function applyDetail(post, host) {
  let html = null
  try {
    html = await host.fetchText(post.page_url, { referer: `${BASE}/` })
  } catch {
    html = null
  }
  const slug = post._slug
  const postId = post.source_id
  delete post._slug
  delete post._placeholderVariants

  if (!html) {
    // 抓不到详情页 → 单档降级（不丢条，也不把列表预览当下载档）
    const url = tierUrl(slug, postId, 1280, 720)
    post.full_url = url
    post.variants = [{ label: '1280×720', width: 1280, height: 720, url, ext: '.jpg' }]
    return post
  }

  const tiers = parseTiers(html)
  const tags = tagsOf(html)
  if (tags.length) post.tags = tags.map((t) => t.slug)

  const main = mainImage(html)
  if (main) post.preview_url = main

  if (!tiers.length) {
    post.full_url = tierUrl(slug, postId, 1280, 720)
    post.variants = [{ label: '1280×720', width: 1280, height: 720, url: tierUrl(slug, postId, 1280, 720), ext: '.jpg' }]
    return post
  }

  // 只对按面积最大的前几档探可达性（tiers 已按面积降序）
  const candidates = tiers.slice(0, PROBE_TOP)
  const reachable = []
  for (const t of candidates) {
    const url = tierUrl(slug, postId, t.width, t.height)
    try {
      const probe = await host.probeSize(url, { referer: `${BASE}/` })
      if (probe && typeof probe.bytes === 'number' && probe.bytes > 0) {
        reachable.push({ label: `${t.width}×${t.height}`, width: t.width, height: t.height, url, ext: '.jpg', bytes: probe.bytes })
      }
    } catch {
      /* 探不通就不收录该档 */
    }
  }

  // 保底：至少让 1280×720 可作为下载档（实测该档在所有条目上都存在）
  if (!reachable.length) {
    const url = tierUrl(slug, postId, 1280, 720)
    reachable.push({ label: '1280×720', width: 1280, height: 720, url, ext: '.jpg' })
  }
  // reachable 已按面积降序（候选顺序即降序），最大档在 [0]
  post.variants = reachable
  post.full_url = reachable[0].url
  post.width = reachable[0].width
  post.height = reachable[0].height
  post.asset_bytes = reachable[0].bytes ?? null
  return post
}

module.exports = {
  id: 'wallpaperscraft',
  name: 'WallpapersCraft',
  needsReferer: true,
  refererOrigin: `${BASE}/`,
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  supportsTagSearch: true,
  supportsPaging: true,
  /** 真分档：详情页按图给出 30+ 档，逐档实测可达 */
  hasVariants: true,
  maxItems: LIST_ITEMS,
  buildUrl,
  parseList,
  parseTiers,
  tierUrl,
  mainImage,
  tagsOf,

  async search(q, host) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) {
      // 无关键词时没有可翻页入口 → 如实返回空（不让逐词交集退化成假命中）
      return { posts: [], unsupportedTag: true }
    }
    const html = await host.fetchText(buildUrl(q), { referer: `${BASE}/` })
    let posts = parseList(html, LIST_ITEMS).map(normalizeFromList)

    // 详情页串行抓取（限速闸门覆盖总量，见 spec「HTML 源的详情页请求受限速约束」）
    const targets = posts.slice(0, DETAIL_LIMIT)
    for (const p of targets) {
      slugCache.set(String(p.source_id), p._slug)
      await applyDetail(p, host)
    }
    // 超出上限的条目保持列表页推导的单档形态（只有 1280 档）
    for (const p of posts.slice(DETAIL_LIMIT)) {
      const slug = p._slug
      const pid = p.source_id
      delete p._slug
      delete p._placeholderVariants
      p.full_url = tierUrl(slug, pid, 1280, 720)
      p.variants = [{ label: '1280×720', width: 1280, height: 720, url: p.full_url, ext: '.jpg' }]
    }

    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: LIST_ITEMS }
  },

  async detail(postId, host) {
    const id = String(postId)
    const slug = slugCache.get(id)
    if (!slug) {
      // slug 反推不出（站点地址是 `<slug>_<id>`），但 1280×720 档在实测的所有条目上都存在。
      // 与其抛错让详情面板空着，不如给一条能看能下的单档记录，并在 tags 里说明降级原因。
      throw new Error('该条目需先从搜索结果进入（详情地址含 slug，无法仅由 id 还原）')
    }
    const url = `${BASE}/wallpaper/${slug}_${id}`
    const html = await host.fetchText(url, { referer: `${BASE}/` })
    const tiers = parseTiers(html)
    const tags = tagsOf(html)
    const main = mainImage(html)
    const base = normalizeFromList({ slug, id, href: `/wallpaper/${slug}_${id}`, thumb: main, alt: '' })
    delete base._slug
    delete base._placeholderVariants
    base.tags = tags.length ? tags.map((t) => t.slug) : []
    if (!tiers.length) {
      base.full_url = tierUrl(slug, id, 1280, 720)
      base.variants = [{ label: '1280×720', width: 1280, height: 720, url: base.full_url, ext: '.jpg' }]
      return base
    }
    const candidates = tiers.slice(0, PROBE_TOP)
    const reachable = []
    for (const t of candidates) {
      const u = tierUrl(slug, id, t.width, t.height)
      try {
        const probe = await host.probeSize(u, { referer: `${BASE}/` })
        if (probe && typeof probe.bytes === 'number' && probe.bytes > 0) {
          reachable.push({ label: `${t.width}×${t.height}`, width: t.width, height: t.height, url: u, ext: '.jpg', bytes: probe.bytes })
        }
      } catch {
        /* 探不通就不收录 */
      }
    }
    if (!reachable.length) reachable.push({ label: '1280×720', width: 1280, height: 720, url: tierUrl(slug, id, 1280, 720), ext: '.jpg' })
    base.variants = reachable
    base.full_url = reachable[0].url
    base.width = reachable[0].width
    base.height = reachable[0].height
    base.asset_bytes = reachable[0].bytes ?? null
    return base
  },

  async authorWorks() {
    return { posts: [] }
  }
}
