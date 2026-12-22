/* ipc/register.cjs — 全部 IPC 通道注册（main.cjs 与无头 E2E 探针共用） */
const { searchSources, upsertPosts, sanitizeVariants } = require('./search.cjs')
const data = require('./data.cjs')
const { defaultDownloadDir } = require('../download-dir.cjs')
const { fetchPreview } = require('./preview.cjs')

/** 从 URL 取扩展名（含点）；取不到返回 null，绝不编造 */
function extOf(url) {
  if (!url) return null
  const m = /\.(jpg|jpeg|png|webp|avif|gif|mp4|webm|mov)$/i.exec(String(url).split('?')[0])
  return m ? '.' + m[1].toLowerCase() : null
}

/** @param {Electron.IpcMain} ipcMain @param {{db,registry,downloads,net,getWin}} ctx */
function register(ipcMain, ctx) {
  const { db, registry, downloads, net, getWin } = ctx
  const { shell, dialog, app } = ctx.platform ?? require('electron')
  // 浏览器会话取图器（只在需要时惰性创建窗口，见 ipc/session-fetch.cjs）
  const sessionFetcher = ctx.sessionFetcher || null

  // 搜索域
  ipcMain.handle('search:multi', async (_e, payload) => {
    const r = await searchSources(registry, db, payload)
    // DEBUG_PROBE=1 时打印每次多源搜索的载荷与各源结果（排障用）
    if (process.env.DEBUG_PROBE) {
      console.error('[probe] IN ' + JSON.stringify(payload))
      for (const x of r) {
        console.error(`[probe] ${x.source} ok=${x.ok} n=${(x.posts || []).length} err=${x.error || '-'}`)
      }
    }
    return r
  })
  ipcMain.handle('search:detail', async (_e, { source, postId }) => {
    const a = registry.get(source)
    if (!a) throw new Error('未知源')
    const post = await a.detail(postId)
    // 与列表同源：补资产类型事实（ADR-0007 / ADR-0008），详情面板据此决定是否标「原图」，
    // 下载链路据此决定是「会话取图」还是「Node 流式下载」。
    const variants = sanitizeVariants(post.variants)
    const enriched = {
      ...post,
      asset_kind: post.asset_kind || a.assetKind || 'preview_only',
      needs_session: post.needs_session !== undefined ? post.needs_session : a.sessionAsset ? 1 : 0,
      // 多档（ADR-0013）：详情面板据此列出可选分辨率
      ...(variants.length ? { variants } : {}),
      detail_preview_url: post.detail_preview_url || null
    }
    if (!enriched.asset_ext) enriched.asset_ext = extOf(enriched.full_url || enriched.preview_url)
    upsertPosts(db, [enriched])
    data.recordInteraction(db, enriched, 'view', 1)
    return enriched
  })
  ipcMain.handle('search:authorWorks', async (_e, { source, uploader, page }) => {
    const a = registry.get(source)
    if (!a || !a.authorWorks) return { source, ok: false, error: '该源不支持作者查询', posts: [] }
    try {
      const r = await a.authorWorks(uploader, page || 1)
      const posts = (r.posts || []).map((p) => ({
        ...p,
        asset_kind: p.asset_kind || a.assetKind || 'preview_only',
        asset_ext: p.asset_ext || extOf(p.full_url || p.preview_url),
        needs_session: p.needs_session !== undefined ? p.needs_session : a.sessionAsset ? 1 : 0
      }))
      upsertPosts(db, posts)
      return { source, ok: true, posts }
    } catch (e) {
      return { source, ok: false, error: e.message || String(e), rateLimited: !!e.rateLimited }
    }
  })
  ipcMain.handle('search:gateState', () => net.gate.state())
  const previewRequests = new Map()
  ipcMain.handle('preview:fetch', async ({ sender }, payload) => {
    if (typeof payload?.requestId !== 'string') return fetchPreview(registry, net, payload)
    const key = `${sender.id}:${payload.requestId}`
    if (previewRequests.has(key)) return { ok: false, error: '预览请求已存在' }
    const controller = new AbortController()
    previewRequests.set(key, controller)
    try {
      return await fetchPreview(registry, net, payload, controller.signal)
    } finally {
      previewRequests.delete(key)
    }
  })
  ipcMain.on('preview:cancel', ({ sender }, requestId) => {
    if (typeof requestId === 'string') previewRequests.get(`${sender.id}:${requestId}`)?.abort()
  })

  // 原图体积探测：卡片据此决定「预览图 or 原图」（<500KB 用原图）
  ipcMain.handle('net:probeSize', async (_e, { url, source }) => {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return { bytes: null }
    const a = registry.get(source)
    return await net.probeSize(url, { source, referer: a?.needsReferer ? a.refererOrigin : null })
  })

  // 源清单域（ADR-0016）：前端不再硬编码源 id/名称/能力边界/代理默认值
  ipcMain.handle('sources:list', () => {
    const out = []
    for (const [id, a] of registry) {
      out.push({
        id,
        name: a.name,
        caps: {
          supportsTagSearch: a.supportsTagSearch !== false,
          supportsPaging: a.supportsPaging !== false,
          paging: a.paging || 'page',
          maxItems: a.maxItems ?? null,
          hasVariants: !!a.hasVariants,
          sessionAsset: !!a.sessionAsset,
          hostedPreview: !!a.previewHosts?.length,
          // DetailPane 的「作者」区据此显示，不再硬编码源名（ADR-0016）
          supportsAuthor: !!a.supportsAuthor
        },
        defaultProxy: !!a.defaultProxy,
        loadError: a.loadError || null
      })
    }
    return out
  })

  // 网络配置域：每源代理 + 代理地址
  ipcMain.handle('net:sourceOptions', () => data.getSetting(db, 'sourceOptions', {}))
  ipcMain.handle('net:setSourceProxy', (_e, { source, on }) => {
    const opts = data.getSetting(db, 'sourceOptions', {})
    opts[source] = { ...(opts[source] || {}), useProxy: !!on }
    data.setSetting(db, 'sourceOptions', opts)
    net.setSourceProxy(source, !!on)
    net.gate.reset(source)
    return { ok: true, options: opts }
  })
  ipcMain.handle('net:setProxyUrl', (_e, { url }) => {
    data.setSetting(db, 'proxyUrl', url)
    net.setProxyUrl(url)
    // 会话取图窗口用的是独立 session，必须同步，否则改代理对它不生效
    sessionFetcher?.setProxyUrl(url)
    return { ok: true }
  })
  ipcMain.handle('net:proxyUrl', () => net.proxyOf())

  // 下载域
  // variant（ADR-0013）：多档条目可指定档位取址；不传时行为与引入多档之前一致
  // ADR-0022：档位由渲染层的「下载质量」设置解析后传进来，主进程不判定质量
  ipcMain.handle('download:add', (_e, { post, variant } = {}) => downloads.add(post, variant || null))
  // 批量入队（ADR-0023）：逐个按 id 幂等去重，返回 { added, skipped }；调度复用 add() 的 pump()
  ipcMain.handle('download:addMany', (_e, { items } = {}) => downloads.addMany(items || []))
  // 取消未开始：只移出 queued，不新增终结态、不碰 downloading
  ipcMain.handle('download:cancelQueued', () => downloads.cancelQueued())
  ipcMain.handle('download:list', () => downloads.snapshot())
  ipcMain.handle('download:retry', (_e, id) => downloads.retry(id))
  ipcMain.handle('download:clearDone', () => downloads.clearDone())

  // ---- 保存位置（ADR-0026）----
  // 查当前生效目录；UI 显示与探针都用它，不要自己拼路径
  ipcMain.handle('download:dir', () => downloads.getDownloadDir())
  // 弹系统目录选择框，选完即校验并设置；取消返回 { ok: false, canceled: true }
  ipcMain.handle('download:pickDir', async () => {
    const parent = getWin && getWin()
    const r = await dialog.showOpenDialog(parent || undefined, {
      title: '选择保存位置',
      properties: ['openDirectory', 'createDirectory']
    })
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true }
    const res = downloads.setDownloadDir(r.filePaths[0])
    if (res.ok) data.setSetting(db, 'downloadDir', res.dir)
    return res
  })
  // 显式设置（「恢复默认」与探针走这条）；传 null/空串表示恢复默认
  ipcMain.handle('download:setDir', (_e, dir) => {
    const isDefault = dir === null || dir === undefined || dir === ''
    const target = isDefault ? defaultDownloadDir(app) : dir
    const res = downloads.setDownloadDir(target)
    if (res.ok) data.setSetting(db, 'downloadDir', isDefault ? null : res.dir)
    return res
  })

  /**
   * AVIF→PNG 链路 + 会话取图（ADR-0007 / ADR-0008）：
   * 主进程只负责「按源纪律取原始字节」，解码与转码交给渲染进程的 canvas。
   * 对需要浏览器会话的源（anime-pictures 的原图），走 SessionFetcher 而不是 Node 直连
   * —— 实测 Node 直连 403，浏览器会话 200。
   */
  const MAX_FETCH_BYTES = 128 * 1024 * 1024
  ipcMain.handle('download:fetchBytes', async (_e, { url, source }) => {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      return { ok: false, error: '非法的资源地址' }
    }
    const a = registry.get(source)
    // 需要会话的源：用隐藏窗口的浏览器上下文取（TLS 指纹问题，Cookie 抄给 Node 也不行）
    if (a?.sessionAsset && sessionFetcher) {
      const r = await sessionFetcher.fetch(source, url, { maxBytes: MAX_FETCH_BYTES, home: a.sessionHome })
      if (!r.ok) return { ok: false, error: r.error || '会话取图失败' }
      return { ok: true, bytes: r.bytes, contentType: r.contentType, size: r.bytes.length, via: 'session' }
    }
    try {
      const res = await net.requestStream(url, {
        source,
        referer: a?.needsReferer ? a.refererOrigin : null,
        timeout: 60000
      })
      const declared = Number(res.headers['content-length'] || 0)
      if (declared && declared > MAX_FETCH_BYTES) {
        res.resume()
        return { ok: false, error: `资源过大（${Math.round(declared / 1048576)}MB，上限 ${MAX_FETCH_BYTES / 1048576}MB）` }
      }
      const chunks = []
      let total = 0
      await new Promise((resolve, reject) => {
        res.on('data', (c) => {
          total += c.length
          if (total > MAX_FETCH_BYTES) {
            res.destroy()
            reject(new Error('资源过大，已放弃'))
            return
          }
          chunks.push(c)
        })
        res.on('end', resolve)
        res.on('error', reject)
      })
      const buf = Buffer.concat(chunks)
      return { ok: true, bytes: buf, contentType: res.headers['content-type'] || null, size: buf.length, via: 'node' }
    } catch (e) {
      return { ok: false, error: e.message || String(e) }
    }
  })

  /** 转码后的字节直接落盘：写入、进度、失败终结都在 DownloadManager 内收口 */
  ipcMain.handle('download:save', async (_e, { post, bytes, ext, variant }) => {
    try {
      const task = await downloads.addBytes(post, bytes, ext, variant || null)
      return { ok: task.status === 'done', error: task.error, task }
    } catch (e) {
      return { ok: false, error: e.message || String(e) }
    }
  })

  // 数据域
  const changeFavorites = (operation) => (_e, payload) => {
    const result = operation(db, payload)
    if (result?.ok && result.changed !== false) {
      try {
        ctx.onFavoritesChanged?.()
      } catch (error) {
        console.error('收藏变更通知失败', error)
      }
    }
    return result
  }
  ipcMain.handle('data:favorite', changeFavorites(data.favorite))
  ipcMain.handle('data:unfavorite', changeFavorites(data.unfavorite))
  ipcMain.handle('data:favoriteIds', () => data.favoriteIds(db))
  ipcMain.handle('data:favoriteFolders', (_e, id) => data.favoriteFolders(db, id))
  ipcMain.handle('data:setFavoriteFolders', changeFavorites(data.setFavoriteFolders))
  ipcMain.handle('data:folders', () => data.listFolders(db))
  ipcMain.handle('data:favorites', (_e, folder) => data.listFavorites(db, folder))
  ipcMain.handle('data:moveFavorite', changeFavorites(data.moveFavorite))
  ipcMain.handle('data:deleteFolder', changeFavorites(data.deleteFolder))
  ipcMain.handle('data:createFolder', changeFavorites(data.createFolder))
  ipcMain.handle('data:renameFolder', changeFavorites(data.renameFolder))
  ipcMain.handle('data:reorderFolders', (_e, names) => data.reorderFolders(db, names))
  ipcMain.handle('data:follow', (_e, f) => data.follow(db, f))
  ipcMain.handle('data:unfollow', (_e, f) => data.unfollow(db, f))
  ipcMain.handle('data:follows', (_e, source) => data.listFollows(db, source))
  ipcMain.handle('data:recordInteraction', (_e, p) => data.recordInteraction(db, p.post, p.kind, p.weight))
  ipcMain.handle('data:interactions', () => data.listInteractions(db))
  ipcMain.handle('data:clearProfile', () => data.clearProfile(db))
  ipcMain.handle('data:getSetting', (_e, { key, dflt }) => data.getSetting(db, key, dflt))
  ipcMain.handle('data:setSetting', (_e, { key, value }) => data.setSetting(db, key, value))

  // 窗口域
  ipcMain.handle('app:openExternal', (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url)
  })
  const w = () => getWin()
  ipcMain.on('win:min', () => w()?.minimize())
  ipcMain.on('win:max', () => {
    const win = w()
    if (win) win.isMaximized() ? win.unmaximize() : win.maximize()
  })
  ipcMain.on('win:close', () => w()?.close())
}

module.exports = { register }
