const LOGIN_ITEM_NAME = 'com.wallpaperapp.app'
const STARTUP_ARG = '--startup'

function createLoginStartup(app) {
  const available = process.platform === 'win32' && app.isPackaged
  const options = { args: [STARTUP_ARG], name: LOGIN_ITEM_NAME }
  const getEntry = () => app.getLoginItemSettings(options).launchItems?.find(
    item => item.scope === 'user' && item.name === LOGIN_ITEM_NAME && item.args.join(' ') === STARTUP_ARG
  )
  const enabled = () => available && getEntry()?.enabled === true

  function setEnabled(openAtLogin) {
    if (!available) throw new Error('随 Windows 登录启动仅在 Windows 安装版中可用')
    app.setLoginItemSettings({ ...options, openAtLogin })
    const entry = getEntry()
    if (openAtLogin ? entry?.enabled !== true : entry !== undefined) {
      throw new Error('Windows 未能更新登录启动项')
    }
  }

  function migrate() {
    if (!available) return
    const legacy = app.getLoginItemSettings()
    if (!legacy.openAtLogin) return
    const legacyItems = legacy.launchItems?.filter(item => item.scope === 'user' && item.args.length === 0)
    if (legacyItems?.length !== 1) return
    if (!getEntry() && legacyItems[0].enabled) setEnabled(true)
    // The old build used Electron's default value name.
    if (legacyItems[0].name !== LOGIN_ITEM_NAME) app.setLoginItemSettings({ openAtLogin: false })
    else if (!legacyItems[0].enabled) app.setLoginItemSettings({ ...options, openAtLogin: false })
  }

  return { available, enabled, setEnabled, migrate }
}

module.exports = { createLoginStartup, STARTUP_ARG }
