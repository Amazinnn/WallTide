import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import './style.css'
import { installWallpaperComposer } from './lib/wallpaper-render'

// 全局错误捕获（无头 E2E 收集用；生产仅打印）
const isE2E = location.search.includes('e2e=1')
if (isE2E) {
  const w = window as unknown as { __errs: string[] }
  w.__errs = []
  window.addEventListener('error', (e) => {
    w.__errs.push(String((e.error && e.error.stack) || e.message))
  })
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { stack?: string } | string
    w.__errs.push('REJ ' + String((typeof r === 'object' && r && r.stack) || r))
  })
}

const pinia = createPinia()
const app = createApp(App)
app.use(pinia)

// 无头 E2E 钩子：必须在 mount 之前注册（mount 抛错也能拿到 store 工厂）
if (isE2E) {
  ;(window as unknown as { __stores: unknown }).__stores = {
    pinia,
    useAppStore: async () => (await import('./stores/app')).useAppStore(pinia),
    useSettingsStore: async () => (await import('./stores/settings')).useSettingsStore(pinia)
  }
}

// 固定深色液态玻璃：不跟随系统浅色主题（浅色会把 --bg 变成 #fafafa，整屏发白）
document.documentElement.dataset.theme = 'dark'

try {
  app.mount('#app')
} catch (e) {
  console.error('[mount-failed]', (e as Error).stack || e)
  throw e
}

// 壁纸合成监听：主进程把「要转码/加滤镜」的原图发过来，这里用 canvas 处理再回传。
// 必须在渲染层启动时就装好——轮播可能在上一次运行里就已经在跑，首张图可能随时到来。
installWallpaperComposer()
