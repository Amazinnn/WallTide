/* wallpaper/native.cjs — Windows 桌面壁纸的系统调用（ADR-0028 D6）
 *
 * 全部走 koffi 直调 user32.dll / 注册表，**不自编 C++ DLL**：
 *   - 设壁纸：SystemParametersInfoW(SPI_SETDESKWALLPAPER)
 *   - 读壁纸：SystemParametersInfoW(SPI_GETDESKWALLPAPER)  ← 探针恢复原壁纸靠它
 *   - 填充模式：HKCU\Control Panel\Desktop 的 WallpaperStyle / TileWallpaper
 *
 * 为什么填充模式写注册表而不是在 canvas 里裁剪（ADR-0028 D6）：
 * 系统按屏幕实际分辨率缩放，多分辨率与 DPI 变化下永远正确；自己裁剪则要把
 * 「屏幕尺寸」这个会变的外部状态耦合进图片生成，换显示器就得重生成全部缓存。
 *
 * 非 Windows / koffi 加载失败时，所有导出函数安全降级（isAvailable() 为 false），
 * 绝不让 require 本身抛错 —— 否则整个主进程会因为这个模块起不来。
 */
const { execFileSync } = require('node:child_process')

const SPI_SETDESKWALLPAPER = 0x0014
const SPI_GETDESKWALLPAPER = 0x0073
const SPIF_UPDATEINIFILE = 0x01
const SPIF_SENDCHANGE = 0x02

/** 六种填充模式 → 注册表值（ADR-0028 / spec desktop-wallpaper「填充模式」） */
const FILL_MODES = Object.freeze({
  fill: { style: '10', tile: '0', label: '填充' },
  fit: { style: '6', tile: '0', label: '适应' },
  stretch: { style: '2', tile: '0', label: '拉伸' },
  tile: { style: '0', tile: '1', label: '平铺' },
  center: { style: '0', tile: '0', label: '居中' },
  span: { style: '22', tile: '0', label: '跨显示器' }
})
const DEFAULT_FILL = 'fill'

let user32 = null
let loadError = null

function load() {
  if (user32 || loadError) return
  if (process.platform !== 'win32') {
    loadError = '仅 Windows 支持'
    return
  }
  try {
    const koffi = require('koffi')
    user32 = koffi.load('user32.dll')
  } catch (e) {
    loadError = `koffi 加载 user32.dll 失败：${(e && e.message) || e}`
  }
}

function isAvailable() {
  load()
  return !!user32
}

function unavailableError() {
  return loadError || '系统调用不可用'
}

/**
 * 读取当前桌面壁纸的绝对路径（探针恢复原壁纸必需）。
 * @returns {string} 读不到时返回空串
 */
function getWallpaper() {
  load()
  if (!user32) return ''
  try {
    const fn = user32.func('SystemParametersInfoW', 'bool', [
      'uint32',
      'uint32',
      'void*',
      'uint32'
    ])
    const buf = Buffer.alloc(520 * 2) // MAX_PATH(260) 的 ucs2 缓冲，按 520 留余量
    const ok = fn(SPI_GETDESKWALLPAPER, 520, buf, 0)
    if (!ok) return ''
    return buf.toString('ucs2').replace(/\u0000[\s\S]*$/, '')
  } catch {
    return ''
  }
}

/**
 * 把一个绝对路径设为桌面壁纸。
 *
 * 注意：只负责「设哪张图」，填充模式是独立的一步（见 setFillMode）。
 * 两者正交 —— 同一张图切换填充模式不需要重新下载或重新合成。
 *
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
function setWallpaper(filePath) {
  load()
  if (!user32) return { ok: false, error: unavailableError() }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: '壁纸路径不能为空' }
  }
  try {
    const fn = user32.func('SystemParametersInfoW', 'bool', [
      'uint32',
      'uint32',
      'str16',
      'uint32'
    ])
    const ok = fn(
      SPI_SETDESKWALLPAPER,
      0,
      filePath,
      SPIF_UPDATEINIFILE | SPIF_SENDCHANGE
    )
    if (!ok) return { ok: false, error: 'SystemParametersInfoW 返回失败' }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `设置壁纸失败：${(e && e.message) || e}` }
  }
}

/**
 * 设置填充模式。非法值直接拒绝，不写注册表（spec 要求）。
 *
 * 校验必须走 `hasOwnProperty`：直接 `FILL_MODES[mode]` 时，
 * `'__proto__'` / `'constructor'` 这类原型链键名会返回真值对象，绕过校验
 * 并把 `undefined` 写进注册表（实测会把 WallpaperStyle 写成 0，即桌面被
 * 悄悄改成「居中」）。这是本模块唯一会改系统状态的地方，不能有这个口子。
 *
 * @param {'fill'|'fit'|'stretch'|'tile'|'center'|'span'} mode
 */
function setFillMode(mode) {
  if (typeof mode !== 'string' || !Object.prototype.hasOwnProperty.call(FILL_MODES, mode)) {
    return { ok: false, error: `未知的填充模式：${String(mode)}` }
  }
  const spec = FILL_MODES[mode]
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持' }
  try {
    const reg = (value, data) =>
      execFileSync(
        'reg',
        [
          'add',
          'HKCU\\Control Panel\\Desktop',
          '/v',
          value,
          '/t',
          'REG_SZ',
          '/d',
          data,
          '/f'
        ],
        { stdio: 'ignore', windowsHide: true }
      )
    reg('WallpaperStyle', spec.style)
    reg('TileWallpaper', spec.tile)
    return { ok: true, mode, style: spec.style, tile: spec.tile }
  } catch (e) {
    return { ok: false, error: `写注册表失败：${(e && e.message) || e}` }
  }
}

