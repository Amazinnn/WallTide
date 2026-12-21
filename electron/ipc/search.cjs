/* ipc/search.cjs — 搜索域：多源并发、单源隔离、单源超时、限速闸门
 *
 * 多关键词语义 = AND：
 *  · 原生支持 tag 搜索的源（wallhaven/konachan/animepictures 等）：整组 tags 一次下发，由源站做 AND；
 *  · 不支持多词的源（bing/lw4free/moewalls 等）：对每个关键词各搜一次，再按条目身份取交集。
 *    交集为空就是空（严格语义），不做 OR 放宽。
 */

/**
 * 每源的软超时预算从插件清单的 `timeoutMs` 读（ADR-0016）。
 * 核心不再持有源名：加一个源不必改这里。
 *
 * 历史背景（保留以解释为什么预算普遍偏大）：10 个源并发时，各自的 minIntervalMs
 * 闸门排队 + 代理带宽共享会把总耗时推高，9s 的默认预算会把慢源判成超时。
 */
const DEFAULT_TIMEOUT = 9000

function timeoutFor(adapterOrId, registry) {
  const a = typeof adapterOrId === 'string' ? registry?.get(adapterOrId) : adapterOrId
  const n = Number(a?.timeoutMs)
  return n > 0 ? n : DEFAULT_TIMEOUT
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_r, reject) => setTimeout(() => reject(new Error(`源响应超时（${Math.round(ms / 1000)}s）`)), ms))
  ])
}

const postKey = (p) => `${p.source}:${p.source_id}`

/**
 * 给条目补上「资产类型」事实（ADR-0007）：由适配器声明，不让渲染层靠猜。
 * 同时按 full_url 的实际扩展名写 asset_ext，供下载命名使用。
 *
 * ADR-0013 追加：透传多分辨率档 `variants` 与详情大图 `detail_preview_url`，
 * 并做一次「档位不重复」的净化——同一分辨率出现两次会让详情面板出现两个
 * 一模一样的选项，用户选了也不知道差别。
 */
function withAssetFacts(adapter, posts) {
  const kind = adapter?.assetKind || 'preview_only'
  const probeUnsupported = !!adapter?.probeUnsupported
  return (posts || []).map((p) => {
    const variants = sanitizeVariants(p.variants)
    return {
      ...p,
      asset_kind: p.asset_kind || kind,
      asset_ext: p.asset_ext || extOf(p.full_url || p.preview_url) || null,
      // 适配器能直接给出原图字节数时（yande.re 的 file_size、e-shuushuu 的 filesize），
      // 一路带上去，卡片就不必再发一次 HEAD 探测（ADR-0009）
      asset_bytes: typeof p.asset_bytes === 'number' ? p.asset_bytes : null,
      // 该源的程序化探测不可用时，让渲染层直接跳过 probeSize（ADR-0011）
      probe_unsupported: probeUnsupported ? 1 : 0,
      // 多档（ADR-0013）：单档/无档条目不带该字段，保证既有条目零变化
      ...(variants.length ? { variants } : {}),
      detail_preview_url: p.detail_preview_url || null
    }
  })
}

/** 档位净化：按分辨率去重、字段不全的丢弃；只有 ≥1 档时才保留（单档等于没分档） */
function sanitizeVariants(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Map()
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue
    const url = typeof v.url === 'string' ? v.url : null
    const w = Number(v.width)
    const h = Number(v.height)
    if (!url || !(w > 0) || !(h > 0)) continue
    const key = `${w}x${h}`
    if (seen.has(key)) continue
    seen.set(key, {
      label: v.label || `${w}×${h}`,
      width: w,
      height: h,
      url,
      ext: v.ext || extOf(url) || '.jpg',
      ...(typeof v.bytes === 'number' ? { bytes: v.bytes } : {})
    })
  }
  return [...seen.values()]
}

/** 结果项附能力边界（ADR-0013 / ADR-0014）：无分档的源据此不显示档位区 */
function capsOf(adapter) {
  if (!adapter) return null
  return {
    supportsTagSearch: adapter.supportsTagSearch !== false,
    supportsPaging: adapter.supportsPaging !== false,
    paging: adapter.paging || (adapter.supportsPaging === false ? 'none' : 'page'),
    maxItems: typeof adapter.maxItems === 'number' ? adapter.maxItems : null,
    hasVariants: !!adapter.hasVariants
  }
}

