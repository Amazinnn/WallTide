/* wallpaper/tray.cjs — 壁纸托盘入口（任务 7.1）
 *
 * 菜单必须包含「退出」：托盘常驻类应用最常见的投诉就是关不掉。
 */
const path = require('node:path')

function makeIcon() {
  const { nativeImage } = require('electron')
  return nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'app-icon.png')).resize({ width: 32 })
}

/**
 * @param {object} deps
 * @param {()=>Promise<any>} deps.onNext            切下一张
 * @param {()=>Promise<any>} [deps.onPrevious]      回到上一张
 * @param {()=>boolean} [deps.canGoPrevious]        有没有上一张（决定菜单项是否可点）
 * @param {()=>void} deps.onTogglePause             暂停/继续
 * @param {()=>void} deps.onOpenWallpaper           打开壁纸设置页
 * @param {()=>void} deps.onShowWindow              显示主窗口
 * @param {()=>void} deps.onQuit                    退出应用
 * @param {()=>boolean} deps.isPaused               当前是否暂停（用户按的）
 * @param {()=>boolean} [deps.isSuspended]          是否因全屏被强制暂停
 * @param {()=>boolean} [deps.isExternalWallpaper]  Windows 换图后等待用户继续
 * @param {()=>string} [deps.getStatus]             副标题/提示文案
 */
function buildTrayItems(deps) {
    const paused = deps.isPaused()
    const suspended = deps.isSuspended ? deps.isSuspended() : false
    const canRotate = deps.canRotate?.() ?? true
    const canPrev = deps.canGoPrevious ? deps.canGoPrevious() : false
    const canNavigate = canRotate && !suspended && !deps.isExternalWallpaper?.()
    return [
      {
        label: deps.getStatus ? deps.getStatus() : '壁纸轮播',
        enabled: false
      },
      { type: 'separator' },
      {
        label: '上一张',
        // 没有历史时置灰，而不是点了没反应 —— 后者让人以为坏了
        enabled: canNavigate && canPrev,
        click: () => {
          if (deps.onPrevious) void deps.onPrevious()
        }
      },
      {
        label: '下一张',
        enabled: canNavigate,
        click: () => {
          void deps.onNext()
        }
      },
      {
        // 全屏自动暂停时不能在这里「继续」：那会跟检测逻辑打架
        label: suspended ? '继续轮播（全屏退出后自动恢复）' : paused ? '继续轮播' : '暂停轮播',
        enabled: canRotate && !suspended,
        click: () => deps.onTogglePause()
      },
      { type: 'separator' },
      {
        label: '壁纸设置…',
        click: () => deps.onOpenWallpaper()
      },
      {
        label: '显示主窗口',
        click: () => deps.onShowWindow()
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => deps.onQuit()
      }
    ]
}

function createTray(deps) {
  const { Tray, Menu } = require('electron')
  const tray = new Tray(makeIcon())
  tray.setToolTip('壁纸轮播')
  let lastLabels = []
  let lastEnabled = []
  function rebuild() {
    const items = buildTrayItems(deps)
    lastLabels = items.map((i) => i.label || `<${i.type}>`)
    // Electron 默认 enabled=true；显式记下来，探针才能断言「上一张」是否置灰
    lastEnabled = items.map((i) => (i.enabled === undefined ? true : i.enabled === true))
    tray.setContextMenu(Menu.buildFromTemplate(items))
  }

  rebuild()

  tray.on('click', deps.onShowWindow)

  return {
    tray,
    /** 状态变了要刷新菜单文案（暂停/继续/上一张可用性都会变） */
    refresh: rebuild,
    /** 探针用：菜单项文案（含 `<separator>`） */
    getMenuLabels: () => lastLabels.slice(),
    /** 探针用：菜单项可用性（与 labels 同序） */
    getMenuEnabled: () => lastEnabled.slice(),
    destroy: () => {
      try {
        tray.destroy()
      } catch {
        /* 已销毁 */
      }
    }
  }
}

module.exports = { createTray, makeIcon, buildTrayItems }
