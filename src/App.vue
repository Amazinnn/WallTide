<template>
  <div class="h-full flex flex-col" @click.capture="closeLeftRailOutside">
    <!-- 工作台根：承载「点击面板外收起详情」的判外逻辑（只有详情打开时才生效） -->
    <TitleBar />
    <div data-workbench class="workbench flex-1 flex min-h-0 relative" @click="onWorkbenchClick">
      <!-- 左缘常驻：展开钮 + 设置齿轮（SPEC: 悬停显形） -->
      <div
        data-keep-selection
        class="absolute left-2.5 top-2.5 bottom-2.5 z-30 flex flex-col items-center py-2 gap-2.5 no-drag"
        @mouseenter="app.leftHover = true"
        @mouseleave="leaveLeftRail"
      >
        <button data-left-trigger class="glass tip-host relative w-9 h-9 grid place-items-center t-micro hover:bg-white/10"
          aria-label="左栏" :aria-expanded="app.leftPinned || app.leftHover" @click="toggleLeftRail">
          <PanelLeftIcon class="w-4 h-4" />
          <span class="tooltip-bubble glass">左栏</span>
        </button>
        <button class="glass tip-host relative w-9 h-9 grid place-items-center t-micro hover:bg-white/10" @click="settings.showSettings = true">
          <SettingsIcon class="w-4 h-4" />
          <span class="tooltip-bubble glass">设置</span>
        </button>
        <!-- 源异常告警：悬停显示各源错误详情 -->
        <button
          v-if="Object.keys(app.sourceErrors).length"
          data-left-trigger
          class="glass tip-host relative w-9 h-9 grid place-items-center t-micro text-amber-300"
          @click="app.leftHover = true"
        >
          <TriangleAlertIcon class="w-4 h-4" />
          <span class="tooltip-bubble glass" style="max-width: 240px; white-space: normal">
            <span v-for="(e, sid) in app.sourceErrors" :key="sid" class="block">{{ sid }}：{{ e.error }}</span>
          </span>
        </button>
      </div>

      <!-- 左栏：悬停滑出 / 钉住 -->
      <Transition name="slide">
        <LeftRail v-if="app.leftPinned || app.leftHover" data-left-rail @mouseleave="leaveLeftRail" />
      </Transition>

      <!-- 中栏 -->
      <main class="flex-1 min-w-0 flex flex-col pl-14">
        <SearchBox data-keep-selection />
        <CenterStage v-if="workbenchOpened" class="flex-1 min-h-0" />
      </main>

      <div data-detail-slot class="detail-slot" :class="{ 'detail-open': app.selectedId, 'detail-drawer': narrow }" :inert="!app.selectedId">
        <Transition name="detail-slide" :duration="settings.reducedMotion ? 0 : 220">
          <div v-if="app.selectedId" class="detail-body">
            <DetailPane :narrow="narrow" />
          </div>
        </Transition>
      </div>
    </div>

    <Lightbox v-if="app.lightbox.open" />
    <BatchBar />
    <DownloadMini />
    <SettingsModal v-if="settings.showSettings" @close="settings.showSettings = false" />
    <FavoriteFoldersModal v-if="app.favoriteEditorPost" :post="app.favoriteEditorPost" @close="app.favoriteEditorPost = null" />
    <!-- 操作失败提示（可读原因，几秒后自行消失） -->
    <Transition name="slide">
      <div
        v-if="app.appError"
        class="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 glass px-3 py-2 text-[11px] max-w-[70vw]"
        style="color: #fca5a5"
        @click="app.appError = ''"
      >
        {{ app.appError }}
      </div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import TitleBar from '@/components/TitleBar.vue'
import LeftRail from '@/components/LeftRail.vue'
import SearchBox from '@/components/SearchBox.vue'
import CenterStage from '@/components/CenterStage.vue'
import DetailPane from '@/components/DetailPane.vue'
import Lightbox from '@/components/Lightbox.vue'
import BatchBar from '@/components/BatchBar.vue'
import DownloadMini from '@/components/DownloadMini.vue'
import SettingsModal from '@/components/SettingsModal.vue'
import FavoriteFoldersModal from '@/components/FavoriteFoldersModal.vue'
import { PanelLeft as PanelLeftIcon, Settings as SettingsIcon, TriangleAlert as TriangleAlertIcon } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import { api } from '@/lib/ipc'

const app = useAppStore()
const settings = useSettingsStore()
const workbenchOpened = ref(new URLSearchParams(window.location.search).get('background') !== '1')
const offWindowShown = workbenchOpened.value ? undefined : api().onWindowShown(() => {
  workbenchOpened.value = true
})

const winWidth = ref(window.innerWidth)
const onResize = () => {
  winWidth.value = window.innerWidth
}
/** 断点：<1100px 右栏转为抽屉；<760px 单栏 */
const narrow = computed(() => winWidth.value < 1100)

