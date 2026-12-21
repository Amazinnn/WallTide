/** DeepDiveInterest：以选中图的 tag 权重为种子的相似探索 */
const CATEGORY_WEIGHT: Record<string, number> = {
  character: 3,
  copyright: 2.5,
  artist: 2,
  general: 1,
  meta: 0 // 元标签不参与
}
const AVOID_META = new Set(['highres', 'absurdres', 'commentary', 'translated', 'tagme', 'commentary_request'])

export class DeepDiveInterest {
  active = false
  private anchorTags: Array<{ tag: string; weight: number }> = []
  private seen = new Set<string>()

  start(post: { source_id: string; tags: string[] }) {
    this.active = true
    this.anchorTags = this.tagWeights(post.tags)
    this.seen = new Set([`${post.source_id}`])
  }

  end() {
    this.active = false
    this.anchorTags = []
    this.seen.clear()
  }

  /** tag 权重：无分类信息时按通用权重+词长启发 */
  private tagWeights(tags: string[]): Array<{ tag: string; weight: number }> {
    const m = new Map<string, number>()
    for (const t of tags) {
      if (AVOID_META.has(t)) continue
      // booru tag 通常是单字/词组；无分类标注时给统一权重 2
      m.set(t, 2)
    }
    return [...m.entries()].map(([tag, weight]) => ({ tag, weight }))
  }

  /** 生成相似查询种子（按权重取 top 若干，排序稳定） */
  queries(limit = 3): string[] {
    if (!this.active) return []
    const sorted = [...this.anchorTags].sort((a, b) => b.weight - a.weight)
    const seeds: string[] = []
    for (let i = 0; i < Math.min(limit, sorted.length); i++) {
      const t = sorted[i]
      if (!t) continue
      if (this.seen.has(t.tag)) continue
      seeds.push(t.tag)
      this.seen.add(t.tag)
    }
    return seeds
  }

  markSeen(key: string) {
    this.seen.add(key)
  }
}