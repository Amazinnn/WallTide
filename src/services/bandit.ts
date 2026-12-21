/** Thompson Sampling 多臂老虎机：每条手臂是一种查询策略（公开算法原理的独立实现） */
export type StrategyType = 'anchor' | 'pivot' | 'reach' | 'trending' | 'fallback'

const DECAY = 0.95
const PRIOR_A = 1.0
const PRIOR_B = 1.0
const REWARD_THRESHOLD = 0.5

interface Arm {
  type: StrategyType
  alpha: number
  beta: number
}

export class BanditExplorer {
  private arms: Arm[]
  constructor(types: StrategyType[] = ['anchor', 'pivot', 'reach', 'trending', 'fallback']) {
    this.arms = types.map((t) => ({ type: t, alpha: PRIOR_A, beta: PRIOR_B }))
  }

  private normal(): number {
    let u = 0
    let v = 0
    while (u === 0) u = Math.random()
    while (v === 0) v = Math.random()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }

  /** Gamma(a,1) 采样（Marsaglia-Tsang） */
  private gammaSample(a: number): number {
    if (a < 1) return this.gammaSample(1 + a) * Math.pow(Math.random(), 1 / a)
    const d = a - 1 / 3
    const c = 1 / Math.sqrt(9 * d)
    for (;;) {
      const x = this.normal()
      const v = 1 + c * x
      if (v <= 0) continue
      const v3 = v * v * v
      const u = Math.random()
      if (u < 1 - 0.0331 * x * x * x * x) return d * v3
      if (Math.log(u) < 0.5 * x * x + d * (1 - v3 + Math.log(v3))) return d * v3
    }
  }

  private sample(arm: Arm): number {
    const x = this.gammaSample(arm.alpha)
    const y = this.gammaSample(arm.beta)
    return x / (x + y)
  }

  pick(): StrategyType {
    let best = this.arms[0]
    let bestVal = -Infinity
    for (const arm of this.arms) {
      const v = this.sample(arm)
      if (v > bestVal) {
        bestVal = v
        best = arm
      }
    }
    return best.type
  }

  update(type: StrategyType, reward: number) {
    const arm = this.arms.find((a) => a.type === type)
    if (!arm) return
    if (reward >= REWARD_THRESHOLD) arm.alpha += reward
    else arm.beta += 1 - reward
  }

  decay() {
    for (const arm of this.arms) arm.alpha *= DECAY
  }

  stats() {
    return this.arms.map((a) => ({ type: a.type, alpha: a.alpha, beta: a.beta }))
  }
}