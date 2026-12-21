/** window.api 类型声明与轻封装 */
import type { NormalizedPost, PostVariant, SourceResult, DownloadTask, FollowEntry } from '@/types'
import type { SpectrumAudio, SpectrumShape } from './spectrum/audio'
import type { SpectrumGradient } from './spectrum/palette'

export interface StartupSettings {
  windows: boolean
  loginAvailable: boolean
  openAtLogin: boolean
  trayResident: boolean
}

export interface WallpaperApi {
  search(payload: { query: unknown; sources: string[] }): Promise<SourceResult[]>
  detail(source: string, postId: string): Promise<NormalizedPost>
  authorWorks(source: string, uploader: string, page: number): Promise<SourceResult>
  gateState(): Promise<Record<string, { backingOff: boolean; until: number }>>
  probeSize(url: string, source?: string): Promise<{ bytes: number | null }>
  fetchPreview(url: string, source: string, requestId?: string): Promise<{ ok: boolean; deferred?: boolean; error?: string; bytes?: ArrayBuffer; contentType?: string }>
  cancelPreview?(requestId: string): void
  /** 源清单快照（ADR-0016）：前端不再硬编码源 id/名称/能力边界/代理默认值 */
  sourcesList(): Promise<Array<{ id: string; name: string; caps: unknown; defaultProxy: boolean; loadError: string | null }>>
  onSourcesChanged(cb: () => void): () => void
  sourceOptions(): Promise<Record<string, { useProxy?: boolean }>>
  setSourceProxy(source: string, on: boolean): Promise<unknown>
  setProxyUrl(url: string): Promise<unknown>
  proxyUrl(): Promise<string>
  download(post: NormalizedPost, variant?: PostVariant | null): Promise<DownloadTask>
  /** 批量入队（ADR-0023）：逐个按 id 幂等去重，返回 added/skipped 计数 */
  downloadMany(items: Array<{ post: NormalizedPost; variant?: PostVariant | null }>): Promise<{ added: number; skipped: number; tasks: DownloadTask[] }>
  /** 取消未开始：只移出 queued，不新增终结态、不碰 downloading */
  downloadCancelQueued(): Promise<{ ok: boolean; removed: number }>
  downloads(): Promise<DownloadTask[]>
  downloadRetry(id: string): Promise<unknown>
  downloadClearDone(): Promise<unknown>
  /** 保存位置（ADR-0026）：查当前 / 弹框选 / 显式设置（null 表示恢复默认） */
  downloadDir(): Promise<string>
  downloadPickDir(): Promise<{ ok: boolean; dir?: string; error?: string; canceled?: boolean }>
  downloadSetDir(dir: string | null): Promise<{ ok: boolean; dir?: string; error?: string }>
  /** AVIF→PNG 链路：主进程取原始字节（按源限速/代理/Referer），渲染层转码 */
  downloadFetchBytes(url: string, source: string): Promise<{ ok: boolean; error?: string; bytes?: ArrayBuffer; contentType?: string | null; size?: number }>
  downloadSave(post: NormalizedPost, bytes: ArrayBuffer, ext: string, variant?: PostVariant | null): Promise<{ ok: boolean; error?: string | null; task?: DownloadTask }>
  onMainError(cb: (message: string) => void): () => void
  onDownloads(cb: (snapshot: DownloadTask[]) => void): () => void
  favorite(post: NormalizedPost, folder?: string): Promise<unknown>
  unfavorite(post: NormalizedPost, folder?: string): Promise<unknown>
  favoriteIds(): Promise<string[]>
  favoriteFolders(id: string): Promise<{ folders: string[]; selected: string[] }>
  setFavoriteFolders(post: Pick<NormalizedPost, 'source' | 'source_id'>, folders: string[]): Promise<{ ok: boolean; error?: string }>
  folders(): Promise<Array<{ name: string; count: number; sortOrder: number; cover: string | null }>>
  favorites(folder?: string): Promise<Array<{ id: string; folder: string; added_at: number; post: NormalizedPost }>>
  moveFavorite(id: string, from: string, to: string): Promise<unknown>
  /** mode 必填：'move-to-default' 把条目搬去默认夹，'delete-all' 连条目一起删 */
  deleteFolder(folder: string, mode: 'move-to-default' | 'delete-all'): Promise<unknown>
  createFolder(name: string): Promise<{ ok: boolean; name?: string; created?: boolean; error?: string }>
  renameFolder(from: string, to: string): Promise<{ ok: boolean; name?: string; merged?: boolean; error?: string }>
  reorderFolders(names: string[]): Promise<{ ok: boolean; count?: number; error?: string }>
  follow(f: { source: string; uploader: string; display?: string; avatar?: string }): Promise<unknown>
  unfollow(f: { source: string; uploader: string }): Promise<unknown>
  follows(source?: string): Promise<FollowEntry[]>
  recordInteraction(post: NormalizedPost, kind: string, weight: number): Promise<unknown>
  interactions(): Promise<Array<{ post_id: string; kind: string; weight: number; at: number }>>
  clearProfile(): Promise<unknown>
  getSetting<T>(key: string, dflt: T): Promise<T>
  setSetting(key: string, value: unknown): Promise<unknown>
  openExternal(url: string): Promise<void>
  windowMin(): void
  startupSettings(): Promise<StartupSettings>
  setStartupSetting(key: 'openAtLogin' | 'trayResident', value: boolean): Promise<StartupSettings>
  onWindowShown(listener: () => void): () => void
  windowMax(): void
  windowClose(): void
  // 壁纸域（ADR-0028）。非 Windows 时主进程不注册通道，先看 state().available
  wallpaperState(): Promise<WallpaperState>
  wallpaperRecordPreview(mode: WallpaperMode): Promise<ArrayBuffer | null>
  wallpaperChoices(folder: string): Promise<{ images: WallpaperImage[]; randomFirst: WallpaperImage | null; skippedVideo: number }>
  wallpaperOriginalPreview(selection: { folder: string; imageId: string; localOnly?: boolean }): Promise<{ ok: true; bytes: ArrayBuffer; localVariant: boolean } | { ok: false; error: string }>
  wallpaperNext(): Promise<{ ok: boolean; error?: string; state: WallpaperState }>
  /** 上一张：用历史栈回退（随机模式下不能靠 seed 反推） */
  wallpaperPrevious(): Promise<{ ok: boolean; error?: string; state: WallpaperState }>
  /** 主屏信息：预览框按真实比例画 */
  wallpaperScreen(): Promise<WallpaperScreen>
  wallpaperSpectrumApply(draft: WallpaperSpectrum): Promise<{ ok: boolean; error?: string; state: WallpaperState }>
  wallpaperSpectrumPreview(enabled: boolean, waveform?: boolean): Promise<{ ok: boolean; error?: string }>
  wallpaperSpectrumBackground(cover?: boolean | 'record'): Promise<{ bytes: ArrayBuffer | null; fill: string }>
  onWallpaperBands(cb: (frame: SpectrumAudio) => void): () => void
  wallpaperPause(): Promise<WallpaperState>
  wallpaperResume(): Promise<WallpaperState>
  wallpaperApplyNow(draft: WallpaperDraft): Promise<{ ok: boolean; error?: string; state: WallpaperState }>
  wallpaperReloadItems(): Promise<{ ok: boolean; count: number; state: WallpaperState }>
  wallpaperCacheClear(): Promise<{ removed: number; freedBytes: number; state: WallpaperState }>
  wallpaperCacheGc(): Promise<{ removed: number; freedBytes: number; keptBytes: number; state: WallpaperState }>
  wallpaperOpenFolder(): Promise<{ ok: boolean; error?: string }>
  wallpaperRenderResult(payload: { id: number; ok: boolean; bytes?: ArrayBuffer; error?: string }): Promise<{ ok: boolean; error?: string }>
  onWallpaperRenderRequest(cb: (req: WallpaperRenderRequest) => void): () => void
  onWallpaperState(cb: (s: WallpaperState) => void): () => void
  onWallpaperOpenPage(cb: () => void): () => void
}

