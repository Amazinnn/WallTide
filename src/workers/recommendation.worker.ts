/// <reference lib="webworker" />
/** recommendation.worker.ts — 推荐计算全部在 Worker 内完成，不卡 UI */
import { BanditExplorer, type StrategyType } from '@/services/bandit'
import { SessionInterest } from '@/services/session'
import { DeepDiveInterest } from '@/services/deepdive'
import { diversify } from '@/services/diversity'
import type { NormalizedPost } from '@/types'

export interface Plan {
  tags: string[]
  strategy: StrategyType
  intent: string
}

const bandit = new BanditExplorer()
const session = new SessionInterest()
const deepdive = new DeepDiveInterest()

interface Msg {
  type: string
  tags?: string[]
  [k: string]: unknown
}

/** 长期画像：tag -> weight（来自主线程 interactions） */
const longTerm = new Map<string, number>()

self.onmessage = (e: MessageEvent<Msg>) => {
  const msg = e.data
  switch (msg.type) {
    case 'init': {
      const interactions = msg.interactions as Array<{ post_id: string; kind: string; weight: number }>
      // 画像的 tag 维度由主线程的 posts 表提供（这里只保存原始互动，权重由 score 阶段计算）
      longTerm.clear()
      for (const it of interactions) longTerm.set(it.post_id, (longTerm.get(it.post_id) || 0) + it.weight)
      ;(self as unknown as Worker).postMessage({ type: 'ready' })
      break
    }
    case 'session:view': {
      if (msg.tags) session.record(msg.tags, 1)
      break
    }
    case 'deepdive:start': {
      const post = msg.post as NormalizedPost
      deepdive.start(post)
      ;(self as unknown as Worker).postMessage({ type: 'deepdive:active', active: true })
      break
    }
    case 'deepdive:end': {
      deepdive.end()
      ;(self as unknown as Worker).postMessage({ type: 'deepdive:active', active: false })
      break
    }
    case 'reward': {
      // 用户对当前批次某条策略产出的反馈
      bandit.update(msg.strategy as StrategyType, msg.value as number)
      if (msg.tags) session.record(msg.tags, 2)
      break
    }
    case 'decay': {
      bandit.decay()
      session.reset()
      break
    }
    case 'plan': {
      const profileTop = (msg.profileTop as Array<{ tag: string; weight: number }>) || []
      const plans = buildPlans(profileTop)
      ;(self as unknown as Worker).postMessage({ type: 'plans', plans, requestId: msg.requestId })
      break
    }
    case 'score': {
      const posts = msg.posts as NormalizedPost[]
      const strategy = msg.strategy as StrategyType
      const seen = (msg.seen as string[]) || []
      const selected = score(posts, strategy, seen)
      ;(self as unknown as Worker).postMessage({ type: 'batch', posts: selected, strategy, requestId: msg.requestId })
      break
    }
  }
}

function buildPlans(profileTop: Array<{ tag: string; weight: number }>): Plan[] {
  if (deepdive.active) {
    const seeds = deepdive.queries(3)
    if (seeds.length) {
      return seeds.map((t) => ({ tags: [t], strategy: 'anchor', intent: 'DeepDive · 相似探索' }))
    }
  }
  const strategy = bandit.pick()
  const sessionTop = session.top(5)
  switch (strategy) {
    case 'anchor': {
      const t = profileTop[0]?.tag || sessionTop[0]?.tag
      const tags: string[] = t ? [t] : []
      return [{ tags, strategy, intent: '你的核心兴趣' }]
    }
    case 'pivot': {
      const t = sessionTop[0]?.tag
      return [{ tags: t ? [t] : [], strategy, intent: '最近在看的相似内容' }]
    }
    case 'reach': {
      const t = profileTop[Math.floor(Math.random() * profileTop.length)]?.tag
      return [{ tags: t ? [t] : [], strategy, intent: '拓展一下口味' }]
    }
    case 'trending':
    default:
      return [{ tags: [], strategy: 'trending', intent: '各站最新热门' }]
  }
}

function score(posts: NormalizedPost[], strategy: StrategyType, seen: string[] = []): NormalizedPost[] {
  const sessionW = session.weights()
  const boost = strategy === 'reach' ? 0.2 : 1
  const seenSet = new Set(seen)
  const scored = posts.map((p) => {
    let s = 0
    for (const t of p.tags) {
      s += sessionW.get(t) || 0
    }
    // 长期画像（post 级互动）微加权
    s += (longTerm.get(`${p.source}:${p.source_id}`) || 0) * 0.3
    if (p.width && p.width >= 3840) s += 0.5 // 高清优先生成
    // 随机扰动：避免每轮排序完全确定（同分时随机打散）
    s += Math.random() * 0.9
    // 已看过的往下压，保证「刷新」能出新图
    if (seenSet.has(`${p.source}:${p.source_id}`)) s -= 100
    return { p, s: s * boost }
  })
  scored.sort((a, b) => b.s - a.s)
  // 源内去重（同一 source:source_id 只留一条）再去打散
  const uniq = new Set<string>()
  const deduped = scored
    .map((x) => x.p)
    .filter((p) => {
      const k = `${p.source}:${p.source_id}`
      if (uniq.has(k)) return false
      uniq.add(k)
      return true
    })
  return diversify(deduped).slice(0, 48)
}
