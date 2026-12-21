/* zzzmh.cjs — bz.zzzmh.cn 极简壁纸（JSON API，offset 式翻页，纯中文索引）
 *
 * 实测（2026-11-30，取证细节见 ADR-0014）：
 *  · 接口形态是 **JSON API**：`/api/search?q=<kw>&offset=<n>&size=<n>`，
 *    返回 `{q, total, next, items[]}`；条目仅 5 个字段 `pid/title/type/cat/thumb`。
 *  · **翻页只认 offset**：`offset=24` 实测与第 1 页**交集 0**（真翻页）；
 *    而 `page=2` / `next=24` / `start=24` / `cursor=24` **全部返回第 1 页同样的条目**
 *    —— 静默忽略，是本项目记录的第三代「参数名写错不报错」形态（ADR-0003 / 0013）。
 *  · **纯中文索引站**：`风景`(1888) / `二次元`(953) / `城市`(76) 都生效且两两交集 0；
 *    而 `anime` / `space` / `cyberpunk` 实测 **total 全 0**。所以英文查询要如实返回空，
 *    不能退化成默认榜单（否则逐词交集会做出假命中）。
 *  · 缩略图：API 的 `thumb` = 详情页 `small`（**同 hash**，跨 24 条抽检 24/24 一致），
 *    实测 640×400。
 *  · 原图：详情页的 `large` 是**另一个 hash**的 1920×1200（实测 235,618B）——
 *    天然满足 preview ≠ full。
 *  · **可编程档上限是 1920×1200**：详情页列出 2560×1600 / 3840×2400 / 7680×4800 三档，
 *    但都带 VIP 徽标，`/api/download-url?pid=&size=` 实测 **400**，
 *    `original/` `fhd/` 目录全 **404**。按 spec「按可编程取到的最大档判定」→ `preview_only`。
 *  · 详情页**没有 tag 区**，标签只能从 `title` 切，再附 `cat` / `type` 分类词。
 */
const BASE = 'https://bz.zzzmh.cn'
const IMG = 'https://imageai.zzzmh.cn'
const PAGE_ITEMS = 24

/** 可编程取到的最大档的真实分辨率（写进源信息，避免用户以为是 4K） */
const MAX_TIER_LABEL = '1920×1200'

/**
 * 从中文标题切出可检索标签。
 * 中文站没有 tag 字段，只能从标题切；MUST NOT 编造英文 tag（ADR-0003：表外词原样透传，不臆造翻译）。
 */
