import { motionRange, responseLevel, sampleAudio, type SpectrumAudio, type SpectrumShape } from './audio'
import { createKaleidoscope } from './kaleidoscope'
import { createMirror } from './mirror'
import { createRipples } from './ripples'
import { createTerrain } from './terrain'
import { gradientPaint, type SpectrumGradient } from './palette'
import { createScene, isScene } from './scenes'

export interface SpectrumLayout {
  shape: SpectrumShape
  x: number
  y: number
  size: number
  sensitivity: number
  color: string
  colorMode?: 'fixed' | 'wallpaper' | 'gradient'
  gradient?: SpectrumGradient
  auxiliaryEnabled?: boolean
  auxiliaryStrength?: number
  title?: string
  subtitle?: string
}

export const presets: { id: SpectrumShape; label: string }[] = [
  { id: 'bars', label: '直立柱条' },
  { id: 'circle', label: '圆环' },
  { id: 'mirror', label: '中轴镜像' },
  { id: 'ripples', label: '低音双环' },
  { id: 'terrain', label: '频谱地形' },
  { id: 'kaleidoscope', label: '万花筒' },
  { id: 'cover-wave', label: '封面双波形' },
  { id: 'neon-ring', label: '霓虹碎片环' },
  { id: 'point-halo', label: '点阵光环' },
  { id: 'edge-spectrum', label: '底边细频谱' },
  { id: 'record-ring', label: '唱片式圆环' }
]

const gpuShapes = new Set<SpectrumShape>(['mirror', 'terrain', 'kaleidoscope'])

