const fs = require('node:fs/promises')
const path = require('node:path')
const { createSessionProxy } = require('./session-proxy.cjs')
const root = path.resolve(process.argv[2])

// Win32 window geometry must be in physical pixels, like the Electron main process.
const koffi = require(require.resolve('koffi', { paths: [root] }))
const user32 = koffi.load('user32.dll')
user32.func('SetProcessDpiAwarenessContext', 'bool', ['intptr_t'])(-4)

const point = koffi.struct({ x: 'int32', y: 'int32' })
const rect = koffi.struct({ left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
const monitorInfo = koffi.struct({ size: 'uint32', bounds: rect, work: rect, flags: 'uint32' })
const monitorFromPoint = user32.func('MonitorFromPoint', 'void *', [point, 'uint32'])
const getMonitorInfo = user32.func('GetMonitorInfoW', 'int32', ['void *', koffi.inout(koffi.pointer(monitorInfo))])
const getMonitorDpi = koffi.load('shcore.dll').func('GetDpiForMonitor', 'int32', [
  'void *', 'int32', koffi.out(koffi.pointer('uint32')), koffi.out(koffi.pointer('uint32'))
])

function primaryScreen() {
  // The primary monitor contains the desktop origin. Read it again after monitor or DPI changes.
  const monitor = monitorFromPoint({ x: 0, y: 0 }, 1) // MONITOR_DEFAULTTOPRIMARY
  const info = { size: koffi.sizeof(monitorInfo), bounds: {}, work: {}, flags: 0 }
  const dpiX = [0]
  const dpiY = [0]
  if (!monitor || !getMonitorInfo(monitor, info) || getMonitorDpi(monitor, 0, dpiX, dpiY) !== 0 || !dpiX[0]) return null
  const scaleFactor = dpiX[0] / 96
  const dipSize = ({ left, top, right, bottom }) => ({
    width: Math.ceil(right / scaleFactor) - Math.floor(left / scaleFactor),
    height: Math.ceil(bottom / scaleFactor) - Math.floor(top / scaleFactor)
  })
  return { ...dipSize(info.bounds), workArea: dipSize(info.work), scaleFactor }
}

const userData = path.resolve(process.argv[3])
const fixturePlugins = process.argv[4]
const fromApp = (name) => require(path.join(root, 'electron', name))
const { openDb } = fromApp('db.cjs')
const { DownloadManager } = fromApp('ipc/download.cjs')
const { resolveDownloadDir, defaultDownloadDir } = fromApp('download-dir.cjs')
const data = fromApp('ipc/data.cjs')
const net = fromApp('net.cjs')
const { register } = fromApp('ipc/register.cjs')
const { initRegistryLive } = fromApp('plugins/init.cjs')
const { initWallpaper } = fromApp('wallpaper/index.cjs')
const native = fromApp('wallpaper/native.cjs')
const { buildTrayItems } = fromApp('wallpaper/tray.cjs')
const useFixtureDesktop = process.env.WALLTIDE_FIXTURE_DESKTOP === '1'
const motionExecutable = process.env.WALLTIDE_MOTION_EXE

const { Console } = require('node:console')
global.console = new Console(process.stderr, process.stderr)
const MAX_MEDIA_BYTES = 512 * 1024 * 1024

function mediaBytes(payload) {
  const bytes = payload?.bytes ?? payload
  if (Buffer.isBuffer(bytes)) return bytes
  return bytes instanceof ArrayBuffer ? Buffer.from(bytes) : null
}

function encodeBytes(payload) {
  const bytes = mediaBytes(payload)
  if (!bytes) return payload
  const encoded = { walltideBytes: bytes.toString('base64') }
  return payload?.bytes != null ? { ...payload, bytes: encoded } : encoded
}

function publish({ payload, result, ...message }) {
  const field = result === undefined ? 'payload' : 'result'
  const value = field === 'result' ? result : payload
  const bytes = mediaBytes(value)
  if (!message.nativeEvent && bytes && bytes.length >= 768 * 1024 && bytes.length <= MAX_MEDIA_BYTES) {
    const wrapped = value?.bytes != null
    const workbenchMedia = { field, wrapped, length: bytes.length }
    // A media header is followed immediately by its exact byte count.
    process.stdout.write(JSON.stringify({ ...message, payload, result,
      [field]: wrapped ? { ...value, bytes: undefined } : null, workbenchMedia
    }) + '\n')
    process.stdout.write(bytes)
    return
  }
  process.stdout.write(JSON.stringify({
    ...message, payload: encodeBytes(payload), result: encodeBytes(result)
  }) + '\n')
}

let hostId = 0
const hostCalls = new Map()
function askHost(method, payload, timeout = 12000) {
  const hostCall = ++hostId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hostCalls.delete(hostCall)
      reject(new Error(method + '未在规定时间内完成'))
    }, timeout)
    hostCalls.set(hostCall, { resolve, reject, timer })
    publish({ hostCall, method, payload })
  })
}

