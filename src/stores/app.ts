/** 主 store：视图态、搜索、网格、选中/详情/灯箱、收藏、下载 */
import { defineStore } from 'pinia'
import { ref, computed, shallowRef, watch } from 'vue'
import { api } from '@/lib/ipc'
import { parseQuery } from '@/lib/query'
import { expandTerms, greedyTokenize, canonicalOf } from '@/lib/alias'
import { mergeResults, interleaveBySource } from '@/lib/merge'
import { imageToPng } from '@/lib/image'
import { planDownload, pickVariantForQuality, needsVariantLookup } from '@/lib/download-plan'
import { addRange, idOf, rangeIdsInOrder, toggleSelected } from '@/lib/selection'
import type { MergedPost, NormalizedPost, PostVariant, SourceResult, DownloadTask, FollowEntry, RevealedWallpaper } from '@/types'
import { useSettingsStore } from './settings'
import { nextBatch, deepDiveStart } from '@/services/recommendation'

export type ViewMode = 'feed' | 'search' | 'favorites' | 'follows' | 'downloads' | 'wallpaper'

export const useAppStore = defineStore('app', () => {
  const settings = useSettingsStore()
  const allSourcesPaused = computed(() => settings.pausedSources.size > 0 && !settings.enabledSources.length)

  // ---- 视图与导航 ----
  const view = ref<ViewMode>('feed')
  const queryInput = ref('')
  const searching = ref(false)
  const loadingMore = ref(false)
  const page = ref(0)
  const searchGeneration = ref(0)
  const results = ref<SourceResult[]>([])
  const merged = ref<MergedPost[]>([])
  const searchRevealed = ref<RevealedWallpaper[]>([])
  const exhaustedSources = ref(new Set<string>())
  const searchHasMore = computed(() => settings.enabledSources.some((id) => !exhaustedSources.value.has(id)))
  const aliasChips = ref<Array<{ input: string; aliases: string[] }>>([])
  const leftPinned = ref(false)
  const leftHover = ref(false)

  // ---- 选中/详情/灯箱 ----
  const selectedId = ref<string | null>(null)
  const detail = ref<NormalizedPost | null>(null)
  const detailLoading = ref(false)
  const detailImageLoading = ref(false)
  const lightbox = ref<{ open: boolean; index: number }>({ open: false, index: 0 })
  const lightboxPosts = shallowRef<NormalizedPost[]>([])

  // ---- 收藏/关注/下载 ----
  const favoriteIds = ref<Set<string>>(new Set())
  const favoriteEditorPost = shallowRef<NormalizedPost | null>(null)
  const folders = ref<Array<{ name: string; count: number; sortOrder: number; cover: string | null }>>([])
  /** 当前打开的收藏夹；null = 停在收藏夹列表（卡片网格）页 */
  const activeFolder = ref<string | null>(null)
  const favoriteItems = ref<Array<{ id: string; folder: string; added_at: number; post: NormalizedPost }>>([])
  const follows = ref<FollowEntry[]>([])
  const followPosts = ref<NormalizedPost[]>([])
  const followUnread = ref(0)
  const downloads = ref<DownloadTask[]>([])

  /** 当前选中条目：在「搜索/收藏/关注/推荐」所有可见列表里查找，
   *  否则推荐页（feedPosts）单击后右栏会空着。 */
  const selected = computed<MergedPost | (NormalizedPost & { aliasHits: number; queryTags: string[] }) | null>(() => {
    if (!selectedId.value) return null
    const hit = merged.value.find((p) => `${p.source}:${p.source_id}` === selectedId.value)
    if (hit) return hit
    const inFeed = feedPosts.value.find((p) => `${p.source}:${p.source_id}` === selectedId.value)
    if (inFeed) return { ...inFeed, aliasHits: 0, queryTags: inFeed.tags }
    const inFollow = followPosts.value.find((p) => `${p.source}:${p.source_id}` === selectedId.value)
    if (inFollow) return { ...inFollow, aliasHits: 0, queryTags: inFollow.tags }
    const inFav = favoriteItems.value
      .map((f) => f.post)
      .find((p) => `${p.source}:${p.source_id}` === selectedId.value)
    if (inFav) return { ...inFav, aliasHits: 0, queryTags: inFav.tags }
    return null
  })

  const postId = (p: NormalizedPost) => `${p.source}:${p.source_id}`

  // ---- 搜索 ----
  let searchRequest = 0
  const seenSourcePosts = new Set<string>()

  function loadMoreSearch() {
    if (view.value !== 'search' || searching.value || loadingMore.value || !searchHasMore.value || searchError.value) return
    return runSearch(queryInput.value, page.value + 1)
  }

  async function runSearch(input?: string, nextPage = 1) {
    if (nextPage > 1 && (searching.value || loadingMore.value)) return
    const request = ++searchRequest
    const raw = input ?? queryInput.value
    searchError.value = ''
    const q = parseQuery(raw)
    q.rating = q.rating === 'safe' && raw.trim() === '' ? settings.defaultRating : q.rating
    const terms = expandTerms(q.tags)
    aliasChips.value = terms.filter((t) => t.canonical).map((t) => ({ input: t.input, aliases: t.aliases }))
    searching.value = nextPage === 1
    loadingMore.value = nextPage > 1
    if (nextPage === 1) {
      queryInput.value = raw
      page.value = 0
      searchGeneration.value++
      view.value = 'search'
      clearSelected()
      clearSelection()
      merged.value = []
      searchRevealed.value = []
      results.value = []
      exhaustedSources.value.clear()
      seenSourcePosts.clear()
    }
    try {
      await settings.loadSources()
      // 多关键词 = AND：整组 tag 一次性下发，由各源原生 AND 语义处理；
      // 别名扩展只用于加权排序与本地过滤，绝不能把 tag 拆成多次单关键词请求（那会变成 OR）。
      const aliasSets: string[][] = []
      for (const t of terms) {
        const group = t.canonical ? [t.canonical, ...t.aliases] : [t.input]
        aliasSets.push(group)
      }
      // 主语（送源站查询）：每个别名组取第一个写法
      const primaryTags = aliasSets.map((g) => g[0])
      if (request !== searchRequest || view.value !== 'search') return
      const sources = settings.enabledSources.filter((id) => !exhaustedSources.value.has(id))
      if (!sources.length) return
      const versions = settings.currentSourceVersions(sources)
      const rs = await api().search({ query: { ...q, page: nextPage, tags: primaryTags }, sources })
      if (request !== searchRequest || view.value !== 'search') return
      const allResults = rs.filter((r) => settings.isCurrentSource(r.source, versions))
      recordSourceErrors(allResults)
      const bySource = new Map(results.value.map((r) => [r.source, r]))
      for (const result of allResults) {
        const ids = result.ok ? result.posts.map(idOf) : []
        if (result.caps?.supportsPaging === false || ids.every((id) => seenSourcePosts.has(id))) {
          exhaustedSources.value.add(result.source)
        }
        for (const id of ids) seenSourcePosts.add(id)
        bySource.set(result.source, result)
      }
      const seen = new Set(merged.value.map(idOf))
      const posts = interleaveBySource(mergeResults(allResults, aliasSets, primaryTags, terms.map((t) => t.aliases)))
      merged.value.push(...posts.filter((post) => !seen.has(idOf(post))))
      results.value = [...bySource.values()]
      if (allResults.length) page.value = nextPage
    } catch (e) {
      if (request === searchRequest) searchError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (request === searchRequest) {
        searching.value = false
        loadingMore.value = false
      }
    }
  }

  // ---- 详情 ----
  let detailRequest = 0
  async function openDetail(post: NormalizedPost) {
    const request = ++detailRequest
    const id = postId(post)
    selectedId.value = id
    detail.value = null
    detailLoading.value = true
    try {
      const d = await api().detail(post.source, post.source_id)
      if (request !== detailRequest) return
      // 详情接口可能缺字段（如 AnimePictures 无标签/作者）：用列表数据兜底合并
      detail.value = {
        ...post,
        ...d,
        source: post.source,
        source_id: post.source_id,
        tags: d.tags && d.tags.length ? d.tags : post.tags,
        uploader: d.uploader || post.uploader,
        uploader_name: d.uploader_name || post.uploader_name
      }
    } catch {
      if (request === detailRequest) detail.value = post
    } finally {
      if (request === detailRequest) detailLoading.value = false
    }
  }

  /** 收起详情：清选中态与详情缓存（详情缓存不留在内存里，下次打开重新取） */
  function clearSelection() {
    detailRequest++
    selectedId.value = null
    detail.value = null
    detailLoading.value = false
  }

  /**
   * 网格单击的统一入口：
   *  · 无选中          → 打开
   *  · 点的是当前选中项 → 收起
   *  · 点的是另一条目   → 直接切换（不经过收起再打开的中间态）
   */
  async function toggleDetail(post: NormalizedPost) {
    const id = postId(post)
    if (selectedId.value === id) {
      clearSelection()
      return
    }
    await openDetail(post)
  }

  function openLightbox(post: NormalizedPost) {
    const posts = [...visiblePosts()]
    const index = posts.findIndex((item) => postId(item) === postId(post))
    if (index >= 0) posts[index] = post
    lightboxPosts.value = index >= 0 ? posts : [post]
    lightbox.value = { open: true, index: Math.max(0, index) }
  }
  function closeLightbox() {
    lightbox.value.open = false
    lightboxPosts.value = []
  }
  function lightboxStep(delta: number) {
    const n = lightboxPosts.value.length
    if (!n) return
    lightbox.value.index = (lightbox.value.index + delta + n) % n
  }

  // ---- 收藏 ----
  async function refreshFolders() {
    folders.value = await api().folders()
    // 当前选中的夹若已被删除/改名消失，退回夹列表页而不是停在一个不存在的夹上
    if (activeFolder.value && !folders.value.some((f) => f.name === activeFolder.value)) {
      activeFolder.value = null
    }
  }
  async function refreshFavorites(folder?: string | null) {
    const items = folder ? await api().favorites(folder) : []
    if ((folder ?? null) === activeFolder.value) favoriteItems.value = items
  }

  let favoriteIdsRequest = 0
  async function refreshFavoriteIds() {
    const request = ++favoriteIdsRequest
    const ids = await api().favoriteIds()
    if (request === favoriteIdsRequest) favoriteIds.value = new Set(ids)
  }

  /** 进入某个收藏夹（null = 回到夹列表页） */
  async function openFolder(name: string | null) {
    activeFolder.value = name
    await refreshFavorites(name)
  }

  async function createFolder(name: string) {
    const r = await api().createFolder(name)
    await refreshFolders()
    return r
  }

  async function renameFolder(from: string, to: string) {
    const r = await api().renameFolder(from, to)
    // 改的正是当前打开的夹 → 跟着改名；被合并掉 → 跳到目标夹
    if (activeFolder.value === from) activeFolder.value = r.ok ? (r.name ?? null) : null
    await refreshFolders()
    await Promise.all([refreshFavorites(activeFolder.value), refreshFavoriteIds()])
    return r
  }

  async function reorderFolders(names: string[]) {
    await api().reorderFolders(names)
    await refreshFolders()
  }

  async function deleteFolder(folder: string, mode: 'move-to-default' | 'delete-all') {
    await api().deleteFolder(folder, mode)
    if (activeFolder.value === folder) activeFolder.value = null
    await refreshFolders()
    await Promise.all([refreshFavorites(activeFolder.value), refreshFavoriteIds()])
  }

  async function saveFavoriteFolders(post: NormalizedPost, chosen: string[]) {
    const id = postId(post)
    const result = await api().setFavoriteFolders({ source: post.source, source_id: post.source_id }, chosen)
    if (!result.ok) return result

    favoriteIdsRequest++
    if (chosen.length) favoriteIds.value.add(id)
    else favoriteIds.value.delete(id)
    const folder = activeFolder.value
    if (view.value === 'favorites' && folder && !chosen.includes(folder)) {
      if (selectedId.value === id) clearSelection()
      selectedIds.value.delete(id)
    }
    try {
      await Promise.all([refreshFolders(), refreshFavorites(folder), refreshFavoriteIds()])
    } catch {
      appError.value = '收藏已保存，列表刷新失败'
    }
    return result
  }

  // ---- 关注 ----
  async function refreshFollows() {
    follows.value = await api().follows()
  }
  async function toggleFollow(source: string, uploader: string, display?: string) {
    const found = follows.value.find((f) => f.source === source && f.uploader === uploader)
    if (found) await api().unfollow({ source, uploader })
    else await api().follow({ source, uploader, display })
    await refreshFollows()
  }
  async function loadFollowPosts() {
    followPosts.value = []
    for (const f of follows.value) {
      try {
        const r = await api().authorWorks(f.source, f.uploader, 1)
        recordSourceErrors([r])
        followPosts.value.push(...(r.ok ? r.posts : []))
      } catch {
        /* 单源失败静默 */
      }
    }
  }

  // ---- 批量选择（ADR-0023） ----
  /**
   * 要批量入队的一组条目。与 `selectedId`（详情面板显示哪一条）是**两件事**：
   * 后者决定右栏，前者只喂下载队列。空集合 = 普通浏览态。
   */
  const selectedIds = ref<Set<string>>(new Set())
  /** Shift 区间选择的锚点（上次 Ctrl/Shift 单击的那条） */
  const selectAnchorId = ref<string | null>(null)
  /**
   * 按需补档的会话内缓存（ADR-0022）：`源:id -> variants`。
   * 列表阶段拿不到真档位的源（pixiv 列表 0 档、wallpaperscraft/wallpaperswide 尾部单档）
   * 在这里缓存一次详情结果，之后同一会话内不再重复打。
   */
  const resolvedVariants = ref<Record<string, PostVariant[]>>({})

  /** 当前视图的可见顺序（批量区间选择按它取段，与用户看到的排列一致） */
  function visiblePosts(): NormalizedPost[] {
    if (view.value === 'favorites') return favoriteItems.value.map((f) => f.post)
    if (view.value === 'follows') return followPosts.value
    const feed = view.value === 'feed'
    const byId = new Map((feed ? feedPosts.value : merged.value).map((p) => [idOf(p), p]))
    return (feed ? feedRevealed.value : searchRevealed.value).flatMap(({ id }) => {
      const post = byId.get(id)
      return post ? [post] : []
    })
  }

  /** 当前视图里被选中的条目，按可见顺序返回（批量入队用） */
  function selectedPosts(): NormalizedPost[] {
    return visiblePosts().filter((p) => selectedIds.value.has(idOf(p)))
  }

  function toggleSelect(post: NormalizedPost, opts?: { shift?: boolean }) {
    const id = idOf(post)
    if (opts?.shift) {
      const range = rangeIdsInOrder(visiblePosts().map(idOf), selectAnchorId.value, id)
      // 锚点丢失（换了视图/列表刷新过）时退化成单条反选，不要选错一片
      selectedIds.value = range.length ? addRange(selectedIds.value, range) : toggleSelected(selectedIds.value, id)
    } else {
      selectedIds.value = toggleSelected(selectedIds.value, id)
    }
    selectAnchorId.value = id
  }

  function clearSelected() {
    selectedIds.value = new Set()
    selectAnchorId.value = null
  }

  /** 该条目此刻会下哪一档（只读、不发请求）；供悬停气泡展示实际分辨率 */
  function previewVariantOf(post: NormalizedPost): PostVariant | null {
    const variants = post.variants ?? resolvedVariants.value[postId(post)]
    return pickVariantForQuality(variants, settings.downloadQuality)
  }

  /**
   * 按需补档：把该条目在详情阶段才产出的档位取回来并缓存。
   * 失败不抛 —— 回落成空档位，调用方按 full_url 下（ADR-0022）。
   */
  async function resolveVariants(post: NormalizedPost): Promise<PostVariant[]> {
    const key = postId(post)
    if (post.variants && post.variants.length > 1) return post.variants
    if (resolvedVariants.value[key]) return resolvedVariants.value[key]
    try {
      const d = await api().detail(post.source, post.source_id)
      const v = Array.isArray(d?.variants) ? d.variants : []
      resolvedVariants.value = { ...resolvedVariants.value, [key]: v }
      return v
    } catch {
      // 详情取不回来就记空数组，避免同一会话里反复打同一条
      resolvedVariants.value = { ...resolvedVariants.value, [key]: [] }
      return []
    }
  }

  /** 解析出本条目的目标档；「最高」与「无可用档」都返回 null（= 下 full_url） */
  async function variantFor(post: NormalizedPost): Promise<PostVariant | null> {
    const target = settings.downloadQuality
    const held = post.variants ?? resolvedVariants.value[postId(post)]
    if (!needsVariantLookup(held, target, settings.sourceHasVariants(post.source))) {
      return pickVariantForQuality(held, target)
    }
    const fetched = await resolveVariants(post)
    return pickVariantForQuality(fetched, target)
  }

  // ---- 下载 ----
  /**
   * 下载入口（ADR-0007 / ADR-0008 / ADR-0022）。
   *
   * 档位怎么定：**所有下载入口共用一套解析** —— 读全局「下载质量」设置，
   * 需要时按需补一次详情拿真档位，再 `pickVariantForQuality` 折算成具体档。
   * 「最高」与「无可用档」都得到 null，此时 `planDownload` 走 full_url（零行为变化）。
   *
   * 之后走哪条路由仍由 `planDownload()` 统一判定：
   *  · session  —— 该源原图被反爬按 TLS 指纹拦，需经浏览器会话取字节；
   *  · stream   —— 既有 Node 流式下载（有续传与进度）；
   *  · convertToPng —— AVIF 在渲染层转 PNG 后落盘。
   * 任何一条失败都必须留下可读原因。
   */
  async function download(post: NormalizedPost, _legacyVariant?: PostVariant | null) {
    const variant = await variantFor(post)
    const sourceNeedsSession = !!post.needs_session
    const plan = planDownload(post, sourceNeedsSession, variant)

    if (plan.route === 'stream' && !plan.convertToPng) {
      // 最常规的路径：交给主进程流式下载（保留续传/进度）
      await api().download(post, plan.variant)
      downloads.value = await api().downloads()
      return
    }

    try {
      if (!plan.url) throw new Error('该条目没有可下载的地址')
      const fetched = await api().downloadFetchBytes(plan.url, post.source)
      if (!fetched.ok || !fetched.bytes) throw new Error(fetched.error || '取回资源失败')

      let bytes = fetched.bytes
      if (plan.convertToPng) {
        const png = await imageToPng(bytes, fetched.contentType || 'image/avif')
        bytes = png.bytes
      }
      const saved = await api().downloadSave(post, bytes, plan.saveExt, plan.variant)
      if (!saved.ok) throw new Error(saved.error || '保存失败')
    } catch (e) {
      // 取字节/转码链路失败要让用户看见原因，而不是静默什么都不发生
      appError.value = `下载失败：${e instanceof Error ? e.message : String(e)}`
    }
    downloads.value = await api().downloads()
  }

  /**
   * 批量入队（ADR-0023）。
   *
   * 补档**全并发**（用户明确选择）：每条需要补档的条目各发一次详情请求，
   * 单条失败只记空档位，不影响整批。之后逐条解析目标档，一次 IPC 交给主进程，
   * 主进程按任务 id 幂等去重。**不额外写调度**：主进程 `addMany` 复用了既有的
   * `pump()` 与 `maxActive = 3`。
   *
   * 入队后清空已选、小部件自行消失，**不给任何回执文字**（用户要求）。
   */
  async function downloadMany(posts: NormalizedPost[]) {
    if (!posts.length) return
    const items = await Promise.all(
      posts.map(async (post) => ({ post, variant: await variantFor(post) }))
    )
    clearSelected()
    try {
      await api().downloadMany(items)
    } catch (e) {
      appError.value = `批量下载失败：${e instanceof Error ? e.message : String(e)}`
    }
    downloads.value = await api().downloads()
  }

  /** 取消未开始（ADR-0023）：只把排队中的移出队列，进行中的任务继续跑完 */
  async function cancelQueued() {
    await api().downloadCancelQueued()
    downloads.value = await api().downloads()
  }

  async function refreshDownloads() {
    downloads.value = await api().downloads()
  }

  // ---- 搜索错误（上屏，避免“没反应”） ----
  const searchError = ref('')
  /** 下载等操作的失败提示（右上角一条短提示，可读原因） */
  const appError = ref('')

  // ---- 源错误态（左缘告警图标数据源） ----
  const sourceErrors = ref<Record<string, { error: string; rateLimited?: boolean; at: number }>>({})

  function recordSourceErrors(results: SourceResult[]) {
    for (const r of results) {
      if (r.ok) {
        delete sourceErrors.value[r.source]
      } else {
        sourceErrors.value = {
          ...sourceErrors.value,
          [r.source]: { error: r.error || '未知错误', rateLimited: r.rateLimited, at: Date.now() }
        }
      }
    }
  }

  // ---- 推荐 Feed ----
  const feedPosts = ref<NormalizedPost[]>([])
  const feedRevealed = ref<RevealedWallpaper[]>([])
  const feedLoading = ref(false)
  const feedIntent = ref('为你推荐')
  /** 已挖尽的轮次：整批都是旧图时递增，让下一轮换页码取更深结果 */
  const feedPage = ref(1)

  watch(() => settings.enabledSources, (enabled, previous) => {
    for (const id of enabled) {
      if (!previous.includes(id)) exhaustedSources.value.delete(id)
    }
    const removed = previous.filter((id) => !enabled.includes(id))
    if (!removed.length) return
    merged.value = merged.value.filter((post) => !removed.includes(post.source))
    feedPosts.value = feedPosts.value.filter((post) => !removed.includes(post.source))
    const keep = ({ id }: RevealedWallpaper) => !removed.some((source) => id.startsWith(source + ':'))
    searchRevealed.value = searchRevealed.value.filter(keep)
    feedRevealed.value = feedRevealed.value.filter(keep)
    results.value = results.value.filter((result) => !removed.includes(result.source))
    for (const id of removed) delete sourceErrors.value[id]
    if (view.value !== 'search' && view.value !== 'feed') return
    const wasRemoved = (key: string | null) => !!key && removed.some((id) => key.startsWith(id + ':'))
    if (wasRemoved(selectedId.value)) clearSelection()
    for (const id of selectedIds.value) if (wasRemoved(id)) selectedIds.value.delete(id)
    if (wasRemoved(selectAnchorId.value)) selectAnchorId.value = null
    if (lightbox.value.open && lightboxPosts.value.some((post) => removed.includes(post.source))) closeLightbox()
  }, { flush: 'sync' })

  let feedRequest = 0
  async function loadFeed() {
    if (feedLoading.value) return
    const request = ++feedRequest
    feedLoading.value = true
    let timer: number | undefined
    try {
      await settings.loadSources()
      if (request !== feedRequest) return
      if (!settings.enabledSources.length) return
      // nextBatch 内部已有 rpc 超时与本地降级，这里再兜一层，绝不永久 loading
      const timeout = new Promise<{ posts: NormalizedPost[]; intent: string }>((resolve) => {
        timer = window.setTimeout(() => resolve({ posts: [], intent: '加载超时' }), 25000)
      })
      const seen = new Set(feedPosts.value.map(idOf))
      for (let attempt = 0; attempt < 2; attempt++) {
        const versions = settings.currentSourceVersions()
        const batch = await Promise.race([nextBatch(feedPage.value, [...seen]), timeout])
        if (request !== feedRequest) return
        if (batch.intent) feedIntent.value = batch.intent
        const available = batch.posts.filter((post) => settings.isCurrentSource(post.source, versions))
        const fresh = available.filter((post) => !seen.has(idOf(post)))
        if (fresh.length) {
          feedPosts.value.push(...fresh)
          return
        }
        if (!available.length) return
        // 当前页没有新图时立即试下一页，滚动位置不用再触发一次。
        feedPage.value++
      }
    } catch (e) {
      if (request !== feedRequest) return
      console.error('[feed] 加载失败:', e)
      feedIntent.value = '暂时取不到推荐，点这里重试'
    } finally {
      window.clearTimeout(timer)
      if (request === feedRequest) feedLoading.value = false
    }
  }

  function resetFeed() {
    feedRequest++
    feedLoading.value = false
    feedPosts.value = []
    feedRevealed.value = []
    feedPage.value = 1
  }

  function startDeepDive(post: NormalizedPost) {
    deepDiveStart(post)
    view.value = 'feed'
    resetFeed()
    feedIntent.value = '相似探索中'
    loadFeed()
  }

  // ---- 视图切换 ----
  async function switchView(v: ViewMode) {
    view.value = v
    // 切换视图清空已选，避免「看不见的已选」被批量下载；
    // 但进「下载管理」不清 —— 它就是多选的目的地（ADR-0023）。
    if (v !== 'downloads') clearSelected()
    if (v === 'favorites') {
      await refreshFolders()
      await refreshFavorites(activeFolder.value)
    }
    if (v === 'follows') {
      await refreshFollows()
      await loadFollowPosts()
    }
    if (v === 'downloads') await refreshDownloads()
  }

  return {
    view, queryInput, searching, loadingMore, page, results, merged, searchRevealed, searchHasMore, searchGeneration, aliasChips, loadMoreSearch,
    leftPinned, leftHover, selectedId, detail, detailLoading, detailImageLoading, lightbox, lightboxPosts, selected, postId,
    sourceErrors, recordSourceErrors, searchError, appError, allSourcesPaused,
    favoriteIds, favoriteEditorPost, folders, activeFolder, favoriteItems, follows, followPosts, followUnread, downloads,
    feedPosts, feedRevealed, feedLoading, feedIntent, loadFeed, resetFeed, startDeepDive,
    selectedIds, selectAnchorId, resolvedVariants,
    toggleSelect, clearSelected, selectedPosts, previewVariantOf, variantFor, resolveVariants,
    runSearch, openDetail, toggleDetail, clearSelection, openLightbox, closeLightbox, lightboxStep,
    refreshFolders, refreshFavorites, refreshFavoriteIds, saveFavoriteFolders,
    openFolder, createFolder, renameFolder, reorderFolders, deleteFolder,
    refreshFollows, toggleFollow, loadFollowPosts,
    download, downloadMany, cancelQueued, refreshDownloads, switchView
  }
})
