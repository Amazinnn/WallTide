/** 多源结果合并：按 (source,source_id) 去重；别名命中加权 + 本地 AND 过滤 */
import type { MergedPost, NormalizedPost, SourceResult } from '@/types'

/**
 * @param aliasSets   每个输入词的别名组（含所有语言写法）
 * @param primaryTags 送源站查询的主 tag（每词一个）
 * @param allAliases  每个输入词的全部写法，用于本地兜底匹配
 */
export function mergeResults(
  results: SourceResult[],
  aliasSets: string[][],
  primaryTags: string[] = [],
  allAliases: string[][] = []
): MergedPost[] {
  const map = new Map<string, MergedPost>()

  /** 某条目命中了几个输入词（按别名组整组匹配） */
  const aliasOf = (p: NormalizedPost): number => {
    if (!p.tags.length) return 0
    let hits = 0
    for (const group of aliasSets) {
      if (group.some((a) => p.tags.includes(a))) hits++
    }
    return hits
  }

  for (const r of results) {
    if (!r.ok) continue
    for (const p of r.posts) {
      const key = `${p.source}:${p.source_id}`
      const existing = map.get(key)
      if (existing) {
        existing.aliasHits = Math.max(existing.aliasHits, aliasOf(p))
      } else {
        map.set(key, { ...p, aliasHits: aliasOf(p), queryTags: p.tags })
      }
    }
  }

  let out = [...map.values()]

  // 多关键词 AND 的本地兜底：
  // 只在「该源没有提供可判定的标签」时才做文本匹配，避免误杀有规范 tag 的源。
  const needLocalFilter = primaryTags.length > 1
  if (needLocalFilter) {
    const terms = allAliases.length ? allAliases : primaryTags.map((t) => [t])
    out = out.filter((p) => {
      // 有标签的条目：只要求命中至少一个词，排序仍按 aliasHits
      if (p.tags.length) return p.aliasHits > 0
      // 无标签条目（bing 等）：用标题/ID 文本兜底
      const hay = `${p.source_id} ${p.page_url ?? ''}`.toLowerCase()
      return terms.some((group) => group.some((a) => hay.includes(a.toLowerCase())))
    })
  }

  return out.sort((a, b) => {
    if (b.aliasHits !== a.aliasHits) return b.aliasHits - a.aliasHits
    const aw = a.width || 0
    const bw = b.width || 0
    return bw - aw
  })
}

/**
 * 跨源交错（round-robin）：按来源轮流取图，避免某一源（张数多）垄断列表头部。
 * 用户侧表现：「搜什么都长一样」通常就是单源占满首屏。
 */
export function interleaveBySource<T extends { source: string }>(posts: T[], perSourceGap = 3): T[] {
  if (!posts.length) return posts
  const buckets = new Map<string, T[]>()
  for (const p of posts) {
    const arr = buckets.get(p.source) || []
    arr.push(p)
    buckets.set(p.source, arr)
  }
  const queues = [...buckets.values()]
  const out: T[] = []
  let progress = true
  while (progress) {
    progress = false
    for (const q of queues) {
      for (let i = 0; i < perSourceGap; i++) {
        const item = q.shift()
        if (item) {
          out.push(item)
          progress = true
        }
      }
    }
  }
  return out
}