const sessionProxy = createSessionProxy()
const sessionFetcher = {
  setProxyUrl: sessionProxy.setUrl,
  async fetchPage(url, options) {
    const timeout = Math.min(120000, Math.max(500, Number(options?.timeout) || 30000))
    try { return { ok: true, ...await askHost('browser:text', { url, timeout, proxy: await sessionProxy.address() }, timeout + 1000) } }
    catch (error) { return { ok: false, error: error.message } }
  },
  async fetch(source, url, options) {
    try { return { ok: true, ...await askHost('browser:bytes', {
      url, home: options?.home, maxBytes: options?.maxBytes, proxy: await sessionProxy.address()
    }, 121000) } }
    catch (error) { return { ok: false, error: error.message } }
  }
}

const db = openDb(userData)
db.__gate = net.gate
net.setProxyUrl(data.getSetting(db, 'proxyUrl', process.env.HTTP_PROXY || process.env.HTTPS_PROXY || 'http://127.0.0.1:7890'))
sessionFetcher.setProxyUrl(net.proxyOf())
const app = { getPath: () => userData }
const { registry, loader } = initRegistryLive(net, {
  sessionFetcher,
  userDir: fixturePlugins || path.join(userData, 'plugins'),
  onReload: () => publish({ event: 'sources:changed' })
})
for (const [id, option] of Object.entries(data.getSetting(db, 'sourceOptions', {}))) {
  if (registry.has(id)) net.setSourceProxy(id, !!option?.useProxy)
}

const downloads = new DownloadManager(registry, db, resolveDownloadDir(db, app))
downloads.sessionFetcher = sessionFetcher
downloads.onChange(snapshot => publish({ event: 'download:update', payload: snapshot }))
const handlers = new Map()
const ipc = {
  handle: (name, handler) => handlers.set(name, handler),
  on: (name, handler) => handlers.set(name, handler)
}
register(ipc, { db, registry, downloads, net, sessionFetcher, platform: { app },
  onFavoritesChanged: () => wallpaper?.reloadItems(false) })
let trayItems = []
let loginEnabled = false
function sendTray() {
  publish({ hostEvent: 'tray:update', items: trayItems,
    closeToTray: data.getSetting(db, 'wallpaper.trayResident', true) === true })
}
async function startupSettings() {
  const login = await askHost('startup:get', {})
  loginEnabled = login.openAtLogin
  return { windows: true, ...login, trayResident: data.getSetting(db, 'wallpaper.trayResident', true) === true }
}
ipc.handle('startup:get', startupSettings)
ipc.handle('startup:set', async (_e, { key, value } = {}) => {
  if (typeof value !== 'boolean') throw new Error('无效的启动设置')
  if (key === 'openAtLogin') await askHost('startup:set', { enabled: value })
  else if (key === 'trayResident') {
    data.setSetting(db, 'wallpaper.trayResident', value)
    sendTray()
  } else throw new Error('无效的启动设置')
  return startupSettings()
})
const renderer = { isDestroyed: () => false, webContents: {
  isDestroyed: () => false,
  send: (event, payload) => publish({ event, payload })
} }
const encodeSpectrumImage = (bytes) => bytes?.length > 0 && bytes.length <= 48 * 1024 * 1024 ? bytes : null
let previousFixtureWallpaper = ''
const nativeWallpaper = useFixtureDesktop ? { ...native,
  isAvailable: () => true,
  getWallpaper: () => previousFixtureWallpaper,
  getFillMode: () => 'fill',
  getForegroundFullscreen: () => ({ ok: true, fullscreen: false }),
  apply: (file) => { previousFixtureWallpaper = file; return { ok: true } }
} : undefined

let spectrumId = 0
const spectrumFailures = new Map()
const spectrumPaints = new Map()
function spectrumFactory(layout, nativeRequest, onFailure, image, version, readCover) {
  const id = ++spectrumId
  spectrumFailures.set(id, onFailure)
  const post = (event, payload) => publish({ nativeEvent: event, payload: { id, ...payload } })
  const stage = askHost('spectrum:create', { id, layout })
  let backgroundRevision = 0
  let disposed = false
  let running = false
  spectrumPaints.set(id, ({ active, opacity }) => {
    running = active
    if (layout.shape === 'record-ring') {
      void nativeRequest('recordOpacity', { recordOpacity: opacity / 40 }, false)
        .catch(error => { if (!disposed) onFailure(error.message) })
    }
  })

  async function setBackground(file, _version, loadCover) {
    if (layout.shape !== 'record-ring' && layout.shape !== 'cover-wave') return
    const revision = ++backgroundRevision
    const bytes = await Promise.resolve(loadCover?.() ?? (file && fs.readFile(file))).catch(() => null)
    if (!disposed && revision === backgroundRevision) post('spectrum:background', { bytes: encodeSpectrumImage(bytes) })
  }

  void stage.then(() => setBackground(image, version, readCover)).catch(() => {})
  return {
    stage, setBackground,
    frame(audio) {
      const waveformAudible = layout.shape === 'cover-wave' && (audio.waveformPeak ?? 0) * layout.sensitivity >= 0.016
      if (!running && !waveformAudible && !audio.bands.some(band => band * layout.sensitivity >= 0.016)) return
      running = true
      post('spectrum:frame', { audio })
    },
    commit() { post('spectrum:commit') },
    suspend(suspended) { post('spectrum:suspend', { suspended }) },
    dispose() {
      disposed = true
      spectrumFailures.delete(id)
      spectrumPaints.delete(id)
      post('spectrum:dispose')
    }
  }
}

