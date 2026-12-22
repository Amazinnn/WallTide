const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { defaults, palettes, maxSensitivity } = require('./spectrum-presets.json')

const shapes = ['bars', 'circle', 'mirror', 'ripples', 'terrain', 'kaleidoscope', ...Object.keys(defaults)]

const DEFAULT_VISUAL = Object.freeze({
  enabled: false, shape: 'bars', colorMode: 'fixed', color: '#8bd5ff',
  x: 0.5, y: 0.82, size: 0.37, sensitivity: 1
})

function bounded(value, min, max, fallback) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value)) : fallback
}

function transitionOptions(draft) {
  const style = draft?.style
  return {
    style: style === 'fade' || style === 'blur' ? style : 'none',
    durationMs: Math.round(bounded(draft?.durationMs, 200, 10000, 2000))
  }
}

function visualOptions(draft) {
  const shape = shapes.includes(draft?.shape) ? draft.shape : 'bars'
  const scene = Object.hasOwn(defaults, shape) ? defaults[shape] : null
  const mode = draft?.colorMode
  const colorMode = shape === 'kaleidoscope' ? 'fixed' : ['fixed', 'wallpaper', 'gradient'].includes(mode)
    ? mode : scene ? 'gradient' : 'fixed'
  return {
    enabled: draft?.enabled === true,
    shape, colorMode,
    color: validColor(draft?.color) ? draft.color : DEFAULT_VISUAL.color,
    x: bounded(draft?.x, 0, 1, scene?.x ?? DEFAULT_VISUAL.x),
    y: bounded(draft?.y, 0, 1, scene?.y ?? DEFAULT_VISUAL.y),
    size: bounded(draft?.size, 0.1, 0.8, scene?.size ?? DEFAULT_VISUAL.size),
    sensitivity: bounded(draft?.sensitivity, 0.25, maxSensitivity, DEFAULT_VISUAL.sensitivity),
    gradient: gradientOptions(draft?.gradient, palettes[scene?.palette || '冰川']),
    auxiliaryEnabled: !!scene && draft?.auxiliaryEnabled !== false,
    auxiliaryStrength: bounded(draft?.auxiliaryStrength, 0, 1, 0.55),
    title: typeof draft?.title === 'string' ? draft.title.trim().slice(0, 48) : '',
    subtitle: typeof draft?.subtitle === 'string' ? draft.subtitle.trim().slice(0, 64) : ''
  }
}

function validColor(color) {
  return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)
}

function gradientOptions(value, defaults) {
  const stops = Array.isArray(value?.stops) ? value.stops.slice(0, 5)
    .filter(stop => validColor(stop?.color) && typeof stop.offset === 'number' && Number.isFinite(stop.offset))
    .map(stop => ({ offset: bounded(stop.offset, 0, 1, 0), color: stop.color }))
    .sort((a, b) => a.offset - b.offset) : []
  return {
    stops: stops.length >= 2 ? stops : defaults.map((color, index) => ({ offset: index / (defaults.length - 1), color })),
    direction: value?.direction === 'vertical' ? 'vertical' : 'horizontal',
    angle: Math.round(bounded(value?.angle, 0, 360, 0))
  }
}

function visualProfiles(saved) {
  return Object.fromEntries(shapes.filter(shape => saved?.[shape] && typeof saved[shape] === 'object')
    .map(shape => [shape, visualOptions({ ...saved[shape], shape })]))
}

function findExecutable(packaged) {
  if (packaged) return path.join(process.resourcesPath, 'wallpaper-motion', 'WallpaperMotion.exe')
  const root = path.resolve(__dirname, '../../native/WallpaperMotion/bin')
  const builds = ['Release', 'Debug'].map(config => path.join(root, config, 'net8.0-windows', 'WallpaperMotion.exe'))
  return builds.filter(file => fs.existsSync(file))
    .sort((a, b) => fs.statSync(b.replace(/\.exe$/, '.dll')).mtimeMs - fs.statSync(a.replace(/\.exe$/, '.dll')).mtimeMs)[0] || builds[0]
}