function toggleLeftRail() {
  app.leftPinned = !app.leftPinned
  app.leftHover = false
}

function leaveLeftRail(event: MouseEvent) {
  const next = event.relatedTarget
  if (next instanceof Element && next.closest('[data-left-trigger], [data-left-rail]')) return
  app.leftHover = false
}

function closeLeftRailOutside(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('[data-left-trigger], [data-left-rail]')) return
  app.leftPinned = false
  app.leftHover = false
}

/**
 * 点击详情面板与卡片之外的工作台空白处 → 收起详情（specs/app-shell）。
 * 判外靠标记属性，不靠逐个组件 stopPropagation：
 *   · [data-card]        —— 卡片自己处理（toggleDetail）
 *   · [data-detail-pane] —— 面板内交互不收起
 *   · [data-keep-selection] —— 左缘钮、左栏、中栏（搜索框/空态/加载更多）等保持选中
 *   · [data-card-action] —— 收藏/下载钮（已 stop，双保险）
 */
function onWorkbenchClick(e: MouseEvent) {
  if (!app.selectedId) return
  const el = e.target as HTMLElement | null
  if (!el || !el.closest) return
  if (el.closest('[data-card]')) return
  if (el.closest('[data-detail-pane]')) return
  if (el.closest('[data-keep-selection]')) return
  app.clearSelection()
}

/**
 * Esc 清空批量已选（ADR-0023）。灯箱自己也监听 Esc，各管一份：
 * 灯箱先关自己，这里的 clearSelected 幂等无害。
 */
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (app.lightbox.open || settings.showSettings || app.favoriteEditorPost) return
  if (app.selectedIds.size) app.clearSelected()
}

/** 失败提示自行消失（8s），点一下也能立刻收掉 */
let errorTimer: number | null = null
watch(
  () => app.appError,
  (msg) => {
    if (errorTimer) window.clearTimeout(errorTimer)
    if (!msg) return
    errorTimer = window.setTimeout(() => {
      app.appError = ''
      errorTimer = null
    }, 8000) as unknown as number
  }
)

let offWallpaperOpen: (() => void) | undefined
let offSourcesChanged: (() => void) | undefined
onMounted(async () => {
  // 先注册 resize 与下载订阅：不能放在 await 之后，
  // 否则 settings.load() 一旦慢或抛错，断点与下载状态就永久失效。
  window.addEventListener('resize', onResize)
  window.addEventListener('keydown', onKey)
  offWallpaperOpen = api().onWallpaperOpenPage(() => { void app.switchView('wallpaper') })
  offSourcesChanged = api().onSourcesChanged(() => {
    void settings.refreshSources().catch(() => { app.appError = '更新来源列表失败' })
  })
  api().onDownloads((snapshot) => {
    app.downloads = snapshot
  })
  void app.refreshFavoriteIds().catch((error) => console.error('加载收藏状态失败', error))

  try {
    await settings.load()
  } catch (e) {
    console.error('[settings] 加载失败，用默认值继续:', e)
  }
  document.documentElement.dataset.glass = settings.glass
  document.documentElement.dataset.reducedMotion = String(settings.reducedMotion)
  // 兜底同步一次窗口宽度（窗口可能已在注册前完成缩放）
  onResize()
})

onBeforeUnmount(() => {
  offWindowShown?.()
  offWallpaperOpen?.()
  offSourcesChanged?.()
  window.removeEventListener('resize', onResize)
  window.removeEventListener('keydown', onKey)
})
</script>

<style scoped>
.slide-enter-active,
.slide-leave-active {
  transition:
    transform 250ms cubic-bezier(0.16, 1, 0.3, 1),
    opacity 250ms ease-out;
}
.slide-enter-from,
.slide-leave-to {
  transform: translateX(-16px);
  opacity: 0;
}
.workbench { --detail-width: 330px; --detail-motion: 220ms cubic-bezier(0.2, 0, 0.2, 1); }
.detail-slot {
  flex: none;
  position: relative;
  width: 0;
  overflow: clip;
  transition: width var(--detail-motion);
}
.detail-open { width: var(--detail-width); }
.detail-body {
  position: absolute;
  inset: 10px 10px 10px auto;
  width: calc(var(--detail-width) - 10px);
}
.detail-slot.detail-drawer {
  position: absolute;
  inset: 0 0 0 auto;
  width: min(var(--detail-width), 100%);
  z-index: 40;
  pointer-events: none;
}
.detail-drawer .detail-body { width: calc(100% - 10px); }
.detail-open.detail-drawer .detail-body { pointer-events: auto; }
.detail-slide-enter-active,
.detail-slide-leave-active {
  transition: transform var(--detail-motion), opacity 220ms ease;
}
.detail-slide-enter-from,
.detail-slide-leave-to {
  transform: translateX(24px);
  opacity: 0;
}
</style>
