/* main.cjs — Electron 入口：无边框窗口、IPC 注册、下载目录 */
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron')
const path = require('node:path')

const { openDb } = require('./db.cjs')
const net = require('./net.cjs')
const { initRegistryLive } = require('./plugins/init.cjs')
const { DownloadManager } = require('./ipc/download.cjs')
const { resolveDownloadDir } = require('./download-dir.cjs')
const { SessionFetcher } = require('./ipc/session-fetch.cjs')
const data = require('./ipc/data.cjs')
const { register } = require('./ipc/register.cjs')
const { initWallpaper, KEYS } = require('./wallpaper/index.cjs')
const { createLoginStartup, STARTUP_ARG } = require('./login-startup.cjs')

let win = null
let db = null
let registry = null
let downloads = null
let sessionFetcher = null
let wallpaper = null
let windowReady = false
let showRequested = !process.argv.includes(STARTUP_ARG)
let openWallpaperRequested = false
const loginStartup = createLoginStartup(app)
/** 区分「用户要退出」与「关窗口只是收到托盘」 */
let isQuitting = false

/**
 * 主进程最后一道兜底（ADR-0007）。
 * 历史事故：下载写流错误没人接 → Electron 弹「A JavaScript error occurred in the
 * main process」把应用打断。业务错误必须在各自管道里收口（见 ipc/download.cjs），
 * 这里只负责「万一漏了」时不静默、不弹系统级错误框。
 */
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', (err && err.stack) || err)
  try {
    if (win && !win.isDestroyed()) win.webContents.send('app:error', String((err && err.message) || err))
  } catch {
    /* 通知失败不影响进程存活 */
  }
})
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', (reason && reason.stack) || reason)
  try {
    if (win && !win.isDestroyed()) win.webContents.send('app:error', String((reason && reason.message) || reason))
  } catch {
    /* 同上 */
  }
})

function showWindow(openWallpaper = false) {
  showRequested = true
  openWallpaperRequested ||= openWallpaper
  if (!windowReady || !win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  // Windows may use the launcher's hidden show state on the first ShowWindow.
  if (!win.isVisible()) win.show()
  win.focus()
  if (openWallpaperRequested) {
    openWallpaperRequested = false
    win.webContents.send('wallpaper:open-page')
  }
}

function loadWindow(background = false) {
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
    query: background ? { background: '1' } : {}
  })
}

function createWindow() {
  windowReady = false
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 760,
    icon: path.join(__dirname, 'assets', 'app-icon.png'),
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#18181B',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false
    }
  })
  win.once('ready-to-show', () => {
    windowReady = true
    if (showRequested) showWindow()
  })
  win.once('show', () => win.webContents.send('win:shown'))
  win.webContents.once('did-finish-load', () => {
    if (win.isVisible()) win.webContents.send('win:shown')
  })

  // 托盘驻留：点关闭只是收进托盘，不退出（spec「托盘常驻」）。
  // 真退出走托盘菜单的「退出」→ app.quit() → before-quit 置 isQuitting。
  win.on('close', (e) => {
    if (isQuitting) return
    if (wallpaper && wallpaper.isTrayResident()) {
      e.preventDefault()
      win.hide()
    }
  })
  win.once('closed', () => {
    win = null
    windowReady = false
    // An offscreen spectrum window can outlive the main window.
    if (!isQuitting && process.platform === 'win32') app.quit()
  })

  // 页面缩放快捷键（Ctrl+= / Ctrl+- / Ctrl+0），手动实现避免依赖应用菜单
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control) return
    const z = win.webContents.getZoomFactor()
    if (input.key === '=' || input.key === '+' || input.key === 'Add') {
      win.webContents.setZoomFactor(Math.min(3, z + 0.1))
      event.preventDefault()
    } else if (input.key === '-' || input.key === 'Subtract') {
      win.webContents.setZoomFactor(Math.max(0.3, z - 0.1))
      event.preventDefault()
    } else if (input.key === '0') {
      win.webContents.setZoomFactor(1)
      event.preventDefault()
    }
  })
  // 外链去系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    require('electron').shell.openExternal(url)
    return { action: 'deny' }
  })
  // DEBUG_PROBE：转发渲染层 console/异常，便于定位“无反应”
  if (process.env.DEBUG_PROBE) {
    win.webContents.on('console-message', (_e, level, message) => {
      console.error(`[renderer:${level}] ${message}`)
    })
    win.webContents.on('render-process-gone', (_e, d) => console.error('[renderer-gone]', JSON.stringify(d)))
  }
}

