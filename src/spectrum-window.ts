import { createSpectrumStage, type SpectrumLayout } from './lib/spectrum/stage'
import { createLiveSpectrumInput, needsWaveform, sampleAudio, spectrumFrameInterval, type SpectrumAudio } from './lib/spectrum/audio'
import { createSpectrumBackground } from './lib/spectrum/background'

type Frame = { layout: SpectrumLayout; audio?: SpectrumAudio; test?: boolean; reducedQuality?: boolean;
  poster?: true | { from: number; to: number; channel?: 'left' | 'right' | 'mono' } }
declare global {
  interface Window { spectrumHost: {
  listen(callback: (frame: Frame | null) => void): void
  background(callback: (bytes: ArrayBuffer | null) => void): void
  painted(active: boolean, opacity?: number): void
  failed(error: string): void
  } }
}
const bridge = window.spectrumHost
const canvas = document.querySelector('canvas')!
const stage = createSpectrumStage(canvas)
let paintRequest = 0
let nextFrame: Frame
const liveInput = createLiveSpectrumInput()
let lastPaint = -Infinity
let background: ImageBitmap | undefined
const wallpaper = createSpectrumBackground(image => { background = image })
bridge.background(bytes => { void wallpaper.update(bytes) })

let posterImage: HTMLCanvasElement | undefined
function exampleImage() {
  if (posterImage) return posterImage
  const image = posterImage = document.createElement('canvas')
  image.width = 480
  image.height = 204
  const ctx = image.getContext('2d')!
  const sky = ctx.createLinearGradient(0, 0, 380, 204)
  sky.addColorStop(0, '#10192c')
  sky.addColorStop(0.57, '#293d60')
  sky.addColorStop(1, '#80627b')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, 480, 204)
  ctx.fillStyle = '#ffd2a7'
  ctx.beginPath()
  ctx.arc(276, 86, 25, 0, 2 * Math.PI)
  ctx.fill()
  for (let layer = 0; layer < 4; layer++) {
    ctx.fillStyle = ['#4b547a', '#333d60', '#242e4e', '#111b2c'][layer]
    ctx.beginPath()
    ctx.moveTo(0, 204)
    for (let x = 0; x <= 480; x += 8) {
      const y = 119 + layer * 19 + Math.sin(x * 0.029 + layer * 1.62) * 16 +
        Math.sin(x * 0.069 + layer * 0.93) * 7
      ctx.lineTo(x, y)
    }
    ctx.lineTo(480, 204)
    ctx.fill()
  }
  return image
}

bridge.listen(frame => {
  if (!frame) {
    cancelAnimationFrame(paintRequest)
    paintRequest = 0
    lastPaint = -Infinity
    liveInput.reset()
    stage.reset()
    return
  }
  nextFrame = frame
  if (frame.audio) liveInput.push(frame.audio, performance.now())
  if (!paintRequest) paintRequest = requestAnimationFrame(paint)
})

function paint(time: number) {
  paintRequest = 0
  const { layout, test, audio, poster, reducedQuality } = nextFrame
  const animated = !poster && !test && !!audio
  if (animated && time - lastPaint < spectrumFrameInterval) {
    paintRequest = requestAnimationFrame(paint)
    return
  }
  lastPaint = time
  const width = Math.round(innerWidth * devicePixelRatio)
  if (canvas.width !== width) canvas.width = width
  const height = Math.round(innerHeight * devicePixelRatio)
  if (canvas.height !== height) canvas.height = height
  try {
    if (poster) {
      canvas.width = 480
      canvas.height = 204
      stage.reset()
      const { from, to, channel } = poster === true ? { from: 5.8, to: 7.4 } : poster
      for (let frame = 0; frame < Math.round((to - from) * 30); frame++) {
        const seconds = from + (frame + 1) / 30
        const input = sampleAudio(seconds, needsWaveform(layout.shape))
        if (channel && input.waveform) {
          const wave = atob(input.waveform)
          const left = wave.slice(0, 1024), right = wave.slice(1024)
          const quiet = String.fromCharCode(128).repeat(1024)
          input.waveform = btoa(channel === 'left' ? left + quiet : channel === 'right' ? quiet + right : left + left)
        }
        stage.paint(seconds, input, layout, false, background ?? exampleImage())
      }
      bridge.painted(true)
      return
    }
    const source = test ? sampleAudio(0.07, needsWaveform(layout.shape)) : liveInput.read(time)
    const active = Boolean(source && stage.paint(time / 1000, source, layout, false, background, reducedQuality))
    bridge.painted(active, layout.shape === 'record-ring' ? stage.opacity() : 0)
    if (active && animated) paintRequest = requestAnimationFrame(paint)
  } catch (error) {
    bridge.failed((error as Error).message)
  }
}
