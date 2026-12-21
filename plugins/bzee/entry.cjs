/* bzee.cjs — Bzee 视觉（www.bzee.cn，8 个分类 × 24 张 4K webp）
 *
 * 实测（2026-12，取证见 ADR-0018）：
 *  · 站方**没有关键词检索**：`?keyword=星空` / `汽车` / `动物` 三次返回**同一批 36 张**
 *    （交集 36/36）。`?s=` 更是 1.6KB 空壳。所以按分类（中文专题名）检索，而不是装懂搜词。
 *  · 分类页 `/zmbz/<slug>` 共 8 个：rxzm / dwzm / ktzm / wmzm / xkzm / qczm / jyzm / fjzm。
 *    每个 24 张图，**两两交集 0**（实测 rxzm vs dwzm / rxzm vs ktzm / dwzm vs ktzm / wmzm vs xkzm 全 0）。
 *  · 翻页 `/zmbz/<slug>/page/<n>/`：p1 vs p2 **交集 0**（真翻页）。
 *    `?paged=2` 也返回同一 p2 —— 但 page 路径才是站方自己的形态。
 *  · 图在**独立图床** `xz.bzee.cn`，路径即分类树：
 *      `https://xz.bzee.cn/wallpaper/tiao/<cat>/<组>/<文件名>.webp`
 *      `https://xz.bzee.cn/wallpaper/renxiang/<文件名>.webp`
 *    文件名带 `4KBZ` / `_4K` 前缀。真像素实测量出 **3840×2160**，体积 156–312KB
 *    （webp 压缩，所以直接当预览也不重：首屏 24 张约 4–7MB）。
 *  · **站方没有缩略档**：`_thumb` / `_s` / `_400` / `_small` 全 404。所以 preview_url = full_url
 *    在体积上可接受，但**不伪造一个不存在的档**：如实让 preview_url 指向同一张 4K webp，
 *    并把 `probe_unsupported` 置 true（体积恒定可预期，不必 HEAD）。
 *  · 分类中文名从 `/zmbz` 首页导航抓，用于把用户的中文词映射到分类 slug。
 */
const BASE = 'https://www.bzee.cn'
const IMG_HOST = 'https://xz.bzee.cn'
const PAGE_ITEMS = 24

/** 分类 slug → 中文专题名（首页导航里有；抓不到时用这份兜底，避免一次额外请求 */
const CATEGORY_NAMES = {
  rxzm: '人像之美',
  dwzm: '动物之美',
  ktzm: '卡通之美',
  wmzm: '唯美之美',
  xkzm: '星空之美',
  qczm: '汽车之美',
  jyzm: '简约之美',
  fjzm: '风景之美'
}

const CATEGORY_SLUGS = Object.keys(CATEGORY_NAMES)

function categoryUrl(slug, page) {
  const p = Math.max(1, Number(page) || 1)
  return p === 1 ? `${BASE}/zmbz/${slug}` : `${BASE}/zmbz/${slug}/page/${p}/`
}

/**
 * 列表页解析：图床 URL 直接说明条目身份。
 *
 * 图片路径本身就是分类树 + 组号 + 文件名，**不需要进详情页**：
 * 条目 id 用「相对 xz.bzee.cn 的路径」，天然唯一。
 */
