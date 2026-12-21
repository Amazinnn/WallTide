<template>
  <header class="h-9 flex items-center justify-between px-3 drag glass rounded-none border-0 border-b" style="border-radius: 0">
    <div class="flex items-center gap-2 text-xs" style="color: var(--text-muted)">
      <span class="font-medium" style="color: var(--text)">Wallpaper</span>
      <span>{{ subtitle }}</span>
      <!-- 版本可见性：确认当前跑的是不是最新构建 -->
      <span class="tip-host relative px-1 py-0.5 rounded text-[10px] opacity-50 hover:opacity-90 t-micro">{{ buildTag }}</span>
    </div>
    <div class="flex items-center gap-1 no-drag">
      <button class="w-9 h-9 grid place-items-center t-micro hover:bg-white/10" @click="api().windowMin()">
        <MinusIcon class="w-3.5 h-3.5" />
      </button>
      <button class="w-9 h-9 grid place-items-center t-micro hover:bg-white/10" @click="api().windowMax()">
        <SquareIcon class="w-3 h-3" />
      </button>
      <button class="w-9 h-9 grid place-items-center t-micro hover:bg-red-500/80" @click="api().windowClose()">
        <XIcon class="w-3.5 h-3.5" />
      </button>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Minus as MinusIcon, Square as SquareIcon, X as XIcon } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { api } from '@/lib/ipc'

const app = useAppStore()
declare const __BUILD_TIME__: string
const buildTag = computed(() => `build ${__BUILD_TIME__}`)
const subtitle = computed(() => {
  const map: Record<string, string> = {
    feed: '推荐',
    search: app.queryInput || '搜索',
    favorites: '收藏',
    follows: '关注',
    downloads: '下载管理'
  }
  return map[app.view] || ''
})
</script>

<style scoped>
header {
  backdrop-filter: blur(20px) saturate(1.5);
  -webkit-backdrop-filter: blur(20px) saturate(1.5);
  background: color-mix(in srgb, var(--panel) 60%, transparent);
}
</style>