import { motionRange, responseLevel, type SceneShape, type SpectrumAudio, type SpectrumShape } from './audio'
import { gradientPaint, paletteSampler } from './palette'
import { createPointHalo } from './point-halo'
import type { SpectrumLayout } from './stage'

const tau = 2 * Math.PI
const counts = { 'cover-wave': 0, 'neon-ring': 78, 'point-halo': 0, 'edge-spectrum': 96, 'record-ring': 84 }
type Particle = { born: number; angle: number; distance: number; color: string; phase: number; size: number }

export function isScene(shape: SpectrumShape): shape is SceneShape {
  return Object.hasOwn(counts, shape)
}

function cover(ctx: CanvasRenderingContext2D, image: CanvasImageSource, iw: number, ih: number,
  x: number, y: number, width: number, height: number) {
  const scale = Math.max(width / iw, height / ih)
  const sw = width / scale, sh = height / scale
  ctx.drawImage(image, (iw - sw) / 2, (ih - sh) / 2, sw, sh, x, y, width, height)
}

function glow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, alpha: number) {
  const saved = ctx.globalAlpha
  const g = ctx.createRadialGradient(x, y, 0, x, y, r)
  g.addColorStop(0, color)
  g.addColorStop(1, 'transparent')
  ctx.fillStyle = g
  ctx.globalAlpha *= alpha
  ctx.fillRect(x - r, y - r, r * 2, r * 2)
  ctx.globalAlpha = saved
}

function text(ctx: CanvasRenderingContext2D, title: string | undefined, subtitle: string | undefined,
  x: number, y: number, width: number, fontSize: number, align: CanvasTextAlign = 'center') {
  if (!title && !subtitle) return
  ctx.save()
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.shadowColor = '#07111e'
  ctx.shadowBlur = fontSize * 0.25
  ctx.fillStyle = '#f8fbff'
  if (title) {
    ctx.font = `650 ${fontSize}px system-ui, sans-serif`
    ctx.fillText(title, x, y, width)
  }
  if (subtitle) {
    ctx.globalAlpha *= 0.84
    ctx.font = `500 ${fontSize * 0.64}px system-ui, sans-serif`
    ctx.fillText(subtitle, x, y + (title ? fontSize * 1.22 : 0), width)
  }
  ctx.restore()
}

