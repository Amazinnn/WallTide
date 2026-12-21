/** 三语别名表：加载、查询扩展、最长匹配切词 */
import seed from '@/data/tag-alias-seed.json'

export type Lang = 'zh' | 'en' | 'ja'

/** alias -> canonical 索引 */
const byAlias = new Map<string, string>()
/** canonical -> alias 组 */
const byCanonical = new Map<string, string[]>()

function register(canonical: string, aliases: string[]) {
  const list = byCanonical.get(canonical) || []
  for (const a of aliases) {
    const key = a.trim().toLowerCase()
    if (!key || key === canonical) continue
    byAlias.set(key, canonical)
    if (!list.includes(a.trim())) list.push(a.trim())
  }
  byCanonical.set(canonical, list)
}

for (const entry of seed as Array<{ canonical: string; aliases: string[] }>) {
  register(entry.canonical, [entry.canonical, ...entry.aliases])
}

/** 运行时增量合并（设置页"更新标签表"拉回的远程数据） */
export function mergeRemoteAliases(entries: Array<{ canonical: string; aliases: string[] }>): number {
  let added = 0
  for (const e of entries) {
    if (!byCanonical.has(e.canonical)) added++
    register(e.canonical, e.aliases)
  }
  return added
}

export function aliasCount(): number {
  return byAlias.size
}

export function registerCanonical(canonical: string, aliases: string[]) {
  register(canonical, [canonical, ...aliases])
}

/** 查 canonical（命中表外返回 null）。canonical 自身也算命中。 */
export function canonicalOf(term: string): string | null {
  const key = term.trim().toLowerCase()
  if (byCanonical.has(key)) return key
  return byAlias.get(key) ?? null
}

/** 给定一组输入词，返回每个词的别名组（未命中则原词透传） */
export function expandTerms(terms: string[]): Array<{ input: string; canonical: string | null; aliases: string[] }> {
  return terms.map((t) => {
    const c = canonicalOf(t)
    if (!c) return { input: t, canonical: null, aliases: [t] }
    return { input: t, canonical: c, aliases: [c, ...(byCanonical.get(c) || [])] }
  })
}

/**
 * 自然语言最长匹配切词：在别名空间中做贪心最长匹配。
 * 例："蓝发戴耳机的少女" → ['blue_hair','headphones','1girl']（表内有则命中，其余片段原样保留）
 */
export function greedyTokenize(sentence: string, maxLen = 8): string[] {
  const text = sentence.replace(/[\s,，。.!！?？、]+/g, '')
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    let match: string | null = null
    let matchLen = 0
    for (let len = Math.min(maxLen, text.length - i); len >= 2; len--) {
      const piece = text.slice(i, i + len)
      const c = byAlias.get(piece.toLowerCase())
      if (c) {
        match = c
        matchLen = len
        break
      }
    }
    if (match) {
      out.push(match)
      i += matchLen
      continue
    }
    // 未命中：逐字推进，直到下一个可能的别名起点
    const start = i
    i++
    while (i < text.length && !byAlias.get(text.slice(i, i + 2).toLowerCase())) i++
    const raw = text.slice(start, i)
    // 单字未命中片段视为连接词丢弃；多字未命中片段原样透传
    if (raw.length >= 2) out.push(raw)
  }
  return out.filter(Boolean)
}