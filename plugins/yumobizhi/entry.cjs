/* yumobizhi.cjs — 雨墨壁纸 www.yumobizhi.top（同 qiyubizhi 站群后台，**有真翻页**）
 *
 * 实测（2026-11-30，取证细节见 ADR-0014）：
 *  · 直连 200（0.9~1.4s）。与 qiyubizhi **同一套站群后台**：`data-img-info` 字段完全一致
 *    （`id/title/link/url/largeUrl/downloadUrl/alt/user/stats/tags/ratio`），
 *    只是 CDN 不同（`img.bztu.cc` vs `img.baizeku.cn`）。
 *  · 检索：`/?s=<kw>` 生效。区分度实测：`space`(24) vs `风景`(24) → **交集 0**；
 *    `space` vs `星空`(22) 交集 0；`风景` vs `星空` 交集 0。
 *  · **有真翻页**：`/page/2/?s=space` 返回 24 条，与第 1 页**交集 0** → `paging: 'page'`。
 *    （同一句判断在 qiyubizhi 上是无效的 —— 那就是「两个站看起来一样、翻页能力不同」的实例。）
 *  · 缩略与原图：`thumb/<path>/<slug>_400x711.webp`（750×422 / 13KB）↔
 *    `pic/<path>/<slug>.webp`（**3840×2160 / 137,612B**）。注意原图**不带 `_400x711` 后缀**。
 *  · 与 qiyubizhi 内容不重叠（同关键词 slug **交集 0**）→ 两站都要接，不是重复源。
 */
const BASE = 'https://www.yumobizhi.top'

/** 与 qiyubizhi 同款解析（字段一致）：HTML 实体 + JSON 双层转义 */
function parseImgInfo(html) {
  const out = []
  const re = /data-img-info='([^']+)'/g
  let m
  let sawAny = false
  while ((m = re.exec(html || ''))) {
    sawAny = true
    const raw = m[1]
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
    try {
      const o = JSON.parse(raw)
      if (o && o.id) out.push(o)
    } catch {
      /* 单条坏数据跳过 */
    }
  }
  return { sawAny, items: out }
}

function tagsOf(item) {
  const out = []
  const push = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    if (!t || t.length > 20 || /^[\p{P}\p{S}]+$/u.test(t)) return
    if (!out.includes(t)) out.push(t)
  }
  if (Array.isArray(item?.tags)) for (const t of item.tags) push(typeof t === 'string' ? t : t?.name)
  for (const seg of String(item?.title || '').split(/[\s，,。.·、:：;；!！?？\-—_/()（）【】"'“”]+/)) push(seg)
  return out.slice(0, 10)
}

/**
 * 缩略图（`thumb/<path>/<slug>_400x711.webp`）→ 原图（`pic/<path>/<slug>.webp`）。
 * 两步：换目录 + **去掉 `_400xNNN` 后缀**（实测原图不带该后缀）。
 */
function toOriginal(thumbUrl) {
  if (!thumbUrl) return null
  if (!thumbUrl.includes('/photo/thumb/')) return null
  return thumbUrl.replace('/photo/thumb/', '/photo/pic/').replace(/_\d+x\d+(\.\w+)$/, '$1')
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  const page = Math.max(1, Number(q.page) || 1)
  const base = kw ? `${BASE}/?s=${encodeURIComponent(kw)}` : `${BASE}/`
  if (page <= 1) return base
  // 真翻页形态：/page/<n>/?s=<kw>
  return kw ? `${BASE}/page/${page}/?s=${encodeURIComponent(kw)}` : `${BASE}/page/${page}/`
}

function normalize(item) {
  const preview = item.url || null
  const full = item.largeUrl || toOriginal(preview)
  if (!preview || !full || preview === full) return null
  const id = String(item.id)
  return {
    source: 'yumobizhi',
    source_id: id,
    preview_url: preview,
    full_url: full,
    // 原图实测 3840×2160（站方不给尺寸字段）
    width: 3840,
    height: 2160,
    page_url: item.link || `${BASE}/${id}/`,
    uploader: item.user?.name || null,
    uploader_name: item.user?.name || null,
    uploader_avatar: item.user?.avatar || null,
    is_video: 0,
    preview_frame: null,
    created_at: null,
    tags: tagsOf(item),
    title: String(item.title || '').trim(),
    asset_kind: 'original',
    asset_ext: '.webp'
  }
}

module.exports = {
  id: 'yumobizhi',
  name: '雨墨壁纸',
  needsReferer: false,
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.webp',
  supportsTagSearch: true,
  supportsPaging: true,
  /** `/page/<n>/?s=` 实测真翻页（p1 vs p2 交集 0） */
  paging: 'page',
  hasVariants: false,
  maxItems: null,
  buildUrl,
  parseImgInfo,
  tagsOf,
  toOriginal,

  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) return { posts: [], unsupportedTag: true }

    const html = await net.fetchText(buildUrl(q), { source: this.id })
    const { sawAny, items } = parseImgInfo(html)
    // 站方的「无结果」页也没有 data-img-info（实测 ?s=hatsune_miku 返回 39KB 的
    // 「抱歉，没有找到匹配的内容」）。这不是改版，必须返回空而不是抛错，
    // 否则多关键词逐词交集时整源会被判失败、左栏每次都亮红点。
    if (!sawAny && /没有找到|暂无内容|no results found|nothing found/i.test(html)) {
      return { posts: [], maxItems: 0 }
    }
    if (!sawAny) throw new Error('页面里没有 data-img-info 数据块（站方可能已改版）')
    if (!items.length) throw new Error('data-img-info 解析失败（0 条可用）')

    let posts = items.map(normalize).filter(Boolean)
    if (q.atleast) {
      const [w, h] = q.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: items.length }
  },

  async detail(postId, net) {
    throw new Error('雨墨壁纸的条目需从搜索结果进入（详情地址含站点内部 slug，无法仅由 id 还原）')
  },

  async authorWorks() {
    return { posts: [] }
  }
}
