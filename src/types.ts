/** 同一壁纸在源站上真实可用的一个分辨率档（ADR-0013） */
export interface PostVariant {
  /** 展示用标签，例如 `1920×1080` / `4K` */
  label: string
  width: number
  height: number
  url: string
  /** 含点扩展名，例如 `.jpg` */
  ext: string
  /** 该档体积（源站直接给了才有） */
  bytes?: number | null
}

/**
 * 源的检索能力边界（ADR-0013 / ADR-0014）。
 * 由适配器声明，随搜索结果下发，让 UI 如实呈现，而不是靠猜。
 */
export interface SourceCaps {
  supportsTagSearch: boolean
  supportsPaging: boolean
  /**
   * 翻页方式（ADR-0014）：`page` 页码 / `offset` 偏移量 / `none` 无法翻页。
   * 布尔不足以表达「能翻但只认 offset」——发错参数名站点会静默返回第 1 页。
   */
  paging: 'page' | 'offset' | 'none'
  /** 单次返回条目上限；null 表示未声明 */
  maxItems: number | null
  /** 该源是否提供真实可用的多分辨率档 */
  hasVariants: boolean
}

/** 归一化壁纸条目（与主进程 NormalizedPost 对齐） */
export interface NormalizedPost {
  source: string
  source_id: string
  preview_url: string | null
  full_url: string | null
  width: number | null
  height: number | null
  page_url: string | null
  uploader: string | null
  uploader_name: string | null
  uploader_avatar?: string | null
  is_video: number
  preview_frame: string | null
  /**
   * 预览用的**视频本体**（动态壁纸源，见 ADR-0021）。
   *
   * 与 `preview_frame` 的分工：
   *  · `preview_frame` 是静态封面帧，`<img>` 能直接渲染 —— 当前 UI 只认它；
   *  · `preview_video` 是体积较小的预览视频（lw4free 实测 0.4–2MB），供后续动态预览播放。
   *
   * **它不是 `full_url`**：`full_url` 是原图（最大档，lw4free 可达 36.8MB），不能拿来当预览。
   */
  preview_video?: string | null
  created_at: number | null
  tags: string[]
  /**
   * 该条目提供的资源是不是原图（由适配器声明，见 ADR-0007）。
   * preview_only = 站方只给预览级资产，UI 不得标「原图」。
   */
  asset_kind?: 'original' | 'preview_only'
  /** 实际资源的文件扩展名（含点），用于下载命名，避免「.jpg 里装 AVIF」 */
  asset_ext?: string
  /** 该源的原图需要浏览器会话才能取（主进程 Node 直连会被反爬拦，见 ADR-0008） */
  needs_session?: number
  /** 适配器自带的原图字节数（站点直接给了就不必再 HEAD 探测，见 ADR-0009） */
  asset_bytes?: number | null
  /** 该源的程序化体积探测不可用（Node 直连被 403，见 ADR-0011） */
  probe_unsupported?: number
  /**
   * 同一壁纸的多个可选分辨率档（ADR-0013）。
   * 缺省 / 空数组 = 该条目只有单一资源，行为与引入前完全一致。
   * 存在时 `full_url` 仍为「默认下载档」= 按像素面积最大的那一档。
   */
  variants?: PostVariant[]
  /** 该源的检索能力边界（随搜索结果下发，便于 UI 如实标注） */
  source_caps?: SourceCaps
  /** 详情大图（非分档语义，供详情面板预览用；例如 wallhere 的 `!d`） */
  detail_preview_url?: string | null
}

export interface RevealedWallpaper {
  id: string
  ratio: number
  failed?: boolean
}

/** 统一查询（booru 式语法解析结果） */
export interface UnifiedQuery {
  tags: string[]
  exclude: string[]
  rating: 'safe' | 'sketchy' | 'nsfw' | 'all'
  atleast: string | null
  page: number
  sorting?: string
}

export interface SourceResult {
  source: string
  ok: boolean
  posts: NormalizedPost[]
  caps?: SourceCaps | null
  error?: string
  rateLimited?: boolean
  unsupportedTag?: boolean
  unsupportedAtleast?: boolean
}

export interface MergedPost extends NormalizedPost {
  aliasHits: number
  queryTags: string[]
}

export interface FollowEntry {
  source: string
  uploader: string
  display: string
  avatar: string | null
  last_checked: number
  added_at: number
}

export interface DownloadTask {
  id: string
  filename: string
  status: 'queued' | 'downloading' | 'done' | 'failed'
  received: number
  total: number | null
  error: string | null
  post: NormalizedPost
}
