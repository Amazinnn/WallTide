/**
 * image.ts — AVIF 等浏览器可解、但主进程 nativeImage 解不了的格式转 PNG。
 *
 * 为什么必须放在渲染进程（ADR-0007 / design D3）：
 *   `nativeImage.createFromBuffer(avifBytes)` 实测返回空图（0×0），主进程解不了 AVIF；
 *   而 Chromium 的解码器就在渲染进程里，`<img>` + canvas 是现成能力，且零新依赖。
 *
 * 纪律：
 *   · 只做「解码 + 重编码」，不缩放、不裁切、不加滤镜 —— 像素必须保真；
 *   · 失败要抛可读错误，由调用方落成下载任务的失败原因，绝不落一个坏文件。
 */

export interface PngResult {
  /** PNG 字节（可直接交给主进程写盘） */
  bytes: ArrayBuffer
  /** 资源真实像素（不是源站声明的尺寸） */
  width: number
  height: number
}

/** 判断一个地址/扩展名是否需要走「渲染层转码」链路 */
export function needsPngConversion(url: string | null | undefined, assetExt?: string | null): boolean {
  const ext = (assetExt || '').toLowerCase() || (url ? (/(\.[a-z0-9]+)(?:\?|$)/i.exec(url)?.[1]?.toLowerCase() ?? '') : '')
  return ext === '.avif'
}

/**
 * 把图片字节解码并重编码为 PNG。
 * @param bytes 原始图片字节（AVIF/WebP 等浏览器支持的格式都可以）
 * @param mime  原始 MIME（可由响应头得到；缺省时按 avif 处理）
 */
export async function imageToPng(bytes: ArrayBuffer, mime = 'image/avif'): Promise<PngResult> {
  if (!bytes || !bytes.byteLength) throw new Error('资源为空，无法转码')

  const blob = new Blob([bytes], { type: mime })
  const url = URL.createObjectURL(blob)
  try {
    const img = await loadImage(url)
    const width = img.naturalWidth
    const height = img.naturalHeight
    if (!width || !height) throw new Error('解码失败：图片尺寸为 0')

    // OffscreenCanvas 优先（不建 DOM，不触发重排）；不可用时退回普通 canvas
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('无法创建 2D 上下文')
      ctx.drawImage(img, 0, 0)
      const blobOut = await canvas.convertToBlob({ type: 'image/png' })
      return { bytes: await blobOut.arrayBuffer(), width, height }
    }

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建 2D 上下文')
    ctx.drawImage(img, 0, 0)
    const blobOut = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png')
    })
    return { bytes: await blobOut.arrayBuffer(), width, height }
  } finally {
    URL.revokeObjectURL(url)
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片解码失败（该格式可能不被当前运行时支持）'))
    img.src = src
  })
}
