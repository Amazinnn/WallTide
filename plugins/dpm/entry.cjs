/* dpm.cjs — 故宫壁纸（dpm.org.cn，XHR 才能拿到列表，10 个真档位）
 *
 * 实测（2026-12，取证见 ADR-0015）：
 *  · 真入口是 `/lights/royal.html`（首页「故宫壁纸」链接指向这里）。`/wallpaper.html` 等全 404。
 *  · 列表 API：`/searchs/royalb.html?category_id=624&p=<n>&pagesize=24`。
 *    **必须带 `X-Requested-With: XMLHttpRequest`**，否则 302 → `/404.html`
 *    （没有报错、没有挑战页，只是跳到一个 70 字节的空 404 —— 不实测根本发现不了）。
 *  · 检索参数是 `title=<kw>`（对标题做文本匹配）。区分度实测：
 *    `雪`(24) vs `建筑`(18) → **交集 0**；`p=1` vs `p=2` → **交集 0**（真翻页）。
 *  · 列表条目结构：`<a href="/light/<pid>.html" class="item-a">` +
 *    `<img alt="标题" src="/Uploads/.../<宽高拼接>-<hash><后缀>.jpg">` + `<div class="txt">标题</div>`。
 *    **img 的 alt 在 src 之前** —— 正则按「src 在前」写会一条都匹配不到（实测栽过一次）。
 *  · **列表图就是 1280×800 / 825KB 的大图**：站方没有更小缩略档
 *    （`-thumb` / `-small` / `-s` / `_thumb` / `?w=400` / `?width=400` 全 404）。
 *    所以列表用这一档 + 懒加载，且卡片体积探测跳过（省一次注定 825KB 的 HEAD）。
 *  · 档位是真分档：`/download/lights_image/id/<pid>/img_size/<n>`。
 *    实测可用 10 档（0/1/5/10/14/15 返回 "File not found or not an image"）：
 *      2→1280×800  3→1680×1050  4→1920×1080  6→1080×1920  7→1125×2436
 *      8→2732×2732  9→2048×2048  11→1284×2778  12→2560×1440  **13→4000×2250**
 *  · 图片文件名前缀即尺寸（`40002250-xxx.jpg` → 4000×2250），可用于交叉校验。
 *  · 详情页 `/light/<pid>.html` 同样列出全档位（`data-size` + 文案）。
 */
const BASE = 'https://www.dpm.org.cn'
const LIGHTS_PAGE = `${BASE}/lights/royal.html`
const SEARCH_API = `${BASE}/searchs/royalb.html`
const CATEGORY_ID = 624
const PAGE_ITEMS = 24

/** 实测可用的 img_size → 分辨率（0/1/5/10/14/15 站方返回纯文本错误页） */
const TIERS = [
  { size: 2, width: 1280, height: 800, label: '1280×800（列表预览）' },
  { size: 3, width: 1680, height: 1050, label: '1680×1050' },
  { size: 4, width: 1920, height: 1080, label: '1920×1080' },
  { size: 6, width: 1080, height: 1920, label: '1080×1920' },
  { size: 7, width: 1125, height: 2436, label: '1125×2436' },
  { size: 8, width: 2732, height: 2732, label: '2732×2732' },
  { size: 9, width: 2048, height: 2048, label: '2048×2048' },
  { size: 11, width: 1284, height: 2778, label: '1284×2778' },
  { size: 12, width: 2560, height: 1440, label: '2560×1440' },
  { size: 13, width: 4000, height: 2250, label: '4000×2250' }
]

/** 可编程最大档（站方自己的上限） */
const MAX_TIER = { size: 13, width: 4000, height: 2250 }

function tierUrl(pid, size) {
  return `${BASE}/download/lights_image/id/${pid}/img_size/${size}`
}

/** 从中文标题切出可检索标签（中文站没有 tag 字段） */
function tagsOf(title) {
  const out = []
  const push = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    if (!t || t.length > 20 || /^[\p{P}\p{S}]+$/u.test(t)) return
    if (!out.includes(t)) out.push(t)
  }
  for (const seg of String(title || '').split(/[\s，,。.·、:：;；!！?？\-—_/()（）【】"'“”]+/)) push(seg)
  return out.slice(0, 10)
}

/**
 * 列表页解析。
 * 关键：先按 `item-a` 锚点切块，再在块内分别取 img/src、img/alt、txt ——
 * **不依赖属性顺序**（实测 img 的 alt 写在 src 之前）。
 */
function parseList(html, limit = PAGE_ITEMS) {
  const out = []
  const re = /<a href="(\/light\/(\d+)\.html)"[^>]*class="item-a"[^>]*>([\s\S]{0,600}?)<\/a>/g
  let m
  while ((m = re.exec(html)) && out.length < limit) {
    const [, href, pid, inner] = m
    const img = /<img[^>]*src="([^"]+)"/.exec(inner)
    const alt = /<img[^>]*alt="([^"]*)"/.exec(inner)
    const txt = /<div class="txt">([^<]*)<\/div>/.exec(inner)
    if (!img) continue
    out.push({
      pid,
      href,
      thumb: img[1],
      alt: alt ? alt[1].replace(/\s+/g, ' ').trim() : '',
      title: txt ? txt[1].trim() : ''
    })
  }
  return [...new Map(out.map((x) => [x.pid, x])).values()]
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const params = [`category_id=${CATEGORY_ID}`, `p=${page}`, `pagesize=${PAGE_ITEMS}`]
  if (kw) params.push(`title=${encodeURIComponent(kw)}`)
  return `${SEARCH_API}?${params.join('&')}`
}

