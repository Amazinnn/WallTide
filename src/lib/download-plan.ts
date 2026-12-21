/**
 * download-plan.ts — 「点下载」到底该怎么取文件，集中在一个纯函数里判定。
 *
 * 背景（ADR-0007 / ADR-0008）：现在有三类资源，取值方式与格式处置都不同，
 * 之前这段判断散在 store 里（`isPng || post.needs_session`），并带来两个隐患：
 *   1) 只按「源」判断会话取图，会把本源里 preview_only 的兜底地址也送去会话取；
 *   2) 会话取回的字节如果不转码就直接落盘，`.avif` 会顶着 `.png` 的名字写出坏文件。
 *
 * 纯函数便于单测；渲染层只负责按计划执行。
 */

import type { NormalizedPost, PostVariant } from '@/types'

export type DownloadRoute =
  /** 走浏览器会话取字节（源头被 TLS 指纹拦），随后按 ext 落盘 */
  | 'session'
  /** 走既有 Node 流式下载（有 Range 续传、进度事件） */
  | 'stream'

export interface DownloadPlan {
  route: DownloadRoute
  /** 取回字节后是否需要转成 PNG（AVIF 等浏览器能解、主进程解不了的格式） */
  convertToPng: boolean
  /** 最终落盘扩展名（含点） */
  saveExt: string
  /** 为什么这样走（便于失败时给出可读原因与排障） */
  reason: string
  /** 实际要取的地址（选档时为该档地址，未选档时等于 `full_url`） */
  url: string | null
  /** 选的哪个档（未选档为 null）；文件名用它区分，避免同条目多档互相覆盖 */
  variant: PostVariant | null
}

const PNG_CONVERT_EXTS = ['.avif']

/** 从 URL / 显式声明里取扩展名（含点，小写）；取不到返回空串 */
export function extOf(url: string | null | undefined, declared?: string | null): string {
  if (declared && /^\.[a-z0-9]+$/i.test(declared)) return declared.toLowerCase()
  if (!url) return ''
  const m = /\.([a-z0-9]+)(?:\?|$)/i.exec(String(url).split('?')[0])
  return m ? '.' + m[1].toLowerCase() : ''
}

/* ------------------------------------------------------------------------- *
 * 下载质量（ADR-0022）：全局唯一的一档「下载档位上限」，替代条目级档位控件。
 *
 * 判定口径三句话：
 *   · `max` = 不设上限 = 不传 variant = 直接下 `full_url`（与引入质量前逐字节一致）；
 *   · 其余 = 「不超过上限的**最大**档」，上限用**短边** `min(w,h)` 与 1080/1440/2160 比；
 *   · 该条目所有档都超过上限 → 退到**短边最小**的那一档（不返回 null，避免“选了等于没选”）。
 * 短边而非长边/宽度：竖图壁纸不会因为高度 2436 就被判超 1080p，超宽档 3440×1440 也能归到 2K。
 * ------------------------------------------------------------------------- */

export type QualityTarget = 'max' | '4k' | '2k' | '1080p'

/** 各档的短边上限；`max` 不在表内（它表示不设上限） */
export const QUALITY_CAP: Record<Exclude<QualityTarget, 'max'>, number> = {
  '4k': 2160,
  '2k': 1440,
  '1080p': 1080
}

/** 档位的短边（min(宽,高)）；宽高非法返回 0（0×0 档因此天然不参与比较） */
export function shortEdge(v: Pick<PostVariant, 'width' | 'height'>): number {
  const w = Number(v?.width)
  const h = Number(v?.height)
  if (!(w > 0) || !(h > 0)) return 0
  return Math.min(w, h)
}

/**
 * 下载质量 → 该条目该下哪一档。
 *
 * 返回 `null` 有两种含义，且**都表示「不传 variant」**：
 *   1. 质量是 `max`（下 `full_url`，即该源当下能取到的最高档）；
 *   2. 该条目没有可用档位（无分档源 / 补档失败）。
 * 所以调用方拿到 null 就照旧走 `full_url`，不需要再分支。
 */
export function pickVariantForQuality(
  variants: PostVariant[] | undefined | null,
  target: QualityTarget
): PostVariant | null {
  if (target === 'max') return null
  if (!Array.isArray(variants) || !variants.length) return null

  const cap = QUALITY_CAP[target]
  // 宽高非法的档不参与（与 pickMaxVariant 同一纪律：0×0 是毒）
  const usable = variants.filter((v) => !!v && !!v.url && shortEdge(v) > 0)
  if (!usable.length) return null

  const withinCap = usable.filter((v) => shortEdge(v) <= cap)
  const pool = withinCap.length ? withinCap : usable

  let best = pool[0]
  for (const v of pool.slice(1)) {
    const a = { se: shortEdge(best), area: Number(best.width) * Number(best.height), w: Number(best.width) }
    const b = { se: shortEdge(v), area: Number(v.width) * Number(v.height), w: Number(v.width) }
    // 不超过上限组：短边越大越好 → 面积越大越好 → 同面积取宽大者
    // 全部超上限组：短边越小越好（离上限最近）→ 再按面积取小 → 同面积取宽小者
    const better = withinCap.length
      ? b.se > a.se || (b.se === a.se && (b.area > a.area || (b.area === a.area && b.w > a.w)))
      : b.se < a.se || (b.se === a.se && (b.area < a.area || (b.area === a.area && b.w < a.w)))
    if (better) best = v
  }
  return best
}