export function createSpectrumStage(element: HTMLCanvasElement) {
  const ctx = element.getContext('2d')!
  let shape: SpectrumShape | undefined
  let generation = -1
  let surface: HTMLCanvasElement | undefined
  let drawGpu: ReturnType<typeof createMirror> | undefined
  let ripples: ReturnType<typeof createRipples> | undefined
  let scene: ReturnType<typeof createScene> | undefined
  let kaleidoscope: ReturnType<typeof createKaleidoscope> | undefined
  let previousTime = 0
  let opacity = 0
  let lastSound = -Infinity
  let painted = false

  function releaseScene() {
    kaleidoscope?.dispose()
    kaleidoscope = undefined
    surface?.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
    surface = undefined
    drawGpu = undefined
    ripples = undefined
    scene?.dispose()
    scene = undefined
  }

  function reset() {
    releaseScene()
    shape = undefined
    lastSound = -Infinity
    previousTime = 0
    opacity = 0
    ctx.clearRect(0, 0, element.width, element.height)
    painted = false
  }

  function paint(seconds: number, audio: SpectrumAudio, options: SpectrumLayout, dragging = false,
    background?: ImageBitmap | HTMLCanvasElement, reducedQuality = false) {
    const width = element.width, height = element.height
    const shapeChanged = shape !== options.shape
    if (shapeChanged || audio.generation !== generation) {
      releaseScene()
      shape = options.shape
      generation = audio.generation
      ripples = shape === 'ripples' ? createRipples() : undefined
      lastSound = -Infinity
      if (shapeChanged) opacity = 0
    }
    const dt = previousTime ? Math.max(0.001, Math.min(0.1, seconds - previousTime)) : 1 / 30
    previousTime = seconds
    const strength = Math.max(options.shape === 'cover-wave' ? audio.waveformPeak ?? 0 : 0, ...audio.bands)
    if (strength * options.sensitivity >= 0.016) lastSound = seconds
    const audible = seconds - lastSound < 0.23
    const target = audible ? 1 : 0
    opacity += (target - opacity) * (1 - Math.exp(-dt * (audible ? 18 : 7)))
    if (opacity < 0.006 && !dragging) {
      if (painted) ctx.clearRect(0, 0, width, height)
      painted = false
      if ((surface || scene) && seconds - lastSound > 2) releaseScene()
      return false
    }
    const gain = options.sensitivity
    const bands = audio.bands.map(value => responseLevel(value, gain))
    const range = motionRange(gain)
    const x = options.x * width, y = options.y * height
    const span = width * options.size
    const radius = Math.min(width, height) * options.size * 0.32
    const gradient = options.colorMode === 'gradient' ? options.gradient : undefined
    ctx.clearRect(0, 0, width, height)
    ctx.save()
    ctx.globalAlpha = Math.max(opacity, dragging ? 0.48 : 0)
    try {
      if (isScene(options.shape)) {
        scene ??= createScene(options.shape)
        scene.paint(ctx, seconds, dt, audio, bands, options, background, reducedQuality)
      } else if (gpuShapes.has(options.shape)) {
        const full = options.shape === 'kaleidoscope'
        const terrain = options.shape === 'terrain'
        const viewWidth = full ? width : Math.max(2, Math.round(span * (terrain ? 1.3 : 1)))
        const viewHeight = full ? height : Math.max(2, Math.round(Math.min(height * Math.min(0.85, 0.72 * range),
          span * (terrain ? 0.64 : 0.47) * range)))
        if (!surface) {
          surface = document.createElement('canvas')
          surface.width = viewWidth
          surface.height = viewHeight
          if (full) kaleidoscope = createKaleidoscope(surface)
          else {
            const gl = surface.getContext('webgl2', { alpha: true, antialias: true })
            if (!gl) throw new Error('声音效果需要 WebGL2')
            drawGpu = terrain ? createTerrain(gl) : createMirror(gl)
          }
        } else if (surface.width !== viewWidth || surface.height !== viewHeight) {
          surface.width = viewWidth
          surface.height = viewHeight
          kaleidoscope?.resize()
        }
        if (surface.getContext('webgl2')?.isContextLost()) throw new Error('声音效果的图形设备已断开')
        if (full) kaleidoscope!.draw(audio.waveform, dt, options.sensitivity)
        else drawGpu!(dragging && !audible ? sampleAudio(0.13).bands : bands, dt, options.color, gradient)
        ctx.drawImage(surface, full ? 0 : x - viewWidth / 2, full ? 0 : y - viewHeight / 2)
      } else if (shape === 'ripples') {
        ripples ??= createRipples()
        const bass = Math.max(...audio.bands.slice(0, 4))
        ripples(ctx, seconds, bass, gain, x, y, radius * 1.6 * range, gradientPaint(ctx, options.color, gradient, x, y, radius * 2, radius * 2, true))
      } else if (shape === 'bars') {
        const step = span / bands.length
        const maxHeight = height * 0.23 * 0.88 * range
        ctx.fillStyle = gradientPaint(ctx, options.color, gradient, x, y - maxHeight / 2, span, maxHeight)
        bands.forEach((level, index) => {
          const barHeight = Math.max(1, maxHeight * level ** 1.3)
          ctx.fillRect(x - span / 2 + index * step, y - barHeight, step * 0.67, barHeight)
        })
      } else {
        ctx.strokeStyle = gradientPaint(ctx, options.color, gradient, x, y, radius * 2, radius * 2, true)
        ctx.lineWidth = Math.max(1.5, radius * 0.06)
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.arc(x, y, radius, 0, Math.PI * 2)
        ctx.stroke()
        ctx.beginPath()
        bands.forEach((level, index) => {
          const angle = Math.PI * (2 * index / bands.length - 0.5)
          const dx = Math.cos(angle), dy = Math.sin(angle)
          const outer = radius * (1 + 0.85 * level * range)
          ctx.moveTo(x + dx * radius, y + dy * radius)
          ctx.lineTo(x + dx * outer, y + dy * outer)
        })
        ctx.stroke()
      }
      if (dragging && !audible && shape !== 'kaleidoscope') {
        ctx.strokeStyle = options.color
        ctx.lineWidth = Math.max(1, width / 550)
        ctx.beginPath()
        ctx.arc(x, y, width * 0.012, 0, Math.PI * 2)
        ctx.stroke()
      }
      painted = true
      return true
    } finally { ctx.restore() }
  }

  return { paint, reset, opacity: () => opacity < 0.006 ? 0 : opacity }
}