function tagsOf(title, cat, type) {
  const out = []
  const push = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    // 丢弃空串、纯标点、以及超过 20 字的整句（长描述没有检索价值）
    if (!t || t.length > 20 || /^[\p{P}\p{S}]+$/u.test(t)) return
    if (!out.includes(t)) out.push(t)
  }
  if (cat) push(cat)
  if (type) push(type)
  // 标题按中英文标点与空白切
  for (const seg of String(title || '').split(/[\s，,。.·、:：;；!！?？\-—_/()（）【】"'“”]+/)) push(seg)
  return out.slice(0, 10)
}

/** `offset` 语义：第 n 批的偏移量。**绝不发 `page=`**（会被静默忽略） */
function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const params = new URLSearchParams()
  params.set('q', kw)
  params.set('offset', String((page - 1) * PAGE_ITEMS))
  params.set('size', String(PAGE_ITEMS))
  return `${BASE}/api/search?${params.toString()}`
}

/** 只认 ASCII 之外的字符 → 该源是中文索引，英文查询必然 0 条 */
function looksLatinOnly(s) {
  return /^[\x00-\x7F]+$/.test(String(s || '').trim())
}

/** 列表条目（此时还没有 full_url，字段在详情页） */
function normalizeFromApi(item) {
  if (!item || !item.pid) return null
  return {
    source: 'zzzmh',
    source_id: String(item.pid),
    preview_url: item.thumb || null,
    /** 详情页补 large（另一 hash）；这里先留空，由 applyDetail 填 */
    full_url: null,
    width: null,
    height: null,
    page_url: `${BASE}/wallpaper/${item.pid}`,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: tagsOf(item.title, item.cat, item.type),
    title: String(item.title || '').trim(),
    asset_kind: 'preview_only',
    asset_ext: '.webp'
  }
}

/** 详情页解析：`large` 是原图档（另一 hash），`small` 与列表 thumb 同 hash */
function parseDetail(html) {
  const large = /https:\/\/imageai\.zzzmh\.cn\/wallpaper\/desktop\/view\/large\/([a-f0-9]+)\.webp/.exec(html || '')
  const small = /https:\/\/imageai\.zzzmh\.cn\/wallpaper\/desktop\/view\/small\/([a-f0-9]+)\.webp/.exec(html || '')
  const title = /<title[^>]*>([^<]+)<\/title>/.exec(html || '')
  // 详情页给出的「更高档」列表（都需 VIP，只用于向用户说明上限，不进 full_url）
  const vips = [...(html || '').matchAll(/class="t2">(\d+)\s*[×x]\s*(\d+)</g)].map((m) => `${m[1]}×${m[2]}`)
  return {
    largeUrl: large ? `${IMG}/wallpaper/desktop/view/large/${large[1]}.webp` : null,
    smallUrl: small ? `${IMG}/wallpaper/desktop/view/small/${small[1]}.webp` : null,
    largeHash: large ? large[1] : null,
    smallHash: small ? small[1] : null,
    title: title ? title[1].trim() : null,
    vipsTiers: [...new Set(vips)]
  }
}

module.exports = {
  id: 'zzzmh',
  name: '极简壁纸',
  needsReferer: true,
  refererOrigin: `${BASE}/`,
  minIntervalMs: 1200,
  baseUrl: BASE,
  assetKind: 'preview_only',
  assetExt: '.webp',
  supportsTagSearch: true,
  supportsPaging: true,
  /** 只认 offset：发 page= 会被静默忽略（实测返回第 1 页） */
  paging: 'offset',
  hasVariants: false,
  maxItems: PAGE_ITEMS,
  maxTierLabel: MAX_TIER_LABEL,
  buildUrl,
  tagsOf,
  parseDetail,
  looksLatinOnly,

  async search(q, host) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) return { posts: [], unsupportedTag: true }
    // 纯中文索引：全是 ASCII 的词必然 0 条。如实返回空，不让逐词交集做出假命中。
    if (tags.every(looksLatinOnly)) {
      return { posts: [], unsupportedTag: true, note: '该源只索引中文标题' }
    }

    const data = await host.fetchJson(buildUrl(q), { referer: this.refererOrigin })
    const items = Array.isArray(data?.items) ? data.items : []
    const posts = items.map(normalizeFromApi).filter(Boolean)

    // 详情页串行补 large（每次过限速闸门）。
    // 上限 5 条：实测 8 条要 19.4s —— 每条 ≈1.2s 闸门 + ≈1s 抓页面，
    // 会顶穿预算让整源被判超时（该源在这一次搜索里直接消失，ADR-0013 同款教训）。
    // 5 条 ≈ 11s，落在 18s 预算内；首屏经跨源交错后仍能看见该源。
    for (const p of posts.slice(0, 5)) {
      try {
        const html = await host.fetchText(p.page_url, { referer: this.refererOrigin })
        const d = parseDetail(html)
        if (d.largeUrl && d.largeUrl !== p.preview_url) {
          p.full_url = d.largeUrl
          // large 实测 1920×1200
          p.width = 1920
          p.height = 1200
        }
      } catch {
        /* 详情失败不算整批失败；该条保持 preview_only 且 full_url 为空 → 上层丢条 */
      }
    }
    let out = posts.filter((p) => !!p.preview_url && !!p.full_url && p.preview_url !== p.full_url)

    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = out.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (out.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      out = filtered
    }
    return { posts: out, total: data?.total ?? null, maxItems: PAGE_ITEMS }
  },

  async detail(postId, host) {
    const pid = String(postId)
    const html = await host.fetchText(`${BASE}/wallpaper/${encodeURIComponent(pid)}`, {
      source: this.id,
      referer: this.refererOrigin
    })
    const d = parseDetail(html)
    if (!d.largeUrl) throw new Error('post not found')
    return {
      source: 'zzzmh',
      source_id: pid,
      preview_url: d.smallUrl || d.largeUrl,
      full_url: d.largeUrl,
      width: 1920,
      height: 1200,
      page_url: `${BASE}/wallpaper/${pid}`,
      uploader: null,
      uploader_name: null,
      uploader_avatar: null,
      is_video: 0,
      preview_frame: null,
      created_at: null,
      tags: tagsOf(d.title || ''),
      title: d.title,
      asset_kind: 'preview_only',
      asset_ext: '.webp'
    }
  },

  async authorWorks() {
    return { posts: [] }
  }
}
