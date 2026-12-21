/* qiyubizhi.cjs — 奇遇壁纸 www.qiyubizhi.top（页面内嵌 data-img-info JSON，无翻页）
 *
 * 实测（2026-11-30，取证细节见 ADR-0014）：
 *  · 直连 200（0.9~1.5s）。条目数据**不是**用正则从 HTML 结构里刮的，而是页面内嵌：
 *      <div class="image-item" data-img-info='{"id":46439,"title":"…","link":"…","url":"…","largeUrl":"…"}'>
 *    JSON 用 HTML 实体（`&quot;`）转义、内部字符串还有 `\uXXXX` —— 两层都要处理。
 *    优先用 JSON 而不是正则：上一批踩过「正则跨卡片抓到隔壁的图」（ADR-0013 教训 1）。
 *  · 检索：`/?s=<kw>` 生效，中英文都能命中一部分。
 *    区分度实测：`city`(24) vs `space`(14) → **交集 0**。
 *  · **无翻页**：`page=2` 返回与第 1 页**完全相同**的条目；`paged=2` / `/page/2/?s=` 均 404；
 *    `offset` / `start` 同样无效 → 声明 `paging: 'none'`，第 2 批直接返回空。
 *  · 缩略与原图：`bthumb/<slug>.webp`（750×422 / 9.8KB）↔ `photo/<slug>.webp`
 *    （**3840×2160 / 52,840B**）。`big/` `1600/` `无目录` 全 404 —— 只有这两档。
 *  · 可编程最大档就到 3840×2160 → `asset_kind = 'original'`（不像 zzzmh 那样被 VIP 卡住）。
 *  · 与既有 `4kwallpapertop` 同用 img.baizeku.cn 图床，但同关键词 **slug 交集 0/14** → 独立库存。
 */
const BASE = 'https://www.qiyubizhi.top'

/**
 * 解析页面内嵌的 `data-img-info` JSON 块。
 *
 * 两层转义都要处理：HTML 实体（`&quot;` / `&amp;` / `&#039;`）+ JSON 内的 `\uXXXX`
 * （后者交给 JSON.parse 自己解）。
 *
 * 解析失败返回 null 让调用方明确报错 —— **绝不静默返回空条目**（那会让该源在搜索里
 * 悄悄消失，看起来像「这个源从来没结果」）。
 */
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
      /* 单条坏数据跳过；整体是否失败由 sawAny 与 out.length 一起判 */
    }
  }
  return { sawAny, items: out }
}

/**
 * 从中文标题切标签。中文站没有 tag 字段；MUST NOT 编造英文 tag。
 * 站方 JSON 里另有 `tags` 数组（有时为空），有就用，没有就从标题切。
 */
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

/** 缩略图（`bthumb/`）→ 原图（`photo/`）：实测同 slug 换目录 */
function toOriginal(thumbUrl) {
  if (!thumbUrl) return null
  if (thumbUrl.includes('/bthumb/')) return thumbUrl.replace('/bthumb/', '/photo/')
  return null
}

function buildUrl(q) {
  const kw = (q.tags || []).filter(Boolean).join(' ').trim()
  return kw ? `${BASE}/?s=${encodeURIComponent(kw)}` : `${BASE}/`
}

function normalize(item) {
  const preview = item.url || null
  const full = item.largeUrl || toOriginal(preview)
  if (!preview || !full || preview === full) return null
  const id = String(item.id)
  return {
    source: 'qiyubizhi',
    source_id: id,
    preview_url: preview,
    full_url: full,
    // 原图实测 3840×2160；源站不给尺寸字段，按实测值写（ratio 字段只有宽高比）
    width: 3840,
    height: 2160,
    page_url: item.link || `${BASE}/artist/${id}/`,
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
  id: 'qiyubizhi',
  name: '奇遇壁纸',
  needsReferer: false,
  minIntervalMs: 1500,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.webp',
  supportsTagSearch: true,
  supportsPaging: false,
  /** 四种翻页形态实测全无效（page=2 同第 1 页、paged=2 与 /page/2/ 都 404） */
  paging: 'none',
  hasVariants: false,
  maxItems: null,
  buildUrl,
  parseImgInfo,
  tagsOf,
  toOriginal,

  async search(q, net) {
    const tags = (q.tags || []).filter(Boolean)
    if (!tags.length) return { posts: [], unsupportedTag: true }
    // 无翻页：第 2 批及以后直接返回空（假装能翻会让推荐流反复拿到同一批图）
    if (Number(q.page) > 1) return { posts: [], maxItems: 0 }

    const html = await net.fetchText(buildUrl(q), { source: this.id })
    const { sawAny, items } = parseImgInfo(html)
    // 站方的「无结果」页也没有 data-img-info（实测 ?s=hatsune_miku 返回 39KB 的
    // 「抱歉，没有找到匹配的内容」）。这不是改版，必须返回空而不是抛错，
    // 否则多关键词逐词交集时整源会被判失败、左栏每次都亮红点。
    if (!sawAny && /没有找到|暂无内容|no results found|nothing found/i.test(html)) {
      return { posts: [], maxItems: 0 }
    }
    if (!sawAny) throw new Error('页面里没有 data-img-info 数据块（站方可能已改版）')
    if (!items.length) {
      // 有数据块但一条都没解析出来 —— 明确失败，不静默当「搜不到」
      throw new Error('data-img-info 解析失败（0 条可用）')
    }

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
    // slug/id 反推不出详情页地址（站点用 /artist/<id>/）；详情走搜索链路
    throw new Error(`奇遇壁纸的条目需从搜索结果进入（详情地址含站点内部 slug，无法仅由 id 还原）`)
  },

  async authorWorks() {
    return { posts: [] }
  }
}