function createMotion({ packaged, onBands, onAudioStatus, onFailure, executable = findExecutable(packaged), spectrumFactory }) {
  const pending = new Map()
  let child
  let startup
  let nextId = 0
  let closed = false
  let spectrumHost
  let candidate
  let previewAudio = false
  let suspended = false
  let visualQueue = Promise.resolve()
  let backgroundFile
  let backgroundVersion
  let readCover

  function start() {
    if (closed) return Promise.reject(new Error('壁纸应用正在退出'))
    if (startup) return startup
    if (!fs.existsSync(executable)) return Promise.reject(new Error('找不到 Windows 壁纸动效组件'))
    startup = new Promise((resolve, reject) => {
      const process = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      child = process
      const lines = createInterface({ input: process.stdout })
      let failed = false
      const timer = setTimeout(() => {
        finish(new Error('启动 Windows 壁纸动效组件超时'))
        process.kill()
      }, 5000)
      timer.unref()

      function finish(error) {
        if (failed) return
        failed = true
        clearTimeout(timer)
        lines.close()
        if (child === process) {
          child = null
          startup = null
        }
        reject(error)
        for (const entry of pending.values()) entry.reject(error)
        pending.clear()
        if (!closed) {
          spectrumHost?.dispose()
          spectrumHost = undefined
          onFailure?.(error.message)
        }
      }

      lines.on('line', line => {
        let message
        try { message = JSON.parse(line) } catch { return }
        if (message.type === 'ready') {
          clearTimeout(timer)
          resolve(process)
        } else if (message.type === 'result') {
          const entry = pending.get(message.id)
          if (entry) {
            pending.delete(message.id)
            if (message.ok) entry.resolve()
            else entry.reject(new Error(message.error || '壁纸动效操作失败'))
          }
        } else if (message.type === 'bands') {
          spectrumHost?.frame(message)
          if (previewAudio) onBands?.(message)
        }
        else if (message.type === 'audioStatus') onAudioStatus?.(message.error ?? null)
        else if (message.type === 'failure') onFailure?.(message.error)
      })
      process.on('error', finish)
      process.stdin.on('error', finish)
      process.once('exit', () => finish(new Error('Windows 壁纸动效组件已退出')))
    })
    return startup
  }

  async function nativeRequest(type, args, startIfAbsent = true) {
    if (!child && !startIfAbsent) return
    const process = await start()
    const id = ++nextId
    const deadline = Math.max(5000, (args?.durationMs || 0) + 5000)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Windows 壁纸动效组件没有响应'))
        process.kill()
      }, deadline)
      timer.unref()
      pending.set(id, {
        resolve: () => { clearTimeout(timer); resolve() },
        reject: error => { clearTimeout(timer); reject(error) }
      })
      process.stdin.write(JSON.stringify({ id, type, ...args }) + '\n', error => {
        if (!error) return
        const entry = pending.get(id)
        pending.delete(id)
        entry?.reject(error)
      })
    })
  }

  function request(type, args, startIfAbsent = true) {
    if (type === 'accent') {
      backgroundFile = args.image
      backgroundVersion = args.version
      readCover = args.readCover
      spectrumHost?.setBackground(backgroundFile, backgroundVersion, readCover)
      candidate?.setBackground(backgroundFile, backgroundVersion, readCover)
    } else if (type === 'audio') {
      previewAudio = args.enabled
    } else if (type === 'suspend') {
      suspended = args.enabled
      spectrumHost?.suspend(suspended)
    } else if (type === 'visual') {
      backgroundFile = args.image
      backgroundVersion = args.version
      readCover = args.readCover
      const next = visualQueue.then(async () => {
        if (closed) throw new Error('壁纸应用正在退出')
        const options = args.visual
        const previous = spectrumHost
        if (options.enabled) {
          const factory = spectrumFactory ?? require('./spectrum-host.cjs').createSpectrumHost
          candidate = factory(options, nativeRequest, error => {
            spectrumHost?.dispose()
            spectrumHost = undefined
            void nativeRequest('visual', { visual: { enabled: false } }, false).catch(() => {})
            onFailure?.(error)
          }, backgroundFile, backgroundVersion, readCover)
        }
        try {
          await candidate?.stage
          await previous?.suspend(true)
          await nativeRequest(type, args, startIfAbsent)
          previous?.dispose()
          spectrumHost = candidate
          spectrumHost?.commit()
          spectrumHost?.suspend(suspended)
        } catch (error) {
          candidate?.dispose()
          previous?.suspend(suspended)
          throw error
        } finally { candidate = undefined }
      })
      visualQueue = next.catch(() => {})
      return next
    }
    return nativeRequest(type, args, startIfAbsent)
  }

  function dispose() {
    closed = true
    candidate?.dispose()
    spectrumHost?.dispose()
    if (!child) return
    const process = child
    // EOF runs the native cleanup path, including if Electron exits unexpectedly.
    process.stdin.end()
    const timer = setTimeout(() => process.kill(), 1500)
    timer.unref()
    process.once('exit', () => clearTimeout(timer))
    process.unref()
  }

  return { request, dispose }
}

module.exports = { createMotion, transitionOptions, visualOptions, visualProfiles }