function parseList(html, limit = PAGE_ITEMS) {
  const out = []
  const re = /https:\/\/xz\.bzee\.cn\/wallpaper\/[^"'\s]+\.(?:webp|jpg|png)/g
  const seen = new Set()
  let m
  while ((m = re.exec(html)) && out.length < limit) {
    const url = m[0]
    const rel = url.slice(IMG_HOST.length + '/wallpaper/'.length)
    if (seen.has(rel)) continue
    seen.add(rel)
    out.push({ rel, url })
  }
  return out
}

/** 中文关键词 → 分类 slug。命中任一字即算，多个分类全返回（中文词常有交集） */
function matchCategories(keyword) {
  const kw = String(keyword || '').trim()
  if (!kw) return CATEGORY_SLUGS.slice() // 无关键词 = 全部 8 个分类
  const hits = []
  for (const [slug, name] of Object.entries(CATEGORY_NAMES)) {
    // 单字关键词太宽（"人" 会命中人像与动物），至少两字才做包含匹配
    if (kw.length >= 2 && (name.includes(kw) || kw.includes(name.replace(/之美$/, '')))) hits.push(slug)
    else if (slug === kw) hits.push(slug) // 允许直接传 slug
  }
  return hits
}

function normalize(item, slug) {
  const stem = item.rel.replace(/\.(webp|jpg|png)$/i, '')
  const tag = CATEGORY_NAMES[slug] || slug
  return {
    source: 'bzee',
    source_id: item.rel,
    preview_url: item.url,
    full_url: item.url,
    width: 3840,
    height: 2160,
    page_url: `${BASE}/zmbz/${slug}`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: [tag, slug],
    title: stem.split('/').pop(),
    asset_kind: 'original',
    asset_ext: '.webp',
    /** 图恒定 3840×2160，体积 156–312KB；没有更小档，HEAD 探它没意义 */
    probe_unsupported: 1
  }
}

module.exports = {
  id: 'bzee',
  name: 'Bzee 视觉',
  minIntervalMs: 1200,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.webp',
  /** 有分类检索（中文专题名），没有关键词检索 */
  supportsTagSearch: true,
  supportsPaging: true,
  paging: 'page',
  hasVariants: false,
  maxItems: PAGE_ITEMS,
  probeUnsupported: true,
  CATEGORY_NAMES,
  CATEGORY_SLUGS,
  categoryUrl,
  matchCategories,
  parseList,

  async search(query, host) {
    const tags = (query.tags || []).filter(Boolean)
    // 无关键词 = 跨全部 8 个分类，按分类轮流取（每分类 PAGE_ITEMS 张）
    const slugs = tags.length ? matchCategories(tags[0]) : CATEGORY_SLUGS.slice()
    if (!slugs.length) {
      // 中文词没命中任何分类：如实返回空，不退化成「返回默认榜单」
      return { posts: [], unsupportedTag: true }
    }

    const page = Math.max(1, Number(query.page) || 1)
    // 关键词命中多个分类时只取第一个，避免一次搜索打 8 个请求（闸门 × 8 会顶穿预算）
    const slug = slugs[0]
    const html = await host.fetchText(categoryUrl(slug, page), { referer: `${BASE}/zmbz/` })
    // 站方分页会跨页重复 1~2 张（实测 p1∩p2=2、p2∩p3=1）→ 按 source_id 去重；
    // 这是站方行为，不掩盖：maxItems 报去重后的真实条数
    const parsed = parseList(html, PAGE_ITEMS)
    const uniqMap = new Map(parsed.map((it) => [it.rel, it]))
    let posts = [...uniqMap.values()].map((it) => normalize(it, slug))

    if (query.atleast) {
      const [w, h] = query.atleast.split('x').map(Number)
      // 图恒定 3840×2160：要求更高就如实说做不到
      if (w > 3840 || h > 2160) return { posts: [], unsupportedAtleast: true }
    }
    return { posts, maxItems: posts.length }
  },

  async detail(id, host) {
    // 条目 id 就是图床相对路径，详情页 = 分类页；这里只需回填同一条目
    const rel = String(id)
    const slug = (/(?:tiao|renxiang)\/([a-z]+)\//.exec(rel) || [])[1] || ''
    const url = `${IMG_HOST}/wallpaper/${rel}`
    return {
      source: 'bzee',
      source_id: rel,
      preview_url: url,
      full_url: url,
      width: 3840,
      height: 2160,
      page_url: slug ? `${BASE}/zmbz/${slug}` : `${BASE}/zmbz`,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: slug ? [CATEGORY_NAMES[slug] || slug, slug] : [],
      title: rel.split('/').pop().replace(/\.(webp|jpg|png)$/i, ''),
      asset_kind: 'original',
      asset_ext: '.webp',
      probe_unsupported: 1
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
