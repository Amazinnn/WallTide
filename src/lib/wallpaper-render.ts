/** 壁纸渲染层合成：转码 + 滤镜 + 叠加（ADR-0028 D7）
 *
 * 为什么在渲染层：主进程 nativeImage 解不了 webp/avif（实测 webp 返回空图），
 * 而 Chromium 的 canvas 什么都能解。
 *
 * 原生填充模式由 Windows 缩放。模糊补边需要合成屏幕比例的壁纸。
 */
import type { WallpaperFillMode, WallpaperFilters, WallpaperRenderRequest } from '@/lib/ipc'

/** 默认滤镜：必须与 electron/wallpaper/pipeline.cjs 的 DEFAULT_FILTERS 一致 */
export const DEFAULT_FILTERS: WallpaperFilters = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  blur: 0,
  grayscale: 0,
  vignette: 0,
  noise: 0,
  clock: false,
  text: '',
  // 覆盖层锚点（百分比）：默认右下角，可在壁纸页拖拽
  overlayX: 0.92,
  overlayY: 0.93
}

/** 单边最长边上限：8K 图在 canvas 里全尺寸处理会吃掉几百 MB 显存 */
const MAX_EDGE = 5120

export function previewImageRect(
  width: number, height: number, sourceWidth: number, sourceHeight: number,
  fill: WallpaperFillMode, screenScale: number
) {
  const scale = fill === 'blurred-sides' ? height / sourceHeight
    : fill === 'center' || fill === 'tile' ? screenScale
      : (fill === 'fit' ? Math.min : Math.max)(width / sourceWidth, height / sourceHeight)
  const w = fill === 'stretch' ? width : sourceWidth * scale
  const h = fill === 'stretch' ? height : sourceHeight * scale
  return { x: fill === 'tile' ? 0 : (width - w) / 2, y: fill === 'tile' ? 0 : (height - h) / 2, w, h }
}

async function blobToImage(blob: Blob): Promise<ImageBitmap> {
  return await createImageBitmap(blob)
}

/**
 * 拼 CSS filter 字符串。
 * brightness/contrast/saturation 用百分比偏移，temperature 用 sepia+hue-rotate 近似色温，
 * blur 用 px。grayscale 单独通道。
 *
 * 导出是为了让设置界面的 16:9 预览与真实合成**用同一套算法** ——
 * 预览和成品不一致比没有预览更糟。
 */
export function cssFilter(f: WallpaperFilters): string {
  const parts: string[] = []
  if (f.brightness) parts.push(`brightness(${(100 + f.brightness).toFixed(1)}%)`)
  if (f.contrast) parts.push(`contrast(${(100 + f.contrast).toFixed(1)}%)`)
  if (f.saturation) parts.push(`saturate(${(100 + f.saturation).toFixed(1)}%)`)
  if (f.grayscale) parts.push(`grayscale(${Math.min(100, Math.max(0, f.grayscale))}%)`)
  if (f.blur) parts.push(`blur(${Math.max(0, f.blur).toFixed(2)}px)`)
  if (f.temperature) {
    // 正=偏暖（往黄红），负=偏冷（往蓝）。用 sepia + hue-rotate 做近似。
    const t = Math.max(-100, Math.min(100, f.temperature))
    if (t > 0) {
      parts.push(`sepia(${(t * 0.5).toFixed(1)}%)`)
      parts.push(`saturate(${(100 + t * 0.4).toFixed(1)}%)`)
      parts.push(`hue-rotate(${(-t * 0.12).toFixed(1)}deg)`)
    } else {
      const a = -t
      parts.push(`hue-rotate(${(a * 0.35).toFixed(1)}deg)`)
      parts.push(`saturate(${(100 + a * 0.15).toFixed(1)}%)`)
    }
  }
  return parts.length ? parts.join(' ') : 'none'
}

/** 加暗角（径向渐变） */
function drawVignette(ctx: CanvasRenderingContext2D, w: number, h: number, amount: number) {
  if (!amount) return
  const a = Math.min(100, Math.max(0, amount)) / 100
  const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.25, w / 2, h / 2, Math.max(w, h) * 0.72)
  g.addColorStop(0, 'rgba(0,0,0,0)')
  g.addColorStop(1, `rgba(0,0,0,${(0.85 * a).toFixed(3)})`)
  ctx.save()
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
  ctx.restore()
}