/** 滤镜参数：与 electron/wallpaper/pipeline.cjs 的 DEFAULT_FILTERS 对齐 */
export interface WallpaperFilters {
  brightness: number
  contrast: number
  saturation: number
  temperature: number
  blur: number
  grayscale: number
  vignette: number
  noise: number
  clock: boolean
  text: string
  /** 覆盖层锚点（百分比 0–1）。参与合成指纹：位置变了成品像素就变了 */
  overlayX: number
  overlayY: number
}

export type WallpaperFillMode = 'fill' | 'fit' | 'stretch' | 'tile' | 'center' | 'span' | 'blurred-sides'
export type WallpaperMode = 'single' | 'rotation'

export interface WallpaperImage {
  id: string
  url: string
  width?: number
  height?: number
  cacheKey?: string
}

interface WallpaperLook {
  folder: string
  fillMode: WallpaperFillMode
  filters: WallpaperFilters | null
}

export interface WallpaperDraft extends WallpaperLook {
  mode: WallpaperMode
  imageId: string
  intervalSec: number
  order: 'sequential' | 'random'
  transition?: WallpaperTransition
}

export interface WallpaperTransition {
  style: 'none' | 'fade' | 'blur'
  durationMs: number
}

export interface WallpaperSpectrum {
  enabled: boolean
  shape: SpectrumShape
  colorMode: 'fixed' | 'wallpaper' | 'gradient'
  color: string
  gradient: SpectrumGradient
  auxiliaryEnabled: boolean
  auxiliaryStrength: number
  title: string
  subtitle: string
  x: number
  y: number
  size: number
  sensitivity: number
}

