const path = require('node:path')
const fs = require('node:fs/promises')
const { BrowserWindow, nativeImage, screen } = require('electron')
const { defaults } = require('./spectrum-presets.json')

let cachedBackground

function encodeSpectrumImage(body) {
  if (!body?.length || body.length > 48 * 1024 * 1024) return null
  const image = nativeImage.createFromBuffer(body)
  const { width, height } = image.getSize()
  const scale = Math.min(1, 1920 / width, 1440 / height)
  const bytes = image.isEmpty() ? body : (scale < 1 ? image.resize({
    width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'best'
  }) : image).toJPEG(94)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function readSpectrumBackground(file, version) {
  if (!file) return Promise.resolve(null)
  if (cachedBackground?.file === file && cachedBackground.version === version) return cachedBackground.data
  const data = (async () => {
    try {
      if ((await fs.stat(file)).size > 48 * 1024 * 1024) return null
      return encodeSpectrumImage(await fs.readFile(file))
    } catch { return null }
  })()
  cachedBackground = { file, version, data }
  return data
}

function textureArgs(texture) {
  const { handle: platformHandle, sharedTextureHandle, pixelFormat, codedSize, visibleRect, widgetType } = texture.textureInfo
  const textureHandle = platformHandle?.ntHandle ?? sharedTextureHandle
  if (widgetType !== 'frame' || pixelFormat !== 'bgra' || visibleRect.x || visibleRect.y ||
      codedSize.width !== visibleRect.width || codedSize.height !== visibleRect.height ||
      !Buffer.isBuffer(textureHandle) || textureHandle.length !== 8) throw new Error('声音效果的离屏纹理格式不受支持')
  const handle = Number(textureHandle.readBigUInt64LE())
  if (!Number.isSafeInteger(handle) || handle <= 0) throw new Error('声音效果的离屏纹理句柄无效')
  return { sourcePid: process.pid, texture: handle, ...codedSize }
}

function hostSize(limit = 1080) {
  const { size, scaleFactor } = screen.getPrimaryDisplay()
  // Leave headroom for Chromium's aligned texture dimensions at fractional DPI.
  const maxWidth = limit === 2160 ? 3840 : 1880
  const scale = Math.min(1, maxWidth / (size.width * scaleFactor), limit / (size.height * scaleFactor))
  // Electron's offscreen compositor uses a 1× backing surface even on a scaled monitor.
  return { width: Math.floor(size.width * scaleFactor * scale), height: Math.floor(size.height * scaleFactor * scale) }
}

function createSpectrumHost(layout, nativeRequest, onFailure, image, version, readCover) {
  const isScene = Object.hasOwn(defaults, layout.shape)
  const usesBackground = layout.shape === 'cover-wave' || layout.shape === 'record-ring'
  const maximumQuality = ['bars', 'mirror', 'edge-spectrum', 'record-ring'].includes(layout.shape) ? 2160 : 1080
  const initialSize = hostSize(maximumQuality)
  const win = new BrowserWindow({
    ...initialSize, show: false, transparent: true, useContentSize: true,
    webPreferences: {
      backgroundThrottling: false,
      offscreen: { useSharedTexture: true },
      preload: path.join(__dirname, 'spectrum-preload.cjs'),
      sandbox: true,
      contextIsolation: true
    }
  })
  // BrowserWindow's initial size is clamped to the work area on Windows.
  win.setContentSize(initialSize.width, initialSize.height)
  const view = win.webContents
  view.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.on('will-navigate', event => event.preventDefault())
  // Share a compositor opportunity between consecutive 30 Hz audio samples.
  view.setFrameRate(60)
  let staged = false
  let committed = false
  let paused = false
  let closed = false
  let running = false
  let active = false
  let recordOpacity = 0
  let frameInFlight
  let resolveStage
  let rejectStage
  let timer
  let quietClear
  let lastWidth = initialSize.width
  let lastHeight = initialSize.height
  let slowFrames = 0
  let lastPaintTime = 0
  let quality = maximumQuality
  let reducedQuality = false
  let loaded = false
  let backgroundRevision = 0

  async function setBackground(file, fileVersion, loadCover) {
    image = file
    version = fileVersion
    readCover = loadCover
    if (!loaded || !usesBackground || closed) return
    const revision = ++backgroundRevision
    const bytes = await (loadCover?.() ?? readSpectrumBackground(file, fileVersion)).catch(() => null)
    if (!closed && revision === backgroundRevision) view.send('spectrum:background', bytes)
  }

  const stage = new Promise((resolve, reject) => { resolveStage = resolve; rejectStage = reject })
  timer = setTimeout(() => rejectStage(new Error('声音效果没有生成可用的共享纹理')), 6500)

  function fail(error) {
    if (closed) return
    if (committed) onFailure(error)
    else rejectStage(new Error(error))
  }

  view.on('render-process-gone', (_event, detail) => fail(`声音效果渲染进程已退出：${detail.reason}`))
  view.on('ipc-message', (_event, channel, value, opacity) => {
    if (channel === 'spectrum:failed') {
      fail(String(value))
    } else if (channel === 'spectrum:painted') {
      if (!committed) {
        staged = value === true
        if (staged) view.invalidate()
      }
      else {
        active = value === true
        recordOpacity = Number.isFinite(opacity) ? opacity : 0
        if (!active && running && !quietClear) {
          const previousFrame = frameInFlight
          running = false
          view.stopPainting()
          quietClear = Promise.resolve(previousFrame).then(() => {
            if (!closed && !paused) return nativeRequest('clearSpectrum', null, false)
          }).catch(error => fail(error.message)).finally(() => { quietClear = undefined })
        }
      }
    }
  })

  view.on('paint', (event) => {
    const texture = event.texture
    if (!texture) return
    if (closed || paused || frameInFlight || (committed ? !active : !staged)) {
      texture.release()
      return
    }
    const now = performance.now()
    const minimumQuality = maximumQuality === 2160 ? 1080 : 720
    if (committed && lastPaintTime && quality > minimumQuality) {
      slowFrames = now - lastPaintTime > 52 ? slowFrames + 1 : Math.max(0, slowFrames - 1)
      if (isScene && slowFrames >= 12) reducedQuality = true
      if (slowFrames >= (isScene ? 32 : 18)) {
        quality = minimumQuality
        const { width, height } = hostSize(quality)
        win.setContentSize(width, height)
      }
    }
    lastPaintTime = now
    frameInFlight = Promise.resolve().then(async () => {
      try {
        const args = textureArgs(texture)
        if (!committed) {
          await nativeRequest('probeSpectrum', args)
          clearTimeout(timer)
          resolveStage()
        } else {
          await nativeRequest('spectrumFrame', { ...args, recordOpacity }, false)
        }
      } catch (error) { fail(error.message) }
      finally {
        texture.release()
        frameInFlight = undefined
      }
    })
  })

  function frame(audio) {
    if (!committed || closed || paused || quietClear) return
    const waveformAudible = layout.shape === 'cover-wave' && (audio.waveformPeak ?? 0) * layout.sensitivity >= 0.016
    const hasAudio = waveformAudible || audio.bands.some(band => band * layout.sensitivity >= 0.016)
    if (!running && !hasAudio) return
    if (!running) {
      running = true
      lastPaintTime = 0
      view.startPainting()
    }
    const size = hostSize(quality)
    if (size.width !== lastWidth || size.height !== lastHeight) {
      lastWidth = size.width
      lastHeight = size.height
      win.setContentSize(lastWidth, lastHeight)
    }
    const color = layout.colorMode === 'wallpaper' ? audio.accent || layout.color : layout.color
    view.send('spectrum:frame', { layout: { ...layout, color }, audio, reducedQuality })
  }

  function suspend(value) {
    if (closed) return
    paused = value
    if (!value) return
    running = active = false
    view.stopPainting()
    view.send('spectrum:frame', null)
    return frameInFlight
  }

  function dispose() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    rejectStage(new Error('声音效果已停止'))
    if (frameInFlight) void frameInFlight.finally(() => win.destroy())
    else win.destroy()
  }

  void win.loadFile(path.join(__dirname, '../../dist/spectrum.html')).then(() => {
    if (closed) return
    loaded = true
    void setBackground(image, version, readCover)
    view.send('spectrum:frame', { layout, test: true })
  }).catch(error => fail(error.message))

  return {
    stage, frame, suspend, dispose, setBackground,
    commit() {
      committed = true
      view.stopPainting()
      view.send('spectrum:frame', null)
    }
  }
}

module.exports = { createSpectrumHost, readSpectrumBackground, encodeSpectrumImage }