/** 加噪点。用小块 tile 平铺，避免逐像素写满整张 8K */
function drawNoise(ctx: CanvasRenderingContext2D, w: number, h: number, amount: number) {
  if (!amount) return
  const a = Math.min(100, Math.max(0, amount)) / 100
  const tile = document.createElement('canvas')
  tile.width = 128
  tile.height = 128
  const tctx = tile.getContext('2d')
  if (!tctx) return
  const img = tctx.createImageData(128, 128)
  for (let i = 0; i < img.data.length; i += 4) {
    const v = (Math.random() * 255) | 0
    img.data[i] = v
    img.data[i + 1] = v
    img.data[i + 2] = v
    img.data[i + 3] = Math.round(26 * a)
  }
  tctx.putImageData(img, 0, 0)
  ctx.save()
  ctx.globalCompositeOperation = 'overlay'
  const pattern = ctx.createPattern(tile, 'repeat')
  if (pattern) {
    ctx.fillStyle = pattern
    ctx.fillRect(0, 0, w, h)
  }
  ctx.restore()
}

/**
 * 时钟 + 自定义文字，位置由百分比坐标决定（与预览框用同一套语义）。
 *
 * 预览里叠加层以「内容右下角」为锚点，这里必须一致：
 * 画文本时用 textAlign=right / textBaseline=bottom，锚点就是 (ax, ay)。
 * 默认 0.92/0.93 即右下角，和旧行为视觉上一致，但用户可以拖到任何地方。
 */
function drawOverlays(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  f: WallpaperFilters
) {
  const lines: string[] = []
  if (f.clock) {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    lines.push(`${pad(d.getHours())}:${pad(d.getMinutes())}`)
  }
  if (f.text && f.text.trim()) lines.push(f.text.trim())
  if (!lines.length) return

  const unit = Math.min(w, h)
  const mainSize = Math.round(unit * 0.045)
  const subSize = Math.round(unit * 0.022)

  // 钳到 [0,1]：越界会把文字画到画面外，用户再也找不回来
  const ax = Math.min(1, Math.max(0, Number(f.overlayX ?? 0.92))) * w
  const ay = Math.min(1, Math.max(0, Number(f.overlayY ?? 0.93))) * h

  ctx.save()
  ctx.textAlign = 'right'
  ctx.textBaseline = 'bottom'
  ctx.shadowColor = 'rgba(0,0,0,0.55)'
  ctx.shadowBlur = Math.round(unit * 0.012)
  ctx.shadowOffsetY = Math.round(unit * 0.003)
  let y = Math.max(lines.length > 1 ? mainSize + subSize * 1.6 : f.clock ? mainSize : subSize, ay)
  // 从下往上排：自定义文字在下，时钟在上（视觉重心更稳）
  for (let i = lines.length - 1; i >= 0; i--) {
    const isClock = f.clock && i === 0 && lines[i].includes(':')
    ctx.font = `${isClock ? '300' : '400'} ${isClock ? mainSize : subSize}px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif`
    ctx.fillStyle = 'rgba(255,255,255,0.92)'
    ctx.fillText(lines[i], Math.max(ax, Math.min(w, ctx.measureText(lines[i]).width)), y, w)
    y -= isClock ? mainSize * 1.15 : subSize * 1.6
  }
  ctx.restore()
}

/** 是否一切默认（能省掉整趟 canvas 处理） */
export function isDefaultFilters(f: WallpaperFilters | null | undefined): boolean {
  if (!f) return true
  if (f.clock) return false
  if (f.text && f.text.trim()) return false
  const keys: Array<keyof WallpaperFilters> = [
    'brightness',
    'contrast',
    'saturation',
    'temperature',
    'blur',
    'grayscale',
    'vignette',
    'noise'
  ]
  return keys.every((k) => !Number(f[k] ?? 0))
}

export function paintWallpaper(
  ctx: CanvasRenderingContext2D, image: CanvasImageSource, w: number, h: number, f: WallpaperFilters,
  blurScale = 1
) {
  ctx.save()
  ctx.beginPath()
  ctx.rect(0, 0, w, h)
  ctx.clip()
  ctx.filter = cssFilter({ ...f, blur: f.blur * blurScale })
  ctx.drawImage(image, 0, 0, w, h)
  ctx.filter = 'none'
  drawVignette(ctx, w, h, f.vignette)
  drawNoise(ctx, w, h, f.noise)
  drawOverlays(ctx, w, h, f)
  ctx.restore()
}