/**
 * 是否需要为此条目补拉一次详情来拿真档位。
 *
 * 只有三种情况同时成立才值得多发一次请求：
 *   ① 质量不是 `max`（`max` 直接下 full_url，不需要档位）；
 *   ② 该源清单声明了 `hasVariants`（无分档源永远补不出档）；
 *   ③ 手里没有可用档位（0 档或仅 1 档 —— 单档等于没得选）。
 *
 * 实测需要补档的正是这一批：pixiv 列表 0 档、wallpaperscraft 第 5 条起单档、
 * wallpaperswide 第 4 条起单档。
 */
export function needsVariantLookup(
  variants: PostVariant[] | undefined | null,
  target: QualityTarget,
  sourceHasVariants: boolean
): boolean {
  if (target === 'max') return false
  if (!sourceHasVariants) return false
  const n = Array.isArray(variants) ? variants.filter((v) => !!v && !!v.url && shortEdge(v) > 0).length : 0
  return n <= 1
}

/**
 * 悬停气泡用的分辨率串（`3840×2160`）。取不到真像素返回 `null`，
 * 调用方据此决定只写「下载」——不编造尺寸。
 *
 * `post` 的 width/height 只在完全没有档位时用作该资源的真实尺寸兜底。
 */
export function dimsLabel(
  variant: PostVariant | null,
  post: { width: number | null; height: number | null }
): string | null {
  const v = variant && shortEdge(variant) > 0 ? variant : null
  if (v) return `${v.width}×${v.height}`
  const w = Number(post?.width)
  const h = Number(post?.height)
  if (w > 0 && h > 0) return `${w}×${h}`
  return null
}

/** 按像素面积取最大档（同宽不同高时按面积判，不能只比宽度） */
export function pickMaxVariant(variants: PostVariant[] | undefined | null): PostVariant | null {
  if (!Array.isArray(variants) || !variants.length) return null
  let best: PostVariant | null = null
  for (const v of variants) {
    if (!v || !(Number(v.width) > 0) || !(Number(v.height) > 0)) continue
    if (!best || Number(v.width) * Number(v.height) > Number(best.width) * Number(best.height)) best = v
  }
  return best
}

/**
 * 决定下载计划。
 *
 * @param post               条目
 * @param sourceNeedsSession 该**源**是否整体需要浏览器会话（registry 的 needsSession）
 * @param variant            用户选定的分辨率档（ADR-0013）；缺省时取 `full_url`（= 最大档），
 *                           行为与引入多档之前逐字节一致
 */
export function planDownload(
  post: Pick<NormalizedPost, 'full_url' | 'asset_kind' | 'asset_ext' | 'is_video'> & {
    variants?: PostVariant[]
  },
  sourceNeedsSession: boolean,
  variant?: PostVariant | null
): DownloadPlan {
  // 选档后，地址与扩展名都跟着所选档走；不选档沿用 full_url + asset_ext
  const chosen = variant && variant.url ? variant : null
  const url = chosen ? chosen.url : post.full_url
  const ext = chosen ? extOf(chosen.url, chosen.ext) : extOf(post.full_url, post.asset_ext)
  const isPreviewOnly = post.asset_kind === 'preview_only'

  // 1) AVIF 一律要转 PNG（nativeImage 解不了，只有渲染层 canvas 能解）
  const convertToPng = PNG_CONVERT_EXTS.includes(ext)

  // 2) 会话取图只用于「该源确实需要会话」且「这条确实有原图」的情况。
  //    preview_only 的条目即便来自需要会话的源，也不该为它起隐藏窗口 ——
  //    那只会慢，而且拿到的还是预览档。
  const route: DownloadRoute = sourceNeedsSession && !isPreviewOnly ? 'session' : 'stream'

  // 3) 落盘扩展名：转 PNG 就是 .png；否则用真实扩展名，没有就按视频/图片兜底
  const saveExt = convertToPng ? '.png' : ext || (post.is_video ? '.mp4' : '.jpg')

  const reason = convertToPng
    ? 'AVIF 需在渲染层转 PNG 后落盘'
    : route === 'session'
      ? '该源原图被反爬按 TLS 指纹拦截，需经浏览器会话取字节'
      : chosen
        ? `按所选档 ${chosen.width}×${chosen.height} 下载`
        : '常规 Node 流式下载'

  return { route, convertToPng, saveExt, reason, url, variant: chosen }
}