function normalize(item) {
  const pid = String(item.pid)
  const thumb = item.thumb && item.thumb.startsWith('http') ? item.thumb : `${BASE}${item.thumb}`
  const variants = TIERS.map((t) => ({
    label: t.label,
    width: t.width,
    height: t.height,
    url: tierUrl(pid, t.size),
    ext: '.jpg'
  }))
  return {
    source: 'dpm',
    source_id: pid,
    /** 列表图 = img_size 2 档（1280×800 / 825KB）；站方无更小缩略档 */
    preview_url: thumb,
    full_url: tierUrl(pid, MAX_TIER.size),
    width: MAX_TIER.width,
    height: MAX_TIER.height,
    page_url: `${BASE}${item.href}`,
    uploader: '故宫博物院',
    uploader_name: '故宫博物院',
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: tagsOf(item.title || item.alt),
    title: item.title || item.alt,
    asset_kind: 'original',
    asset_ext: '.jpg',
    /** 卡片体积探测跳过：列表图恒定 ~825KB，探它没有意义还多一次 HEAD（ADR-0011 同类判断） */
    probe_unsupported: 1,
    variants
  }
}

module.exports = {
  id: 'dpm',
  name: '故宫壁纸',
  needsReferer: true,
  refererOrigin: LIGHTS_PAGE,
  minIntervalMs: 1200,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.jpg',
  /** 标题文本检索：单词一次请求，多词交给引擎逐词 + 交集（不要把多词拼成一个不存在的长串） */
  supportsTagSearch: false,
  supportsPaging: true,
  paging: 'page',
  /** 真分档：10 个实测可达的 img_size */
  hasVariants: true,
  maxItems: PAGE_ITEMS,
  maxTierLabel: `${MAX_TIER.width}×${MAX_TIER.height}`,
  MAX_TIER,
  buildUrl,
  tagsOf,
  parseList,
  tierUrl,
  TIERS,

  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) return { posts: [], unsupportedTag: true }
    // XHR 头是硬门槛：不带它站点 302 到 /404.html（静默失败，不报错）
    const html = await net.fetchText(buildUrl(q), {
      source: this.id,
      referer: this.refererOrigin,
      headers: { 'X-Requested-With': 'XMLHttpRequest' }
    })
    const items = parseList(html, PAGE_ITEMS)
    let posts = items.map(normalize)

    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: PAGE_ITEMS }
  },

  async detail(postId, net) {
    const pid = String(postId)
    const html = await net.fetchText(`${BASE}/light/${encodeURIComponent(pid)}.html`, {
      source: this.id,
      referer: this.refererOrigin
    })
    const title = (/<title[^>]*>([^<]+)<\/title>/.exec(html) || [])[1] || ''
    // 详情页自身也列档位（data-size + 文案），用来校验 TIERS 没写错
    const declared = new Map()
    for (const m of html.matchAll(/data-size="(\d+)"[^>]*>(\d+)\s*[×x]\s*(\d+)</g)) {
      if (!declared.has(Number(m[1]))) declared.set(Number(m[1]), `${m[2]}x${m[3]}`)
    }
    const ownThumb = (/\/Uploads\/[^"'\s]+\.(?:jpg|jpeg|png)/i.exec(html) || [])[0] || null
    const variants = TIERS.filter((t) => !declared.size || declared.has(t.size)).map((t) => ({
      label: t.label,
      width: t.width,
      height: t.height,
      url: tierUrl(pid, t.size),
      ext: '.jpg'
    }))
    return {
      source: 'dpm',
      source_id: pid,
      preview_url: ownThumb ? (ownThumb.startsWith('http') ? ownThumb : `${BASE}${ownThumb}`) : tierUrl(pid, 2),
      full_url: tierUrl(pid, MAX_TIER.size),
      width: MAX_TIER.width,
      height: MAX_TIER.height,
      page_url: `${BASE}/light/${pid}.html`,
      uploader: '故宫博物院',
      uploader_name: '故宫博物院',
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: tagsOf(title),
      title: title.replace(/\s*-\s*故宫博物院\s*-\s*故宫壁纸/i, '').trim(),
      asset_kind: 'original',
      asset_ext: '.jpg',
      probe_unsupported: 1,
      variants
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