/**
 * 读取当前填充模式（探针要恢复原状，不能只恢复图片不恢复填充）。
 * @returns {'fill'|'fit'|'stretch'|'tile'|'center'|'span'|null}
 */
function getFillMode() {
  if (process.platform !== 'win32') return null
  const read = (name) => {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Control Panel\\Desktop', '/v', name],
        { encoding: 'utf8', windowsHide: true }
      )
      const m = /REG_SZ\s+(\S+)/.exec(out)
      return m ? m[1] : null
    } catch {
      return null
    }
  }
  const style = read('WallpaperStyle')
  const tile = read('TileWallpaper')
  if (style === null) return null
  for (const [k, v] of Object.entries(FILL_MODES)) {
    if (v.style === style && v.tile === (tile ?? '0')) return k
  }
  return null
}
/** 让 Explorer 重新读一次壁纸（换填充模式后需要触发重绘才会立刻生效） */
function refresh() {
  load()
  if (!user32) return { ok: false, error: unavailableError() }
  try {
    const fn = user32.func('SystemParametersInfoW', 'bool', [
      'uint32',
      'uint32',
      'void*',
      'uint32'
    ])
    // 用当前壁纸路径重设一次，逼 Explorer 重绘
    const cur = getWallpaper()
    if (!cur) return { ok: false, error: '读不到当前壁纸路径' }
    const set = setWallpaper(cur)
    return set
  } catch (e) {
    return { ok: false, error: `刷新失败：${(e && e.message) || e}` }
  }
}

/**
 * 一步到位：先写填充模式，再设图，最后刷新。
 * 顺序很重要 —— 先设图再改注册表，Explorer 不会重读填充方式。
 */
function apply(filePath, fillMode) {
  const m = fillMode || DEFAULT_FILL
  const f = setFillMode(m)
  if (!f.ok) return f
  const w = setWallpaper(filePath)
  if (!w.ok) return w
  return { ok: true, fillMode: m }
}

/** 这些类名是桌面/任务栏/开始菜单本身，不该被当成「全屏程序」 */
const DESKTOP_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow',
  'ApplicationFrameWindow',
  'SysListView32'
])

/**
 * 前台窗口是否占满整块主屏（全屏检测用）。
 *
 * 判定：GetForegroundWindow → GetWindowRect → 矩形与主屏完全吻合（允许 2px 误差），
 * 且类名不是桌面/任务栏本身。**不用 GetSystemMetrics 的屏幕尺寸去猜**，
 * 而是把主屏 rect 传进来比对 —— 多显示器时 GetSystemMetrics 会给虚拟桌面尺寸，
 * 那样副屏上的窗口也会被判成全屏。
 *
 * @param {{width:number, height:number}} screenSize 主屏尺寸（逻辑像素 × scale 得物理像素）
 * @param {number} [scaleFactor]
 */
function getForegroundFullscreen(screenSize, scaleFactor) {
  if (!isAvailable()) return { ok: false, fullscreen: false, error: unavailableError() }
  try {
    const GetForegroundWindow = user32.func('GetForegroundWindow', 'void*', [])
    const GetWindowRect = user32.func('GetWindowRect', 'bool', ['void*', 'void*'])
    const GetClassNameW = user32.func('GetClassNameW', 'int', ['void*', 'void*', 'int'])
    const IsWindowVisible = user32.func('IsWindowVisible', 'bool', ['void*'])
    const koffi = require('koffi')

    const hwnd = GetForegroundWindow()
    if (!koffi.address(hwnd)) return { ok: true, fullscreen: false }
    if (!IsWindowVisible(hwnd)) return { ok: true, fullscreen: false }

    const clsBuf = Buffer.alloc(512)
    const n = GetClassNameW(hwnd, clsBuf, 256)
    const className = n > 0 ? clsBuf.toString('ucs2', 0, n * 2) : ''
    if (DESKTOP_CLASSES.has(className)) {
      return { ok: true, fullscreen: false, className }
    }

    // RECT 是 4 个 int32；用 16 字节缓冲接
    const rectBuf = Buffer.alloc(16)
    if (!GetWindowRect(hwnd, rectBuf)) return { ok: true, fullscreen: false, className }
    const left = rectBuf.readInt32LE(0)
    const top = rectBuf.readInt32LE(4)
    const right = rectBuf.readInt32LE(8)
    const bottom = rectBuf.readInt32LE(12)

    const w = Math.max(0, right - left)
    const h = Math.max(0, bottom - top)
    const sw = Number(screenSize && screenSize.width) || 0
    const sh = Number(screenSize && screenSize.height) || 0
    if (!sw || !sh) return { ok: true, fullscreen: false, className }

    const scale = Number(scaleFactor) > 0 ? Number(scaleFactor) : 1
    const targetW = sw * scale
    const targetH = sh * scale
    const tol = 2
    const fullscreen =
      Math.abs(w - targetW) <= tol &&
      Math.abs(h - targetH) <= tol &&
      Math.abs(left) <= tol &&
      Math.abs(top) <= tol

    return { ok: true, fullscreen, className, rect: { left, top, right, bottom } }
  } catch (e) {
    return { ok: false, fullscreen: false, error: String((e && e.message) || e) }
  }
}

module.exports = {
  FILL_MODES,
  DEFAULT_FILL,
  DESKTOP_CLASSES,
  isAvailable,
  getWallpaper,
  setWallpaper,
  setFillMode,
  getFillMode,
  refresh,
  apply,
  getForegroundFullscreen
}