export function paintWallpaperWithBlurredSides(
  ctx: CanvasRenderingContext2D, image: CanvasImageSource,
  rect: { x: number; y: number; w: number; h: number },
  filters: WallpaperFilters, blurScale: number
) {
  if (rect.x > 0) {
    const sample = document.createElement('canvas')
    sample.height = 256
    sample.width = Math.max(16, Math.min(512, Math.round(sample.height * rect.w / rect.h)))
    const sampleCtx = sample.getContext('2d')
    if (sampleCtx) {
      const { width, height } = sample
      const margin = height * 0.15
      sampleCtx.filter = cssFilter({ ...filters, blur: height * 0.045 })
      sampleCtx.drawImage(image, -margin, -margin, width + 2 * margin, height + 2 * margin)
      const strip = Math.max(1, Math.round(width * 0.18))
      const right = rect.x + rect.w
      ctx.drawImage(sample, 0, 0, strip, height, 0, 0, rect.x + 1, rect.h)
      ctx.drawImage(sample, width - strip, 0, strip, height, right - 1, 0, ctx.canvas.width - right + 1, rect.h)
    }
  }
  ctx.save()
  ctx.translate(rect.x, rect.y)
  paintWallpaper(ctx, image, rect.w, rect.h, filters, blurScale)
  ctx.restore()
}

/**
 * 把原图字节合成成 JPEG。
 *
 * @param bytes   原图字节（可能是 webp/avif/gif 等 canvas 才能解的格式）
 * @param filters 滤镜参数；null 或全默认时只做格式转码
 * @returns JPEG 字节；解码失败抛错（调用方会记「渲染层合成失败」）
 */
export async function composeWallpaper(
  bytes: ArrayBuffer,
  filters: WallpaperFilters | null,
  blurredSides?: WallpaperRenderRequest['blurredSides']
): Promise<ArrayBuffer> {
  const f = { ...DEFAULT_FILTERS, ...(filters || {}) }
  const bitmap = await blobToImage(new Blob([bytes]))

  // 超大图先缩到上限，否则 8K 图会让 canvas 直接分配失败
  let w = blurredSides?.width ?? bitmap.width
  let h = blurredSides?.height ?? bitmap.height
  const scale = Math.min(1, MAX_EDGE / Math.max(w, h))
  if (scale < 1) {
    w = Math.max(1, Math.round(w * scale))
    h = Math.max(1, Math.round(h * scale))
  }

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bitmap.close()
    throw new Error('拿不到 2D 上下文')
  }

  if (blurredSides) {
    const rect = previewImageRect(w, h, bitmap.width, bitmap.height, 'blurred-sides', 1)
    const sourceScale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    paintWallpaperWithBlurredSides(ctx, bitmap, rect, f, rect.w / (bitmap.width * sourceScale))
  } else {
    paintWallpaper(ctx, bitmap, w, h, f)
  }
  bitmap.close()

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
  )
  // 及时释放大画布
  canvas.width = 0
  canvas.height = 0
  if (!blob) throw new Error('canvas 转 JPEG 失败')
  return await blob.arrayBuffer()
}

/**
 * 装一次全局监听：主进程请求合成 → 回传结果。
 * 必须在应用启动时调用且只调一次（重复装会重复回传，主进程会报「没有等待中的请求」）。
 */
export function installWallpaperComposer(): () => void {
  const a = (window as unknown as { api?: Record<string, unknown> }).api
  if (!a || typeof a.onWallpaperRenderRequest !== 'function') return () => {}
  const api = a as {
    onWallpaperRenderRequest: (cb: (req: WallpaperRenderRequest) => void) => () => void
    wallpaperRenderResult: (p: {
      id: number
      ok: boolean
      bytes?: ArrayBuffer
      error?: string
    }) => Promise<unknown>
  }

  return api.onWallpaperRenderRequest((req) => {
    void (async () => {
      try {
        const out = await composeWallpaper(req.bytes, req.filters, req.blurredSides)
        await api.wallpaperRenderResult({ id: req.id, ok: true, bytes: out })
      } catch (e) {
        await api.wallpaperRenderResult({
          id: req.id,
          ok: false,
          error: String((e as Error)?.message || e)
        })
      }
    })()
  })
}
