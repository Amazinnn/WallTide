/** Diversity：相邻结果同 tag 打散 */
export function diversify<T extends { tags: string[] }>(posts: T[], gap = 2): T[] {
  const out: T[] = []
  const recent: string[] = []
  const pool = [...posts]
  while (pool.length) {
    let idx = pool.findIndex((p) => !p.tags.some((t) => recent.includes(t)))
    if (idx === -1) idx = 0
    const [picked] = pool.splice(idx, 1)
    out.push(picked)
    recent.unshift(...picked.tags.slice(0, 3))
    while (recent.length > gap * 2) recent.pop()
  }
  return out
}