import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [vue(), {
    name: 'wallpaper-butterchurn-textures',
    enforce: 'pre',
    transform(source, file) {
      if (!file.replaceAll('\\', '/').includes('/butterchurn/lib/')) return
      // Kaleido Bloom uses only the previous frame. Omit Butterchurn's unused sample photo.
      return source.replace(/this\.clouds2Image = new Image\(\);[\s\S]*?this\.clouds2Image\.src = '[^']+';/, '')
    }
  }],
  define: {
    // 构建时间戳：标题栏显示，用于确认当前窗口跑的是不是最新构建
    __BUILD_TIME__: JSON.stringify(new Date().toLocaleString('zh-CN', { hour12: false }))
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  base: './',
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        app: fileURLToPath(new URL('./index.html', import.meta.url)),
        spectrum: fileURLToPath(new URL('./spectrum.html', import.meta.url))
      }
    },
    chunkSizeWarningLimit: 1500
  },
  worker: {
    // file:// 协议下 ES module worker 会被 Chromium 拒绝加载（静默失败），
    // 必须用 classic worker（iife）才能在本应用的生产构建里跑起来。
    format: 'iife'
  }
})