/** 主屏信息：预览框按它算真实宽高比，做到所见即所得 */
export interface WallpaperScreen {
  ok: boolean
  width?: number
  height?: number
  scaleFactor?: number
  workArea?: { width: number; height: number }
  error?: string
}

export interface WallpaperState {
  cursor: number
  seed: number
  order: 'sequential' | 'random'
  /** 用户主动按的暂停 */
  paused: boolean
  /** 外部强制暂停（检测到全屏程序），全屏退出后自动恢复 */
  suspended: boolean
  suspendedReason: string | null
  /** 合成视图：paused || suspended */
  idle: boolean
  intervalSec: number
  consecutiveFailures: number
  lastError: string | null
  count: number
  round: number
  canGoPrevious: boolean
  lastAppliedIndex: number | null
  mode: WallpaperMode | null
  single: (WallpaperLook & { image: WallpaperImage }) | null
  rotation: (WallpaperLook & Pick<WallpaperDraft, 'intervalSec' | 'order' | 'transition'> & { image?: WallpaperImage }) | null
  displayed: WallpaperImage | null
  nextImage: WallpaperImage | null
  cache: { dir: string; count: number; bytes: number }
  spectrum: WallpaperSpectrum
  spectrumPresets?: Partial<Record<SpectrumShape, WallpaperSpectrum>>
  motionError: string | null
  audioError: string | null
  spectrumBackgroundRevision: number
  externalWallpaper: boolean
  trayResident: boolean
  openAtLogin: boolean
  available: boolean
  lastAppliedAt: number | null
  skippedVideo: number
  cacheMaxMB: number
  cacheMaxAgeDays: number
  /** 主屏信息；取不到时为 null */
  screen: { width: number; height: number; scaleFactor: number } | null
}

/** 主进程请求渲染层合成（转码 + 滤镜） */
export interface WallpaperRenderRequest {
  id: number
  bytes: ArrayBuffer
  ext: string
  filters: WallpaperFilters | null
  postId: string
  blurredSides?: { width: number; height: number }
}

declare global {
  interface Window {
    api: WallpaperApi
  }
}

/**
 * 净化后的 api()：contextBridge 会在参数跨越边界前做结构化克隆，
 * 响应式代理（Pinia reactive proxy）必然失败，因此必须在渲染层侧转纯 JSON。
 * 单点收口——所有调用自动净化，不要绕过 api() 直接使用 window.api。
 * 注：不能对 window.api 用 Proxy（contextBridge 属性不可配置，违反代理不变量）。
 */
const toPlain = (v: unknown) => (v === undefined ? null : JSON.parse(JSON.stringify(v)))

let cached: WallpaperApi | null = null

