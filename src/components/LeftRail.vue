<template>
  <aside class="glass h-full w-56 flex flex-col t-panel">
    <!-- 上区：源开关 + 过滤 -->
    <div class="p-3 space-y-3 overflow-y-auto">
      <section>
        <h3 class="text-[11px] mb-2" style="color: var(--text-muted)">壁纸源 <span class="opacity-60">（🌐=代理访问）</span></h3>
        <div class="space-y-1">
          <label v-for="s in sourceList" :key="s.id" class="flex items-center gap-2 text-xs cursor-pointer t-micro hover:bg-white/5 rounded px-1.5 py-1">
            <input type="checkbox" :checked="settings.enabledSources.includes(s.id)" class="accent-white"
              :data-source-toggle="s.id"
              :disabled="settings.savingSources || settings.pausedSources.get(s.id)?.checking || (settings.manualEnabledSources.length === 1 && settings.enabledSources.includes(s.id))"
              @change="toggleSource(s.id, $event)" />
            <span class="flex-1 truncate">{{ s.name }}</span>
            <span v-if="settings.pausedSources.has(s.id)" :data-source-paused="s.id" class="text-[10px] text-amber-300"
              role="status" title="图片加载失败，已暂时暂停。勾选可立即复测。">{{ settings.pausedSources.get(s.id)?.checking ? '复测中' : '暂时暂停' }}</span>
            <!-- 源异常红点 -->
            <span v-else-if="app.sourceErrors[s.id]" class="tip-host relative w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0">
              <span class="tooltip-bubble glass" style="max-width: 220px; white-space: normal">{{ s.name }}：{{ app.sourceErrors[s.id].error }}</span>
            </span>
            <!-- 每源代理开关 -->
            <button
              class="tip-host relative p-0.5 rounded t-micro shrink-0"
              :class="settings.isProxyOn(s.id) ? 'text-sky-300' : 'opacity-35'"
              @click.prevent.stop="settings.toggleSourceProxy(s.id)"
            >
              <GlobeIcon class="w-3 h-3" />
              <span class="tooltip-bubble glass">代理访问：{{ settings.isProxyOn(s.id) ? '开' : '关' }}</span>
            </button>
          </label>
        </div>
      </section>
      <section>
        <h3 class="text-[11px] mb-2" style="color: var(--text-muted)">内容分级</h3>
        <div class="flex gap-1">
          <button v-for="r in ratings" :key="r.v" class="flex-1 text-[11px] py-1 rounded t-micro" :class="settings.defaultRating === r.v ? 'bg-white/15' : 'hover:bg-white/5'" @click="settings.setDefaultRating(r.v)">
            {{ r.label }}
          </button>
        </div>
      </section>
      <section>
        <h3 class="text-[11px] mb-2" style="color: var(--text-muted)">最低分辨率</h3>
        <div class="flex gap-1">
          <button v-for="a in atleasts" :key="a" class="flex-1 text-[11px] py-1 rounded t-micro hover:bg-white/5" @click="app.runSearch(app.queryInput ? app.queryInput + ' ' + a : a)">
            {{ a.replace('atleast=', '') }}
          </button>
        </div>
      </section>
    </div>

    <!-- 下区：页导航 -->
    <nav class="mt-auto p-3 space-y-1 border-t" style="border-color: var(--panel-border)">
      <button v-for="n in navs" :key="n.v" class="w-full flex items-center gap-2 text-xs px-2 py-1.5 rounded t-micro" :class="app.view === n.v ? 'bg-white/12' : 'hover:bg-white/5'" @click="app.switchView(n.v)">
        <component :is="n.icon" class="w-4 h-4" />
        <span>{{ n.label }}</span>
        <span v-if="n.v === 'follows' && unread" class="ml-auto text-[10px] px-1.5 rounded-full bg-white/15">{{ unread }}</span>
      </button>
    </nav>
  </aside>
</template>

<script setup lang="ts">
import { Sparkles, Star, Eye, Download, Image as ImageIcon, Globe as GlobeIcon } from 'lucide-vue-next'
import { computed, onMounted, ref } from 'vue'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import { api } from '@/lib/ipc'

const app = useAppStore()
const settings = useSettingsStore()

// 源清单来自后端 sources:list（ADR-0016）：插件热装载后自动出现，前端零硬编码
const sourceList = computed(() => settings.allSources.map((s) => ({ id: s.id, name: s.name })))
async function toggleSource(id: string, event: Event) {
  const checkbox = event.currentTarget as HTMLInputElement
  if (settings.pausedSources.has(id)) {
    checkbox.checked = false
    await settings.retrySource(id)
    return
  }
  try {
    await settings.toggleSource(id)
  } catch {
    app.appError = '保存来源开关失败，请重试'
  } finally {
    checkbox.checked = settings.enabledSources.includes(id)
  }
}
const ratings = [
  { v: 'safe' as const, label: 'Safe' },
  { v: 'sketchy' as const, label: 'Sketchy' },
  { v: 'nsfw' as const, label: 'NSFW' },
  { v: 'all' as const, label: 'All' }
]
const atleasts = ['atleast=1920x1080', 'atleast=2560x1440', 'atleast=3840x2160']

/**
 * 壁纸能力探测：主进程在非 Windows 时不初始化壁纸子系统，
 * 那些 IPC 通道根本不存在，调用会 reject —— 这里静默降级成「不显示入口」。
 */
const wallpaperAvailable = ref(false)
onMounted(async () => {
  try {
    const s = await api().wallpaperState()
    wallpaperAvailable.value = !!s?.available
  } catch {
    wallpaperAvailable.value = false
  }
})

const navs = computed(() => [
  { v: 'feed' as const, label: '推荐', icon: Sparkles },
  { v: 'favorites' as const, label: '收藏', icon: Star },
  { v: 'follows' as const, label: '关注动态', icon: Eye },
  { v: 'downloads' as const, label: '下载管理', icon: Download },
  // 壁纸入口：拿不到能力就不显示（ADR-0028 平台门控）
  ...(wallpaperAvailable.value
    ? [{ v: 'wallpaper' as const, label: '壁纸', icon: ImageIcon }]
    : [])
])
const unread = 0
</script>

<style scoped>
aside {
  position: absolute;
  left: 3rem;
  top: 0.625rem;
  bottom: 0.625rem;
  z-index: 20;
  border-radius: 0 14px 14px 0;
}
</style>
