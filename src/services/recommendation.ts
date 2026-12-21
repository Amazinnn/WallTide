/** recommendation.ts — 主线程侧推荐服务单例（Worker 的收发）
 *  Worker 用 vite ?worker 打包为 classic worker：file:// 下 ES module worker 会被 Chromium 拒绝。
 *  rpc 带超时 + 失败降级，任何 Worker 异常都不会让 UI 永久 loading。 */
import { api } from '@/lib/ipc'
import { useSettingsStore } from '@/stores/settings'
import { interleaveBySource } from '@/lib/merge'
import type { NormalizedPost, UnifiedQuery } from '@/types'
import RecommendationWorker from '../workers/recommendation.worker?worker'

let workerSingleton: Worker | null = null
let workerBroken = false
let currentStrategy = 'trending'
let rpcId = 0
const RPC_TIMEOUT = 12000

/**
 * Worker postMessage 净化：Pinia 响应式代理/数组无法结构化克隆（DataCloneError），
 * 必须转纯数据再发。历史 bug：推荐页点击触发 viewSignal → post.tags 是响应式数组 → 抛错，
 * 导致点击事件处理器中断、右栏不出详情。
 */
const plain = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T))

function ensureWorker(): Worker | null {
  if (workerBroken) return null
  if (!workerSingleton) {
    try {
      workerSingleton = new RecommendationWorker()
      workerSingleton.addEventListener('error', (e) => {
        console.error('[worker] error, 降级为无 Worker 模式:', e.message)
        workerBroken = true
        workerSingleton = null
      })
    } catch (e) {
      console.error('[worker] 创建失败，降级:', e)
      workerBroken = true
      return null
    }
  }
  return workerSingleton
}

export function initRecommendation() {
  const w = ensureWorker()
  if (!w) return
  api()
    .interactions()
    .then((ints) => w.postMessage({ type: 'init', interactions: ints }))
    .catch(() => {})
}

export interface FeedBatch {
  posts: NormalizedPost[]
  strategy: string
  intent: string
}

/** 无 Worker 时的本地打散：确保推荐流永远有内容 */
function localScore(posts: NormalizedPost[], alreadySeen: string[]): NormalizedPost[] {
  // 先在源内去重，避免同一条目（或同一源重复返回）占据列表
  const seen = new Set<string>()
  const out = posts.filter((p) => {
    if (!p.preview_url) return false
    const k = `${p.source}:${p.source_id}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  const previous = new Set(alreadySeen)
  return out.sort((a, b) => Number(previous.has(`${a.source}:${a.source_id}`)) -
    Number(previous.has(`${b.source}:${b.source_id}`))).slice(0, 60)
}

export async function nextBatch(page = 1, seen: string[] = []): Promise<FeedBatch> {
  const t0 = performance.now()
  // 分段计时仅在 ?e2e=1（无头探针）下输出，正常使用不刷控制台
  const trace = typeof location !== 'undefined' && location.search.includes('e2e=1')
  const mark = (label: string) => {
    if (trace) console.log(`[rec] ${label} +${Math.round(performance.now() - t0)}ms`)
  }
  const settings = useSettingsStore()
  const w = ensureWorker()
  mark(`worker=${w ? 'ok' : 'none'}`)

  let plan: { tags: string[]; strategy: string; intent: string } = {
    tags: [],
    strategy: 'trending',
    intent: '各站最新热门'
  }
  if (w) {
    try {
      const plans = await rpc<any[]>(w, { type: 'plan' }, 'plans', 'plans')
      if (plans?.[0]) plan = plans[0]
      mark('plan ok: ' + plan.strategy)
    } catch (e) {
      console.warn('[rec] plan 超时/失败，用默认策略:', e)
      mark('plan fail')
    }
  }

  const q: UnifiedQuery = {
    tags: plan.tags || [],
    exclude: [],
    rating: settings.defaultRating,
    atleast: null,
    page
  }
  const sources = [...settings.enabledSources]
  let versions = settings.currentSourceVersions(sources)
  const results = sources.length ? await api().search({ query: q, sources }) : []
  mark('search ok sources=' + results.length + ' posts=' + results.reduce((n, r) => n + (r.posts?.length || 0), 0))
  let posts = results.flatMap((r) => (r.ok && settings.isCurrentSource(r.source, versions) ? r.posts : []))
  currentStrategy = plan.strategy

  // 主查询空（如该源不支持空 tag）→ 用默认热门兜底，保证冷启动有图
  if (!posts.length && settings.enabledSources.length) {
    const fallbackSources = [...settings.enabledSources]
    versions = settings.currentSourceVersions(fallbackSources)
    const fallback = await api().search({
      query: { tags: ['anime'], exclude: [], rating: settings.defaultRating, atleast: null, page },
      sources: fallbackSources
    })
    posts = fallback.flatMap((r) => (r.ok && settings.isCurrentSource(r.source, versions) ? r.posts : []))
    mark('fallback posts=' + posts.length)
  }

  let selected: NormalizedPost[] = localScore(posts, seen)
  if (w && posts.length) {
    try {
      const scored = await rpc<NormalizedPost[]>(
        w,
        { type: 'score', posts: plain(posts), strategy: plan.strategy, seen: plain(seen) },
        'batch',
        'posts'
      )
      if (scored?.length) selected = scored
      mark('score ok n=' + selected.length)
    } catch (e) {
      console.warn('[rec] score 超时/失败，用本地打散:', e)
      mark('score fail')
    }
  }
  // 跨源交错：推荐流同样不能让单源垄断首屏
  selected = interleaveBySource(selected.filter((post) => settings.isCurrentSource(post.source, versions)), 2)
  mark('done n=' + selected.length)
  return { posts: selected, strategy: plan.strategy, intent: plan.intent }
}

export function reward(post: NormalizedPost, value: number) {
  ensureWorker()?.postMessage({ type: 'reward', strategy: currentStrategy, value, tags: plain(post.tags || []) })
}

export function viewSignal(post: NormalizedPost) {
  ensureWorker()?.postMessage({ type: 'session:view', tags: plain(post.tags || []) })
}

export function deepDiveStart(post: NormalizedPost) {
  ensureWorker()?.postMessage({ type: 'deepdive:start', post: plain(post) })
}
export function deepDiveEnd() {
  ensureWorker()?.postMessage({ type: 'deepdive:end' })
}
export function decayProfile() {
  ensureWorker()?.postMessage({ type: 'decay' })
}

function rpc<T>(w: Worker, msg: Record<string, unknown>, replyType: string, dataKey: string): Promise<T> {
  const requestId = ++rpcId
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      w.removeEventListener('message', handler)
      reject(new Error(`worker rpc timeout: ${msg.type}`))
    }, RPC_TIMEOUT)
    const handler = (e: MessageEvent) => {
      if (e.data?.type === replyType && e.data.requestId === requestId) {
        clearTimeout(timer)
        w.removeEventListener('message', handler)
        resolve(e.data[dataKey] as T)
      }
    }
    w.addEventListener('message', handler)
    try {
      w.postMessage({ ...msg, requestId })
    } catch (e) {
      clearTimeout(timer)
      w.removeEventListener('message', handler)
      reject(e as Error)
    }
  })
}