const wallpaper = initWallpaper({
  app: { ...app, quit: () => publish({ hostEvent: 'window:quit' }) },
  db, ipcMain: ipc, registry, sessionFetcher, getWin: () => renderer,
  loginEnabled: () => loginEnabled,
  showWindow: (openWallpaper = false) => publish({ hostEvent: 'window:show', openWallpaper }),
  createTray(deps) {
    const refresh = () => {
      trayItems = buildTrayItems(deps)
      sendTray()
    }
    refresh()
    return { refresh, destroy: () => { trayItems = [] } }
  },
  nativeWallpaper,
  primaryScreen,
  motionExecutable,
  spectrumFactory,
  openPath: (directory) => askHost('shell:openFolder', { directory }),
  spectrumImages: {
    encodeSpectrumImage,
    async readSpectrumBackground(file) {
      try {
        if (!file || (await fs.stat(file)).size > 48 * 1024 * 1024) return null
        return encodeSpectrumImage(await fs.readFile(file))
      } catch { return null }
    }
  }
})
let booted = false
ipc.handle('host:ready', async () => {
  await startupSettings()
  if (!booted && !useFixtureDesktop) wallpaper?.boot()
  booted = true
  publish({ event: 'wallpaper:state', payload: wallpaper?.state() })
})
ipc.handle('host:tray', (_e, index) => trayItems[index]?.click?.())
ipc.handle('host:spectrumError', (_e, { id, error }) => spectrumFailures.get(id)?.(error))
ipc.handle('host:spectrumPainted', (_e, payload) => spectrumPaints.get(payload.id)?.(payload))

async function receive(request) {
  try {
    if (Number.isSafeInteger(request?.hostReply)) {
      const call = hostCalls.get(request.hostReply)
      if (!call) return
      hostCalls.delete(request.hostReply)
      clearTimeout(call.timer)
      if (request.error) call.reject(new Error(request.error))
      else call.resolve(request.result)
      return
    }
    if (!Number.isSafeInteger(request?.id) || typeof request.channel !== 'string') return
    const handler = handlers.get(request.channel)
    if (!handler) throw new Error('通道尚未接入 WebView2 宿主：' + request.channel)
    const result = await handler({ sender: { id: 1 } }, request.payload)
    publish({ id: request.id, result: result ?? null })
  } catch (error) {
    if (Number.isSafeInteger(request?.id)) publish({ id: request.id, error: error.message })
  }
}

async function readRequests() {
  let line = []
  let upload = null
  for await (let chunk of process.stdin) {
    while (chunk.length) {
      if (upload) {
        const count = chunk.copy(upload.bytes, upload.offset)
        upload.offset += count
        chunk = chunk.subarray(count)
        if (upload.offset === upload.bytes.length) {
          upload.request.payload.bytes = upload.bytes
          void receive(upload.request)
          upload = null
        }
        continue
      }
      const newline = chunk.indexOf(10)
      if (newline === -1) {
        line.push(chunk)
        break
      }
      line.push(chunk.subarray(0, newline))
      chunk = chunk.subarray(newline + 1)
      const json = line.length === 1 ? line[0] : Buffer.concat(line)
      line = []
      let request
      try {
        request = JSON.parse(json, (_key, value) => typeof value?.walltideBytes === 'string'
          ? Buffer.from(value.walltideBytes, 'base64') : value)
      } catch { continue }
      if (request?.channel === 'download:save' && request.uploadLength !== undefined) {
        const length = request.uploadLength
        if (!request.payload || !Number.isSafeInteger(length) || length <= 0 || length > MAX_MEDIA_BYTES)
          throw new Error('无效的图片传输数据')
        upload = { request, bytes: Buffer.allocUnsafe(length), offset: 0 }
      } else {
        void receive(request)
      }
    }
  }
  if (upload) throw new Error('图片传输提前结束')
}

readRequests().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => {
  sessionProxy.close()
  wallpaper?.dispose()
  loader.close()
  db.close()
  process.exit()
})