function extOf(url) {
  if (!url) return null
  const m = /\.(jpg|jpeg|png|webp|avif|gif|mp4|webm|mov)$/i.exec(String(url).split('?')[0])
  return m ? '.' + m[1].toLowerCase() : null
}

/** 单个源、单个查询的执行（含超时与入库） */
async function runOne(adapter, query, db, budget) {
  const r = await withTimeout(adapter.search(query), budget)
  const posts = withAssetFacts(adapter, r.posts)
  upsertPosts(db, posts)
  return { ...r, posts }
}

async function searchSources(registry, db, payload) {
  const { query, sources } = payload // query: UnifiedQuery, sources: string[]
  const enabled = sources.length ? sources : [...registry.keys()]

  const results = await Promise.all(
    enabled.map(async (id) => {
      const a = registry.get(id)
      if (!a) return { source: id, ok: false, error: '未注册的源' }
      const caps = capsOf(a)

      const budget = timeoutFor(a)
      const tags = (query.tags || []).filter(Boolean)

      // 单关键词（或该源不支持 tag 搜索）：一次请求即可
      const nativeMulti = a.supportsTagSearch !== false
      if (tags.length <= 1 || nativeMulti) {
        try {
          const r = await runOne(a, query, db, budget)
          return {
            source: id,
            ok: true,
            posts: r.posts || [],
            unsupportedTag: r.unsupportedTag,
            unsupportedAtleast: r.unsupportedAtleast,
            caps,
            gate: db.__gate?.state()?.[id]
          }
        } catch (e) {
          return { source: id, ok: false, error: e.message || String(e), rateLimited: !!e.rateLimited, caps }
        }
      }

      // 多关键词 + 该源不支持多词：逐词各搜一次，取交集（严格 AND，空即空）
      try {
        const perTag = await Promise.all(
          tags.map((tag) => runOne(a, { ...query, tags: [tag], page: query.page }, db, budget))
        )
        // 交集：出现在每个关键词结果里的条目
        const maps = perTag.map((r) => new Map((r.posts || []).map((p) => [postKey(p), p])))
        const [first, ...rest] = maps
        const intersect = [...first.keys()]
          .filter((k) => rest.every((m) => m.has(k)))
          .map((k) => first.get(k))
        return { source: id, ok: true, posts: intersect, intersected: true, caps, gate: db.__gate?.state()?.[id] }
      } catch (e) {
        return { source: id, ok: false, error: e.message || String(e), rateLimited: !!e.rateLimited, caps }
      }
    })
  )
  return results
}

function upsertPosts(db, posts) {
  const stmt = db.prepare(`
    INSERT INTO posts (source, source_id, preview_url, full_url, width, height, page_url, uploader, uploader_name, is_video, preview_frame, created_at, fetched_at)
    VALUES (@source, @source_id, @preview_url, @full_url, @width, @height, @page_url, @uploader, @uploader_name, @is_video, @preview_frame, @created_at, @fetched_at)
    ON CONFLICT(source, source_id) DO UPDATE SET
      preview_url=excluded.preview_url, full_url=excluded.full_url, width=excluded.width, height=excluded.height,
      page_url=excluded.page_url, uploader=excluded.uploader, uploader_name=excluded.uploader_name,
      is_video=excluded.is_video, preview_frame=excluded.preview_frame, created_at=excluded.created_at
  `)
  const tagStmt = db.prepare(`INSERT OR IGNORE INTO post_tags (source, source_id, tag) VALUES (?, ?, ?)`)
  const now = Math.floor(Date.now() / 1000)
  db.transaction((rows) => {
    for (const p of rows) {
      stmt.run({
        source: p.source,
        source_id: p.source_id,
        preview_url: p.preview_url,
        full_url: p.full_url,
        width: p.width,
        height: p.height,
        page_url: p.page_url,
        uploader: p.uploader,
        uploader_name: p.uploader_name,
        is_video: p.is_video,
        preview_frame: p.preview_frame,
        created_at: p.created_at,
        fetched_at: now
      })
      for (const t of p.tags || []) tagStmt.run(p.source, p.source_id, t)
    }
  })(posts)
}

module.exports = { searchSources, upsertPosts, withAssetFacts, sanitizeVariants, capsOf, timeoutFor, DEFAULT_TIMEOUT }