export function createScene(shape: SceneShape) {
  const levels = new Float32Array(counts[shape])
  const particles: Particle[] = []
  let pointHalo: ReturnType<typeof createPointHalo> | undefined
  let blur: HTMLCanvasElement | undefined
  let blurSource: CanvasImageSource | undefined
  let previousBass = 0, lastKick = -Infinity, pulse = 0, sequence = 0
  let bassMotion = 0, midMotion = 0, highMotion = 0
  let decodedWave = '', wave = ''

  function backdrop(ctx: CanvasRenderingContext2D, image: ImageBitmap | HTMLCanvasElement | undefined) {
    const { width, height } = ctx.canvas
    if (image) {
      const w = 320, h = Math.max(2, Math.round(w * height / width))
      if (blurSource !== image || blur?.height !== h) {
        blur = document.createElement('canvas')
        blur.width = w
        blur.height = h
        blurSource = image
        const surface = blur.getContext('2d')!
        surface.filter = 'blur(13px)'
        cover(surface, image, image.width, image.height, -34, -34, w + 68, h + 68)
      }
      ctx.drawImage(blur!, 0, 0, width, height)
    }
    ctx.fillStyle = image ? '#080e20a8' : '#071023c9'
    ctx.fillRect(0, 0, width, height)
    const shade = ctx.createRadialGradient(width / 2, height / 2, height * 0.16, width / 2, height / 2, width * 0.63)
    shade.addColorStop(0, 'transparent')
    shade.addColorStop(1, '#03050d9e')
    ctx.fillStyle = shade
    ctx.fillRect(0, 0, width, height)
  }

  function paint(ctx: CanvasRenderingContext2D, seconds: number, dt: number, audio: SpectrumAudio,
    bands: number[], layout: SpectrumLayout, background?: ImageBitmap | HTMLCanvasElement, reducedQuality = false) {
    const { width, height } = ctx.canvas
    const x = layout.x * width, y = layout.y * height
    const scale = Math.min(width, height) * layout.size
    const span = width * layout.size
    const color = layout.color
    const gradient = layout.colorMode === 'gradient' ? layout.gradient : undefined
    const shade = paletteSampler(color, gradient)
    const angleOffset = (gradient?.angle ?? 0) / 360
    const angularColor = (angle: number) => shade(((angle / tau + 0.25 - angleOffset) % 1 + 1) % 1)
    const auxiliary = layout.auxiliaryEnabled ? layout.auxiliaryStrength ?? 0.55 : 0
    const range = motionRange(layout.sensitivity)
    const bass = Math.max(...bands.slice(0, 4))
    const middle = Math.max(...bands.slice(6, 19))
    const high = Math.max(...bands.slice(19))
    const rhythm = shape === 'record-ring' ? responseLevel(
      Math.sqrt(audio.bands.reduce((sum, value) => sum + value * value, 0) / audio.bands.length) +
        Math.max(...audio.bands.slice(0, 4)) * 0.34, Math.sqrt(layout.sensitivity)) * 0.32 : 0
    bassMotion += (bass - bassMotion) * (1 - Math.exp(-dt * (bass > bassMotion ? 22 : 8)))
    midMotion += (middle - midMotion) * (1 - Math.exp(-dt * 10))
    highMotion += (high - highMotion) * (1 - Math.exp(-dt * 14))

    // CAVA's normalized bar index and independent slot/paint widths. Smooth
    // interpolation lets the same frequency bins drive a denser array of marks.
    for (let i = 0; i < levels.length; i++) {
      const bin = i / (levels.length - 1) * (bands.length - 1)
      const lower = Math.floor(bin), fraction = bin - lower
      const level = bands[lower] * (1 - fraction) + bands[Math.min(lower + 1, bands.length - 1)] * fraction
      const target = level + rhythm * (1 - level)
      levels[i] += (target - levels[i]) * (1 - Math.exp(-dt * (target > levels[i] ? 38 : 9)))
    }
    while (particles.length && seconds - particles[0].born >= 1.1) particles.shift()
    const threshold = shape === 'edge-spectrum' || shape === 'point-halo' ? 0.68 : 0.57
    const attack = bass > threshold && previousBass <= threshold && seconds - lastKick > 0.26
    previousBass = bass
    pulse *= Math.exp(-dt * 5.1)
    if (attack) {
      lastKick = seconds
      pulse = bass
      if (auxiliary && shape !== 'cover-wave') {
        const amount = Math.round(3 + auxiliary * (reducedQuality ? 3 : 11))
        const weights = bands.map(band => 0.08 + band ** 2)
        const total = weights.reduce((sum, weight) => sum + weight, 0)
        for (let i = 0; i < amount && particles.length < 36; i++) {
          const phase = (++sequence * 0.61803398875) % 1
          let target = phase * total
          let bin = 0
          while (bin < weights.length - 1 && target >= weights[bin]) target -= weights[bin++]
          const t = (bin + target / weights[bin]) / weights.length
          const angle = shape === 'neon-ring' ? -Math.PI / 2 + 0.37 + t * (tau - 0.74) : -Math.PI / 2 + t * tau
          particles.push({ born: seconds, angle, distance: 0.22 + phase * 0.46 + bands[bin] * 0.18,
            color: shape === 'edge-spectrum' ? shade(t) : angularColor(angle), phase, size: 0.5 + phase })
        }
      }
    }
    if (!auxiliary) particles.length = 0

    if (shape === 'cover-wave') {
      backdrop(ctx, background)
      const half = Math.min(scale * 0.37, span * 0.22)
      if (auxiliary && pulse > 0.01) {
        const saved = ctx.globalAlpha
        const light = shade(0.48)
        glow(ctx, x, y, half * (1.9 + pulse * 0.38), light, pulse * auxiliary * 0.52)
        ctx.save()
        ctx.globalAlpha = saved * pulse * auxiliary * 0.78
        ctx.strokeStyle = light
        ctx.shadowColor = light
        ctx.shadowBlur = half * 0.17
        ctx.lineWidth = Math.max(1, half * 0.047)
        ctx.strokeRect(x - half - 1, y - half - 1, half * 2 + 2, half * 2 + 2)
        ctx.restore()
      }
      ctx.save()
      ctx.beginPath()
      ctx.rect(x - half, y - half, half * 2, half * 2)
      ctx.shadowColor = '#03050e'
      ctx.shadowBlur = half * 0.10
      ctx.fillStyle = '#152037'
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.clip()
      if (background) cover(ctx, background, background.width, background.height, x - half, y - half, half * 2, half * 2)
      ctx.lineWidth = Math.max(1, height / 670)
      ctx.strokeStyle = '#ffffff66'
      ctx.strokeRect(x - half, y - half, half * 2, half * 2)
      ctx.restore()
      if ((audio.waveform ?? '') !== wave) {
        wave = audio.waveform ?? ''
        try { decodedWave = atob(wave) } catch { decodedWave = '' }
      }
      const length = Math.max(1, Math.min(span * 0.28, (span - half * 2) * 0.42))
      const gap = half + Math.max(width * 0.028, half * 0.16)
      ctx.strokeStyle = gradientPaint(ctx, color, gradient, x, y, (gap + length) * 2, half)
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.lineWidth = Math.max(1, height * 0.0018)
      for (let channel = 0; channel < 2; channel++) {
        const origin = x + (channel === 0 ? -gap - length : gap)
        ctx.beginPath()
        let smoothed = 0
        // BasicWaveform.processWaveform from Butterchurn (MIT). Preserve each
        // channel, applying its recursive smoothing before tracing.
        for (let i = 0; i < 192; i++) {
          const t = i / 191
          const index = channel * 1024 + Math.floor(t * 1023)
          const value = decodedWave.length >= 2048 ? (decodedWave.charCodeAt(index) - 128) / 128 : 0
          smoothed = value * 0.51 + smoothed * 0.49
          const displacement = Math.sign(smoothed) * responseLevel(Math.abs(smoothed), layout.sensitivity)
          const cy = y + displacement * Math.sin(t * Math.PI) ** 0.45 * half * 0.52 * range
          if (i === 0) ctx.moveTo(origin, cy)
          else ctx.lineTo(origin + t * length, cy)
        }
        ctx.stroke()
      }
      text(ctx, layout.title, layout.subtitle, x, y + half * 1.22, span * 0.6, Math.max(8, half * 0.13))
      return
    }

    let radius = scale * 0.46
    if (shape === 'neon-ring') {
      glow(ctx, x, y, radius * 1.07, '#061524', 0.78)
      const arc = tau - 0.74
      const start = -Math.PI / 2 + 0.37
      ringBars(ctx, levels, color, gradient, x, y, radius, start, arc, 1,
        Math.max(1, radius * 0.031), 0.26 * range, auxiliary * (0.33 + pulse * 0.66), reducedQuality)
      text(ctx, layout.title, layout.subtitle, x, y - radius * 0.045, radius * 1.56, Math.max(8, radius * 0.185))
    } else if (shape === 'point-halo') {
      radius = scale * 0.48
      pointHalo ??= createPointHalo()
      const diameter = radius * 2.34
      ctx.drawImage(pointHalo.draw(diameter, seconds, bassMotion, midMotion * range, highMotion * range, color, gradient),
        x - diameter / 2, y - diameter / 2, diameter, diameter)
      const alpha = ctx.globalAlpha
      ctx.strokeStyle = gradientPaint(ctx, color, gradient, x, y, diameter, diameter, true)
      for (let layer = 0; layer < 3; layer++) {
        ctx.beginPath()
        for (let i = 0; i <= 128; i++) {
          const a = i * tau / 128
          const r = haloRadius(radius, a, seconds, bassMotion * range) - layer * radius * 0.022
          const px = x + r * Math.cos(a), py = y + r * Math.sin(a)
          if (!i) ctx.moveTo(px, py)
          else ctx.lineTo(px, py)
        }
        ctx.closePath()
        ctx.lineWidth = Math.max(1, radius * (layer === 0 ? 0.017 + bassMotion * 0.017 : 0.006))
        ctx.globalAlpha = alpha * (layer === 0 ? 1 : 0.25 / layer)
        if (!layer && auxiliary && !reducedQuality) {
          ctx.shadowBlur = radius * (0.05 + pulse * auxiliary * 0.08)
          ctx.shadowColor = angularColor(seconds * 0.3)
        }
        ctx.stroke()
        ctx.shadowBlur = 0
      }
      ctx.globalAlpha = alpha
      text(ctx, layout.title, layout.subtitle, x, y + radius * 1.20, radius * 2, Math.max(8, radius * 0.15))
    } else if (shape === 'edge-spectrum') {
      const cap = height * 0.076 * Math.min(1.45, range)
      const step = span / levels.length
      ctx.fillStyle = gradientPaint(ctx, color, gradient, x, y - cap * 0.5, span, cap)
      for (let i = 0; i < levels.length; i++) {
        const length = Math.max(height * 0.0025, cap * levels[i] ** 0.87)
        const barWidth = Math.max(0.65, step * 0.42)
        ctx.beginPath()
        ctx.roundRect(x - span / 2 + (i + 0.5) * step - barWidth / 2, y - length, barWidth, length, barWidth * 0.45)
        ctx.fill()
      }
      const saved = ctx.globalAlpha
      if (auxiliary && pulse > 0.04) {
        ctx.globalAlpha *= pulse * auxiliary
        ctx.lineWidth = Math.max(1, height * 0.0014)
        for (const side of [-1, 1]) {
          ctx.strokeStyle = shade(side > 0 ? 0.9 : 0.1)
          ctx.beginPath()
          ctx.moveTo(x + side * span * 0.49, y - height * 0.012)
          ctx.lineTo(x + side * span * 0.54, y - height * (0.09 + 0.05 * pulse))
          ctx.stroke()
        }
        ctx.globalAlpha = saved
      }
      text(ctx, layout.title, layout.subtitle, x, y - height * 0.125, span * 0.86, Math.max(8, height * 0.026))
    } else {
      const labelX = x + (x < width * 0.62 ? radius * 1.38 : -radius * 1.38)
      ctx.fillStyle = '#090b10'
      ctx.beginPath()
      ctx.arc(x, y, radius, 0, tau)
      ctx.fill()
      ctx.save()
      ctx.beginPath()
      ctx.arc(x, y, radius * 0.79, 0, tau)
      ctx.clip()
      if (background) {
        const d = radius * 1.58
        cover(ctx, background, background.width, background.height, x - d / 2, y - d / 2, d, d)
      } else {
        const fallback = ctx.createLinearGradient(x - radius, y, x + radius, y)
        fallback.addColorStop(0, shade(0.12))
        fallback.addColorStop(1, '#0b1224')
        ctx.fillStyle = fallback
        ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
      }
      ctx.restore()
      ctx.strokeStyle = '#ffffff39'
      ctx.lineWidth = Math.max(1, radius * 0.009)
      for (const ring of [0.80, 0.91, 0.945, 0.99]) {
        ctx.beginPath()
        ctx.arc(x, y, radius * ring, 0, tau)
        ctx.stroke()
      }
      ringBars(ctx, levels, color, gradient, x, y, radius, -Math.PI / 2, tau, 1.018,
        Math.max(0.8, radius * 0.016), 0.37 * range, auxiliary * pulse, reducedQuality)
      text(ctx, layout.title, layout.subtitle, labelX, y - radius * 0.07,
        Math.max(radius, (x < width * 0.62 ? width - labelX : labelX) * 0.87), Math.max(8, radius * 0.2),
        x < width * 0.62 ? 'left' : 'right')
    }

    const saved = ctx.globalAlpha
    for (const p of particles) {
      const age = (seconds - p.born) / 1.1
      const a = p.angle + age * (p.phase - 0.45) * (shape === 'record-ring' ? 0.68 : 0.25)
      const r = radius * (1.10 + age * p.distance * 0.85)
      const px = shape === 'edge-spectrum' ? x + (p.phase > 0.5 ? 1 : -1) * (0.42 + p.phase * 0.07 + age * 0.10) * span : x + Math.cos(a) * r
      const py = shape === 'edge-spectrum' ? y - height * (0.01 + age * p.distance * 0.29) : y + Math.sin(a) * r
      const size = Math.max(1.2, radius * p.size * (shape === 'neon-ring' ? 0.062 : 0.020))
      ctx.globalAlpha = saved * (1 - age) ** 1.6 * auxiliary
      ctx.strokeStyle = ctx.fillStyle = p.color
      ctx.beginPath()
      if (shape === 'neon-ring') {
        for (let i = 0; i < 3; i++) {
          const direction = i * tau / 3 + a + age * 2.9
          const vx = px + Math.cos(direction) * size, vy = py + Math.sin(direction) * size
          if (i === 0) ctx.moveTo(vx, vy)
          else ctx.lineTo(vx, vy)
        }
        ctx.closePath()
        ctx.lineWidth = Math.max(1, size * 0.10)
        ctx.stroke()
      } else {
        if (!reducedQuality) glow(ctx, px, py, size * 4.2, p.color, 0.58)
        ctx.fillStyle = p.color
        ctx.arc(px, py, size, 0, tau)
        ctx.fill()
      }
    }
    ctx.globalAlpha = saved
  }
  return { paint, dispose: () => pointHalo?.dispose() }
}

