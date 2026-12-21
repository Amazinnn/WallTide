/** SessionInterest：当前会话滑动窗口内的 tag 加权 */
export class SessionInterest {
  private window: Array<{ tag: string; weight: number; at: number }> = []
  private ttl = 15 * 60 * 1000

  record(tags: string[], weight = 1) {
    const now = Date.now()
    for (const t of tags) this.window.push({ tag: t, weight, at: now })
    this.window = this.window.filter((e) => now - e.at < this.ttl)
  }

  weights(): Map<string, number> {
    const m = new Map<string, number>()
    for (const e of this.window) m.set(e.tag, (m.get(e.tag) || 0) + e.weight)
    return m
  }

  top(n: number): Array<{ tag: string; weight: number }> {
    return [...this.weights().entries()]
      .map(([tag, weight]) => ({ tag, weight }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, n)
  }

  reset() {
    this.window = []
  }
}