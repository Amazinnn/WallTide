import { responseLevel } from './audio'

// Adapted from Soundscape BeatShockwave.tsx (MIT), Kai & Christian.
// Retains the upward threshold crossing, cooldown, bounded ring slots, linear
// expansion and quadratic fade. The desktop paints the torus face-on as a pair.
export function createRipples() {
  const rings: { start: number; strength: number }[] = []
  let lastTrigger = -Infinity
  let previousBass = 0

  return (ctx: CanvasRenderingContext2D, seconds: number, bass: number, sensitivity: number,
    x: number, y: number, radius: number, color: string | CanvasGradient) => {
    const threshold = Math.max(0.24, Math.min(0.82, 0.62 / sensitivity))
    while (rings.length && seconds - rings[0].start >= 1.2) rings.shift()
    if (bass > threshold && previousBass <= threshold && seconds - lastTrigger > 0.27 && rings.length < 4) {
      rings.push({ start: seconds, strength: responseLevel(bass, sensitivity) })
      lastTrigger = seconds
    }
    previousBass = bass
    const baseOpacity = ctx.globalAlpha
    for (const ring of rings) {
      for (let pair = 0; pair < 2; pair++) {
        const life = (seconds - ring.start - pair * 0.10) / 1.1
        if (life < 0 || life >= 1) continue
        const extent = radius * (0.22 + life * (0.93 + ring.strength * 0.73))
        const alpha = (1 - life * life) * (1 - life * 0.45) * (pair === 0 ? 0.88 : 0.52)
        const lineWidth = Math.max(1, radius * (0.014 + ring.strength * 0.018) * (1 - life * 0.65))
        ctx.beginPath()
        ctx.arc(x, y, extent, 0, 2 * Math.PI)
        ctx.strokeStyle = color
        ctx.globalAlpha = baseOpacity * alpha * 0.21
        ctx.lineWidth = lineWidth * 3.8
        ctx.stroke()
        ctx.globalAlpha = baseOpacity * alpha
        ctx.lineWidth = lineWidth
        ctx.stroke()
      }
    }
    ctx.globalAlpha = baseOpacity
  }
}