const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) app.quit()
else app.on('second-instance', (_event, argv) => {
  if (!argv.includes(STARTUP_ARG)) showWindow()
})

if (primaryInstance) app.whenReady().then(() => {
  // 原生控件（滚动条/右键菜单）固定深色，避免系统浅色时整窗口发白
  nativeTheme.themeSource = 'dark'
  const userData = app.getPath('userData')
  db = openDb(userData)
  db.__gate = net.gate
  try {
    loginStartup.migrate()
  } catch (error) {
    console.warn('[startup] 登录项迁移失败:', error.message)
  }
  const readStartupSettings = () => ({
    windows: process.platform === 'win32',
    loginAvailable: loginStartup.available,
    openAtLogin: loginStartup.enabled(),
    trayResident: data.getSetting(db, KEYS.trayResident, true) === true
  })
  ipcMain.handle('startup:get', readStartupSettings)
  ipcMain.handle('startup:set', (_event, { key, value } = {}) => {
    if (typeof value !== 'boolean' || process.platform !== 'win32') throw new Error('无效的启动设置')
    if (key === 'openAtLogin') loginStartup.setEnabled(value)
    else if (key === 'trayResident') data.setSetting(db, KEYS.trayResident, value)
    else throw new Error('无效的启动设置')
    return readStartupSettings()
  })
  // 插件目录扫描（ADR-0016）：源清单来自 plugins/，核心不再持有任何源名
  sessionFetcher = new SessionFetcher()
  const proxyUrlInit = data.getSetting(db, 'proxyUrl', process.env.HTTP_PROXY || process.env.HTTPS_PROXY || 'http://127.0.0.1:7890')
  net.setProxyUrl(proxyUrlInit)
  sessionFetcher.setProxyUrl(proxyUrlInit)
  ;({ registry } = initRegistryLive(net, {
    sessionFetcher,
    userDir: path.join(userData, 'plugins'),
    onReload: (r) => win && win.webContents.send('sources:changed', r)
  }))
  // 下载目录在构造**之前**解析（ADR-0026）：构造后立刻可能被 add() 使用，
  // 放在构造后再 setDownloadDir 会出现「先按默认目录入队、再改目录」的窗口期。
  downloads = new DownloadManager(registry, db, resolveDownloadDir(db, app))
  downloads.onChange((snapshot) => win && win.webContents.send('download:update', snapshot))
  downloads.sessionFetcher = sessionFetcher

  // 用户在设置里改过的每源代理覆盖插件清明的 defaultProxy
  const sourceOptions = data.getSetting(db, 'sourceOptions', {})
  for (const [id, opt] of Object.entries(sourceOptions)) {
    if (registry.has(id)) net.setSourceProxy(id, !!opt?.useProxy)
  }

  register(ipcMain, {
    db, registry, downloads, net, getWin: () => win, sessionFetcher,
    onFavoritesChanged: () => wallpaper?.reloadItems(false)
  })
  createWindow()

  // 壁纸子系统（非 Windows 时返回 null，界面入口会自行隐藏）。
  // 必须在窗口建好之后初始化：它的渲染层转码桥需要 webContents。
  wallpaper = initWallpaper({
    app,
    db,
    ipcMain,
    registry,
    sessionFetcher,
    getWin: () => win,
    showWindow,
    loginEnabled: loginStartup.enabled
  })
  if (!wallpaper?.hasTray()) showRequested = true
  // 等渲染层真正加载完再开始轮播 —— 首张图可能要过 canvas 转码
  if (wallpaper) {
    win.webContents.once('did-finish-load', () => {
      wallpaper.boot()
      if (win && !win.isDestroyed()) {
        win.webContents.send('wallpaper:state', wallpaper.state())
      }
    })
  }

  loadWindow(!showRequested)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
      loadWindow()
    }
    showWindow()
  })
})

app.on('before-quit', () => {
  isQuitting = true
  try {
    wallpaper?.dispose()
  } catch {
    /* ignore */
  }
})

app.on('will-quit', () => {
  try {
    sessionFetcher?.destroy()
  } catch {
    /* ignore */
  }
})

app.on('window-all-closed', () => process.platform !== 'darwin' && app.quit())