export const api = (): WallpaperApi => {
  if (cached) return cached
  const raw = window.api
  const wrap = <T extends unknown[], R>(fn: (...a: T) => R) => {
    return (...args: T): R => {
      const safe = args.map((a) => {
        if (typeof a === 'function') return a
        try {
          return toPlain(a) as (typeof args)[number]
        } catch {
          return a
        }
      })
      return fn(...(safe as T))
    }
  }
  cached = {
    search: wrap(raw.search.bind(raw)),
    detail: wrap(raw.detail.bind(raw)),
    authorWorks: wrap(raw.authorWorks.bind(raw)),
    gateState: raw.gateState.bind(raw),
    probeSize: wrap(raw.probeSize.bind(raw)),
    fetchPreview: (url, source, requestId) => raw.fetchPreview(url, source, requestId),
    cancelPreview: (requestId) => raw.cancelPreview?.(requestId),
    sourcesList: raw.sourcesList.bind(raw),
    onSourcesChanged: raw.onSourcesChanged.bind(raw),
    sourceOptions: raw.sourceOptions.bind(raw),
    setSourceProxy: wrap(raw.setSourceProxy.bind(raw)),
    setProxyUrl: wrap(raw.setProxyUrl.bind(raw)),
    proxyUrl: raw.proxyUrl.bind(raw),
    download: wrap(raw.download.bind(raw)),
    // 批量入队：items 是数组（可能来自 Pinia 响应式数组），必须走 toPlain 净化
    downloadMany: wrap(raw.downloadMany.bind(raw)),
    downloadCancelQueued: raw.downloadCancelQueued.bind(raw),
    downloads: raw.downloads.bind(raw),
    downloadRetry: wrap(raw.downloadRetry.bind(raw)),
    downloadClearDone: raw.downloadClearDone.bind(raw),
    // 保存位置：路径是字符串，走 toPlain 无副作用
    downloadDir: raw.downloadDir.bind(raw),
    downloadPickDir: raw.downloadPickDir.bind(raw),
    downloadSetDir: wrap(raw.downloadSetDir.bind(raw)),
    // 注意：bytes 是 ArrayBuffer，不能走 toPlain（JSON 化会毁掉二进制）；只净化其它入参
    downloadFetchBytes: (url: string, source: string) => raw.downloadFetchBytes(url, source),
    downloadSave: (post: NormalizedPost, bytes: ArrayBuffer, ext: string, variant?: PostVariant | null) =>
      raw.downloadSave(toPlain(post) as NormalizedPost, bytes, ext, variant ? (toPlain(variant) as PostVariant) : null),
    onMainError: raw.onMainError.bind(raw),
    onDownloads: raw.onDownloads.bind(raw),
    favorite: wrap(raw.favorite.bind(raw)),
    unfavorite: wrap(raw.unfavorite.bind(raw)),
    favoriteIds: raw.favoriteIds.bind(raw),
    favoriteFolders: raw.favoriteFolders.bind(raw),
    setFavoriteFolders: wrap(raw.setFavoriteFolders.bind(raw)),
    folders: raw.folders.bind(raw),
    favorites: wrap(raw.favorites.bind(raw)),
    moveFavorite: wrap(raw.moveFavorite.bind(raw)),
    deleteFolder: wrap(raw.deleteFolder.bind(raw)),
    createFolder: wrap(raw.createFolder.bind(raw)),
    renameFolder: wrap(raw.renameFolder.bind(raw)),
    reorderFolders: wrap(raw.reorderFolders.bind(raw)),
    follow: wrap(raw.follow.bind(raw)),
    unfollow: wrap(raw.unfollow.bind(raw)),
    follows: wrap(raw.follows.bind(raw)),
    recordInteraction: wrap(raw.recordInteraction.bind(raw)),
    interactions: raw.interactions.bind(raw),
    clearProfile: raw.clearProfile.bind(raw),
    getSetting: wrap(raw.getSetting.bind(raw)) as WallpaperApi['getSetting'],
    setSetting: wrap(raw.setSetting.bind(raw)),
    openExternal: wrap(raw.openExternal.bind(raw)),
    // 壁纸域：patch/state 都是普通对象，走 wrap 净化；bytes 相关的两个必须绕开 toPlain
    wallpaperState: raw.wallpaperState.bind(raw),
    wallpaperRecordPreview: raw.wallpaperRecordPreview.bind(raw),
    wallpaperChoices: wrap(raw.wallpaperChoices.bind(raw)),
    wallpaperOriginalPreview: wrap(raw.wallpaperOriginalPreview.bind(raw)),
    wallpaperNext: raw.wallpaperNext.bind(raw),
    wallpaperPrevious: raw.wallpaperPrevious.bind(raw),
    wallpaperScreen: raw.wallpaperScreen.bind(raw),
    wallpaperSpectrumApply: wrap(raw.wallpaperSpectrumApply.bind(raw)),
    wallpaperSpectrumPreview: raw.wallpaperSpectrumPreview.bind(raw),
    wallpaperSpectrumBackground: raw.wallpaperSpectrumBackground.bind(raw),
    onWallpaperBands: raw.onWallpaperBands.bind(raw),
    wallpaperPause: raw.wallpaperPause.bind(raw),
    wallpaperResume: raw.wallpaperResume.bind(raw),
    wallpaperApplyNow: raw.wallpaperApplyNow.bind(raw),
    wallpaperReloadItems: raw.wallpaperReloadItems.bind(raw),
    wallpaperCacheClear: raw.wallpaperCacheClear.bind(raw),
    wallpaperCacheGc: raw.wallpaperCacheGc.bind(raw),
    wallpaperOpenFolder: raw.wallpaperOpenFolder.bind(raw),
    // 注意：payload.bytes 是 ArrayBuffer，JSON 化会毁掉二进制
    wallpaperRenderResult: (payload) => raw.wallpaperRenderResult(payload),
    onWallpaperRenderRequest: raw.onWallpaperRenderRequest.bind(raw),
    onWallpaperState: raw.onWallpaperState.bind(raw),
    onWallpaperOpenPage: raw.onWallpaperOpenPage.bind(raw),
    windowMin: raw.windowMin.bind(raw),
    startupSettings: raw.startupSettings.bind(raw),
    setStartupSetting: raw.setStartupSetting.bind(raw),
    onWindowShown: raw.onWindowShown.bind(raw),
    windowMax: raw.windowMax.bind(raw),
    windowClose: raw.windowClose.bind(raw)
  }
  return cached
}