function haloRadius(radius: number, angle: number, seconds: number, bass: number) {
  return radius * (1 + bass * (0.035 + 0.115 * Math.sin(angle * 3 - seconds * 2.8) +
    0.05 * Math.sin(angle * 7 + seconds * 3.5)))
}

function ringBars(ctx: CanvasRenderingContext2D, levels: Float32Array, color: string,
  gradient: SpectrumLayout['gradient'], x: number, y: number, radius: number,
  start: number, arc: number, inner: number, width: number, amplitude: number, halo: number, reducedQuality: boolean) {
  ctx.lineCap = 'round'
  ctx.strokeStyle = gradientPaint(ctx, color, gradient, x, y, radius * 2, radius * 2, true)
  ctx.beginPath()
  for (let i = 0; i < levels.length; i++) {
    const angle = start + i * arc / (arc === tau ? levels.length : levels.length - 1)
    const dx = Math.cos(angle), dy = Math.sin(angle)
    const end = radius * (inner + 0.028 + levels[i] ** 0.83 * amplitude)
    ctx.moveTo(x + dx * radius * inner, y + dy * radius * inner)
    ctx.lineTo(x + dx * end, y + dy * end)
  }
  if (halo > 0.02) {
    const alpha = ctx.globalAlpha
    ctx.globalAlpha *= halo * 0.24
    ctx.lineWidth = width * (reducedQuality ? 2 : 3)
    if (!reducedQuality) {
      ctx.shadowBlur = radius * 0.065
      ctx.shadowColor = paletteSampler(color, gradient)(0.25)
    }
    ctx.stroke()
    ctx.shadowBlur = 0
    ctx.globalAlpha = alpha
  }
  ctx.lineWidth = width
  ctx.stroke()
}
