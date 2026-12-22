/* preload.cjs — contextBridge 安全桥 */
const { contextBridge, ipcRenderer } = typeof require === 'function' ? require('electron') : window.walltideWebViewTransport

/** IPC 载荷净化：Pinia/Vue 响应式代理无法结构化克隆，统一转纯 JSON。
 *  注意：二进制（ArrayBuffer/TypedArray）不能走 JSON —— 会被 json 化成 {}，
 *  所以这里对含 `bytes` 的载荷单独放行，二进制交给结构化克隆（它天然支持）。 */
const jclone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)))
const hasBinary = (v) => {
  if (!v || typeof v !== 'object') return false
  const b = v.bytes
  return b instanceof ArrayBuffer || ArrayBuffer.isView(b)
}
const invoke = (channel, payload) => ipcRenderer.invoke(channel, hasBinary(payload) ? payload : jclone(payload))

contextBridge.exposeInMainWorld('api', {
  // 搜索域
  search: (payload) => invoke('search:multi', payload),
  detail: (source, postId) => invoke('search:detail', { source, postId }),
  authorWorks: (source, uploader, page) => invoke('search:authorWorks', { source, uploader, page }),
  gateState: () => invoke('search:gateState'),
  probeSize: (url, source) => invoke('net:probeSize', { url, source }),
  fetchPreview: (url, source, requestId) => invoke('preview:fetch', { url, source, requestId }),
  cancelPreview: (requestId) => ipcRenderer.send('preview:cancel', requestId),
  // 下载域
  // variant（ADR-0013）：多档条目的档位；不传时主进程按 full_url 走，行为与旧版一致
  // ADR-0022：档位由渲染层的「下载质量」设置解析，主进程不判定
  download: (post, variant) => invoke('download:add', { post, variant: variant || null }),
  // 批量入队（ADR-0023）：items = [{ post, variant }]，主进程按 id 幂等去重
  downloadMany: (items) => invoke('download:addMany', { items }),
  // 取消未开始：只移出 queued，不算终结态
  downloadCancelQueued: () => invoke('download:cancelQueued'),
  downloads: () => invoke('download:list'),
  downloadRetry: (id) => invoke('download:retry', id),
  downloadClearDone: () => invoke('download:clearDone'),
  // 保存位置（ADR-0026）
  downloadDir: () => invoke('download:dir'),
  downloadPickDir: () => invoke('download:pickDir'),
  downloadSetDir: (dir) => invoke('download:setDir', dir),
  // AVIF→PNG：取原始字节 / 交回转码结果（主进程不解 AVIF）
  downloadFetchBytes: (url, source) => invoke('download:fetchBytes', { url, source }),
  downloadSave: (post, bytes, ext, variant) => invoke('download:save', { post, bytes, ext, variant: variant || null }),
  onMainError: (cb) => {
    const handler = (_e, msg) => cb(msg)
    ipcRenderer.on('app:error', handler)
    return () => ipcRenderer.removeListener('app:error', handler)
  },
  onDownloads: (cb) => {
    const handler = (_e, snapshot) => cb(snapshot)
    ipcRenderer.on('download:update', handler)
    return () => ipcRenderer.removeListener('download:update', handler)
  },
  // 数据域
  favorite: (post, folder) => invoke('data:favorite', { post, folder }),
  unfavorite: (post, folder) => invoke('data:unfavorite', { post, folder }),
  favoriteIds: () => invoke('data:favoriteIds'),
  favoriteFolders: (id) => invoke('data:favoriteFolders', id),
  setFavoriteFolders: (post, folders) => invoke('data:setFavoriteFolders', { post, folders }),
  folders: () => invoke('data:folders'),
  favorites: (folder) => invoke('data:favorites', folder),
  moveFavorite: (id, from, to) => invoke('data:moveFavorite', { id, from, to }),
  deleteFolder: (folder, mode) => invoke('data:deleteFolder', { folder, mode }),
  createFolder: (name) => invoke('data:createFolder', name),
  renameFolder: (from, to) => invoke('data:renameFolder', { from, to }),
  reorderFolders: (names) => invoke('data:reorderFolders', names),
  follow: (f) => invoke('data:follow', f),
  unfollow: (f) => invoke('data:unfollow', f),
  follows: (source) => invoke('data:follows', source),
  recordInteraction: (post, kind, weight) => invoke('data:recordInteraction', { post, kind, weight }),
  interactions: () => invoke('data:interactions'),
  clearProfile: () => invoke('data:clearProfile'),
  getSetting: (key, dflt) => invoke('data:getSetting', { key, dflt }),
  setSetting: (key, value) => invoke('data:setSetting', { key, value }),
  // 源清单域（ADR-0016）：前端从后端拉，不再硬编码
  sourcesList: () => invoke('sources:list'),
  onSourcesChanged: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('sources:changed', handler)
    return () => ipcRenderer.removeListener('sources:changed', handler)
  },
  // 网络配置域：每源代理 + 代理地址
  sourceOptions: () => invoke('net:sourceOptions'),
  setSourceProxy: (source, on) => invoke('net:setSourceProxy', { source, on }),
  setProxyUrl: (url) => invoke('net:setProxyUrl', { url }),
  proxyUrl: () => invoke('net:proxyUrl'),
  // 窗口域
  openExternal: (url) => invoke('app:openExternal', url),
  windowMin: () => ipcRenderer.send('win:min'),
  windowMax: () => ipcRenderer.send('win:max'),
  windowClose: () => ipcRenderer.send('win:close'),
  startupSettings: () => invoke('startup:get'),
  setStartupSetting: (key, value) => invoke('startup:set', { key, value }),
  onWindowShown: (listener) => {
    const handler = () => listener()
    ipcRenderer.on('win:shown', handler)
    return () => ipcRenderer.removeListener('win:shown', handler)
  },
  // 壁纸域（ADR-0028）；非 Windows 时主进程不注册这些通道，调用会 reject，
  // 渲染层通过 state().available 先判断是否展示入口
  wallpaperState: () => invoke('wallpaper:state'),
  wallpaperRecordPreview: (mode) => invoke('wallpaper:recordPreview', mode),
  wallpaperChoices: (folder) => invoke('wallpaper:choices', folder),
  wallpaperOriginalPreview: (selection) => invoke('wallpaper:originalPreview', selection),
  wallpaperNext: () => invoke('wallpaper:next'),
  wallpaperPrevious: () => invoke('wallpaper:previous'),
  wallpaperScreen: () => invoke('wallpaper:screen'),
  wallpaperSpectrumApply: (draft) => invoke('wallpaper:spectrumApply', draft),
  wallpaperSpectrumPreview: (enabled, waveform) => invoke('wallpaper:spectrumPreview', { enabled, waveform }),
  wallpaperSpectrumBackground: cover => invoke('wallpaper:spectrumBackground', cover),
  onWallpaperBands: (cb) => {
    const handler = (_event, bands) => cb(bands)
    ipcRenderer.on('wallpaper:bands', handler)
    return () => ipcRenderer.removeListener('wallpaper:bands', handler)
  },
  wallpaperPause: () => invoke('wallpaper:pause'),
  wallpaperResume: () => invoke('wallpaper:resume'),
  wallpaperApplyNow: (draft) => invoke('wallpaper:applyNow', draft),
  wallpaperReloadItems: () => invoke('wallpaper:reloadItems'),
  wallpaperCacheClear: () => invoke('wallpaper:cacheClear'),
  wallpaperCacheGc: () => invoke('wallpaper:cacheGc'),
  wallpaperOpenFolder: () => invoke('wallpaper:openFolder'),
  // 转码回传：渲染层把 canvas 合成结果交回主进程（bytes 必须原样传，不过 jclone）
  wallpaperRenderResult: (payload) => invoke('wallpaper:render-result', payload),
  onWallpaperRenderRequest: (cb) => {
    const handler = (_e, payload) => cb(payload)
    ipcRenderer.on('wallpaper:render-request', handler)
    return () => ipcRenderer.removeListener('wallpaper:render-request', handler)
  },
  onWallpaperState: (cb) => {
    const handler = (_e, s) => cb(s)
    ipcRenderer.on('wallpaper:state', handler)
    return () => ipcRenderer.removeListener('wallpaper:state', handler)
  },
  onWallpaperOpenPage: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('wallpaper:open-page', handler)
    return () => ipcRenderer.removeListener('wallpaper:open-page', handler)
  }
})
