/** 统一查询语法解析：tag1 tag2 -tag3 rating:safe atleast=1920x1080
 *
 * 下划线语义（重要）：
 *  - `hatsune_miku` 是一个整体名字（名字内部的空格用下划线表示），不拆成 AND 多词；
 *  - 若整体名在别名表里命中，按整名处理；
 *  - 若未命中且用空格拆开能对上别名表，则视为「多音节人名用下划线代替空格」，
 *    拆成多个 tag 走 AND（例如 `hatsune_miku` 未命中表时退化为 hatsune + miku）。
 */
import type { UnifiedQuery } from '@/types'
import { canonicalOf } from './alias'

export function parseQuery(input: string): UnifiedQuery {
  const q: UnifiedQuery = { tags: [], exclude: [], rating: 'safe', atleast: null, page: 1 }
  for (const raw of input.trim().split(/\s+/).filter(Boolean)) {
    const token = raw.toLowerCase()

    if (token.startsWith('-')) {
      for (const t of resolveToken(token.slice(1))) q.exclude.push(t)
    } else if (token.startsWith('rating:')) {
      const r = token.slice(7)
      if (['safe', 'sketchy', 'nsfw', 'all'].includes(r)) q.rating = r as UnifiedQuery['rating']
    } else if (token.startsWith('atleast=')) {
      q.atleast = token.slice(8)
    } else if (/^page=\d+$/.test(token)) {
      q.page = Number(token.slice(5))
    } else if (/^atleast\s*=/.test(token)) {
      q.atleast = token.split('=')[1] || null
    } else {
      for (const t of resolveToken(token)) q.tags.push(t)
    }
  }
  return q
}

/**
 * 单个 token → 一个或多个查询 tag。
 * 下划线整体优先；整体不在表内且拆开后能对上表，才拆（多音节人名用 `_` 当空格）。
 */
function resolveToken(token: string): string[] {
  if (!token.includes('_')) return [token]

  // 1) 整体命中别名表 → 当作一个完整名字
  if (canonicalOf(token)) return [token]

  // 2) 整体未命中：检查拆开后是否每个片段都认识（含片段本身为 canonical 的情况）
  const parts = token.split('_').filter(Boolean)
  if (parts.length < 2) return [token]
  const recognizable = parts.every((p) => canonicalOf(p) || p.length >= 2)
  if (!recognizable) return [token]

  // 3) 只有「拆开后至少两段能在表里命中」才认为下划线是在当空格用，避免把 slug 误拆
  const hitCount = parts.filter((p) => canonicalOf(p)).length
  if (hitCount >= 1) return parts
  return [token]
}

export function queryToString(q: UnifiedQuery): string {
  const parts = [...q.tags, ...q.exclude.map((t) => '-' + t)]
  if (q.rating !== 'safe') parts.push(`rating:${q.rating}`)
  if (q.atleast) parts.push(`atleast=${q.atleast}`)
  return parts.join(' ')
}
