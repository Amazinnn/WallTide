<template>
  <div ref="wallpaperPage" class="space-y-4 px-4 py-3" data-keep-selection>
    <header class="flex flex-wrap items-center gap-2">
      <button v-if="editor" data-wallpaper-action="back" type="button" :disabled="busy === 'apply'" @click="closeEditor"
        class="glass px-3 py-1.5 rounded text-xs">返回壁纸设置</button>
      <h2 class="text-sm font-medium">{{ editor === 'single' ? '单张壁纸' : editor === 'rotation' ? '收藏夹轮播' : '壁纸设置' }}</h2>
      <template v-if="editor">
        <div v-if="controlsRotation" class="flex flex-wrap gap-1.5 ml-auto">
          <button data-wallpaper-action="previous" class="glass px-2 py-1.5 text-xs disabled:opacity-40"
            :disabled="!state?.canGoPrevious || !!busy || state?.suspended || state?.externalWallpaper" @click="navigate('previous')">上一张</button>
          <button data-wallpaper-action="next" class="glass px-2 py-1.5 text-xs disabled:opacity-40"
            :disabled="!state?.count || busy === 'apply' || state?.suspended || state?.externalWallpaper" @click="navigate('next')">下一张</button>
          <button data-wallpaper-action="toggle-pause" class="glass px-2 py-1.5 text-xs disabled:opacity-40"
            :disabled="!!state?.suspended || busy === 'apply'" @click="togglePause">{{ state?.paused ? '继续' : '暂停' }}</button>
        </div>
        <button data-wallpaper-action="apply-now" class="glass px-3 py-1.5 rounded text-xs disabled:opacity-40"
          :class="{ 'ml-auto': !controlsRotation }" :disabled="!target || !!busy || !!intervalError || !!choicesError"
          @click="applyNow">{{ busy === 'apply' ? '正在应用…' : editor === 'single' ? '应用壁纸' : currentRotation ? '应用当前效果' : '应用轮播' }}</button>
      </template>
    </header>
    <p v-if="loadError" role="alert" class="text-xs text-amber-300">{{ loadError }}</p>
    <p v-else-if="!state" role="status" class="text-xs">正在读取壁纸设置…</p>
    <p v-if="state?.motionError" role="status" class="text-xs text-amber-300">桌面动效暂不可用，已保留静态壁纸。{{ state.motionError }}</p>

    <DisclosureRow v-if="state && !editor" v-model:open="sections.wallpaper" label="桌面壁纸" button-mark="data-wallpaper-section">
      <div class="grid grid-cols-2 gap-3">
      <button data-wallpaper-editor="single" class="glass rounded-lg p-4 text-left min-w-0 hover:bg-white/10 space-y-2" @click="openEditor('single')">
        <span class="block text-sm font-medium">单张壁纸</span>
        <span v-if="state.mode === 'single'" class="block text-xs text-emerald-300">使用中</span>
        <WallpaperRecordImage v-if="state.single" :key="cacheRevision" :image="state.single.image" mode="single" />
        <span class="block text-xs truncate">{{ state.single?.folder || '尚未设置' }}</span>
      </button>
      <button data-wallpaper-editor="rotation" class="glass rounded-lg p-4 text-left min-w-0 hover:bg-white/10 space-y-2" @click="openEditor('rotation')">
        <span class="block text-sm font-medium">收藏夹轮播</span>
        <span v-if="state.mode === 'rotation'" class="block text-xs text-emerald-300">{{ state.externalWallpaper ? '已暂停 · Windows 壁纸已更改' : state.suspended ? '全屏时自动暂停' : state.paused ? '已暂停' : '使用中' }}</span>
        <WallpaperRecordImage v-if="state.rotation?.image" :key="cacheRevision" :image="state.rotation.image" mode="rotation" />
        <span class="block text-xs truncate">{{ state.rotation?.folder || '尚未设置' }}</span>
        <span v-if="state.rotation" class="block text-xs">{{ state.rotation.order === 'random' ? '随机' : '顺序' }} · 每 {{ state.rotation.intervalSec }} 秒</span>
      </button>
      </div>
    </DisclosureRow>
    <DisclosureRow v-if="state && !editor" v-model:open="sections.spectrum" label="声音可视化" button-mark="data-spectrum-section">
      <WallpaperSpectrumEditor v-if="spectrumDraft" :state="state" :draft="spectrumDraft"
        :drafts="spectrumDrafts" @applied="state = $event" />
    </DisclosureRow>

    <template v-if="editor">
      <p v-if="busy || feedback || (controlsRotation && (state?.suspended || state?.lastError || state?.externalWallpaper))"
        class="text-xs text-amber-300" role="status">
        {{ busy ? (busy === 'apply' ? '正在应用壁纸…' : '正在切换壁纸…') : feedback || (state?.suspended ? '全屏程序运行中，轮播已暂停' : state?.externalWallpaper ? 'Windows 壁纸已更改，轮播已暂停' : state?.lastError) }}
      </p>
      <fieldset :disabled="busy === 'apply'" class="wallpaper-editor-layout min-w-0 grid gap-4">
      <section class="min-w-0 self-start">
        <div ref="previewRef" data-wallpaper-preview
          class="relative overflow-hidden glass rounded-lg"
          :style="{ aspectRatio: previewAspect }">
          <canvas v-show="previewStatus === 'ready'" ref="previewCanvas"
            class="absolute inset-0 block w-full h-full touch-none"
            :class="{ 'cursor-move': filters.clock || filters.text.trim() }"
            @pointerdown="onAnchorDown" @pointermove="onAnchorMove"
            @pointerup="dragging = false" @pointercancel="dragging = false" />
          <canvas ref="transitionCanvas" data-wallpaper-transition-preview
            class="absolute inset-0 block w-full h-full pointer-events-none opacity-0" aria-hidden="true" />
          <span v-if="previewPlaying" class="absolute top-2 left-2 rounded bg-black/60 px-2 py-1 text-[11px]">转场预览</span>
          <div v-if="previewStatus !== 'ready'" class="absolute inset-0 grid place-content-center text-center px-4 text-xs" role="status">
            {{ previewMessage }}
          </div>
        </div>
        <p v-if="originalStatus === 'loading' || originalStatus === 'fallback' || originalStatus === 'local-variant'"
          role="status" class="text-[11px] mt-2" style="color: var(--text-muted)">
          {{ originalStatus === 'loading' ? '正在加载原图…' : originalStatus === 'local-variant' ? '正在使用本地下载版本。' : '原图加载失败，使用预览图。' }}
        </p>
        <p class="text-[11px] mt-2" style="color: var(--text-muted)">
          <template v-if="fillMode === 'span'">跨屏效果以 Windows 桌面为准。 </template>
          <template v-if="filters.clock || filters.text.trim()">可在预览中拖动调整时钟和文字的位置。</template>
        </p>
      </section>
      <aside class="min-w-0 space-y-3">
        <!-- 来源 -->
        <section class="glass rounded-lg p-3">
          <h3 class="text-[11px] mb-2" style="color: var(--text-muted)">来源收藏夹</h3>
          <select
            data-wallpaper-folder
            aria-label="来源收藏夹"
            class="w-full bg-transparent text-xs px-2 py-1.5 rounded glass outline-none"
            :value="folder"
            @change="onFolderChange(($event.target as HTMLSelectElement).value)"
          >
            <option value="">（未选择）</option>
            <option v-for="f in app.folders" :key="f.name" :value="f.name">
              {{ f.name }} · {{ f.count }}
            </option>
          </select>
          <p v-if="choicesError" class="mt-2 text-xs text-amber-300" role="alert">{{ choicesError }}</p>
          <p v-else-if="skippedVideo" class="mt-2 text-xs">已跳过 {{ skippedVideo }} 个视频条目</p>
          <select v-if="editor === 'single' && images.length" data-wallpaper-image aria-label="选择图片"
            v-model="selectedId" class="mt-2 w-full text-xs px-2 py-1.5 rounded glass">
            <option value="">选择一张图片</option>
            <option v-for="(item, index) in images" :key="item.id" :value="item.id">第 {{ index + 1 }} 张 · {{ item.width || '?' }} × {{ item.height || '?' }}</option>
          </select>
          <div v-if="editor === 'single' && images.length" class="mt-2 grid grid-cols-4 gap-1.5">
            <button v-for="(item, index) in images" :key="item.id" type="button"
              class="rounded overflow-hidden aspect-video" :class="{ 'ring-2 ring-sky-300': selectedId === item.id }"
              :aria-label="`选择第 ${index + 1} 张图片`" :aria-pressed="selectedId === item.id" @click="selectedId = item.id">
              <img :src="item.url" loading="lazy" class="w-full h-full object-cover" alt="" />
            </button>
          </div>
        </section>

        <!-- 节奏 -->
        <section v-if="editor === 'rotation'" class="glass rounded-lg p-3">
          <h3 class="text-[11px] mb-2" style="color: var(--text-muted)">轮播节奏</h3>
          <div class="flex flex-wrap gap-1 mb-2">
            <button
              v-for="p in intervalPresets"
              :key="p.v"
              class="px-2 py-1 text-[11px] rounded t-micro"
              :class="Number(interval) === p.v ? 'bg-white/15' : 'hover:bg-white/5'"
              @click="interval = String(p.v)"
            >
              {{ p.label }}
            </button>
          </div>
          <div class="flex items-center gap-1.5">
            <input
              data-wallpaper-interval
              aria-label="轮播间隔（秒）"
              type="number"
              min="1"
              class="w-16 bg-transparent text-xs px-2 py-1 rounded glass outline-none"
              v-model="interval"
            />
            <span class="text-[11px]" style="color: var(--text-muted)">秒</span>
            <span v-if="intervalError" class="text-[11px]" style="color: #fbbf24">{{ intervalError }}</span>
          </div>
          <div class="flex gap-1 mt-2">
            <button
              v-for="o in orderOptions"
              :key="o.v"
              class="flex-1 px-2 py-1 text-[11px] rounded t-micro"
              :class="order === o.v ? 'bg-white/15' : 'hover:bg-white/5'"
              @click="order = o.v"
            >
              {{ o.label }}
            </button>
          </div>
          <p v-if="images.length === 1" class="mt-1.5 text-[10px]" style="color: var(--text-muted)">
            只有一张可用图片，应用后保持显示。
          </p>
          <div class="mt-3 grid gap-2 border-t border-white/10 pt-3 text-[11px]">
            <label class="flex items-center justify-between gap-2">
              <span>换图转场</span>
              <select v-model="transition.style" data-wallpaper-transition class="glass rounded px-2 py-1">
                <option value="none">直接切换</option>
                <option value="fade">淡入淡出</option>
                <option value="blur">模糊渐清</option>
              </select>
            </label>
            <label v-if="transition.style !== 'none'" class="flex items-center justify-between gap-2">
              <span>转场时长</span>
              <input v-model.number="transition.durationMs" type="range" min="200" max="10000" step="100"
                data-wallpaper-transition-duration class="min-w-0 flex-1" />
              <span class="tabular-nums">{{ (transition.durationMs / 1000).toFixed(1) }} 秒</span>
            </label>
            <p v-if="transitionMessage" role="status" class="opacity-70">{{ transitionMessage }}</p>
          </div>
        </section>

        <!-- 填充 -->
        <section class="glass rounded-lg p-3">
          <h3 class="text-[11px] mb-2" style="color: var(--text-muted)">填充方式</h3>
          <div class="grid grid-cols-3 gap-1">
            <button
              v-for="m in fillModes"
              :key="m.v"
              :data-wallpaper-fill="m.v"
              :aria-pressed="fillMode === m.v"
              class="px-1 py-1 text-[11px] rounded t-micro"
              :class="fillMode === m.v ? 'bg-white/15' : 'hover:bg-white/5'"
              @click="fillMode = m.v"
            >
              {{ m.label }}
            </button>
          </div>
        </section>

      </aside>
      <section class="glass rounded-lg p-3 [grid-column:1/-1]">
        <div class="flex items-center gap-2 mb-2">
          <h3 class="text-[11px]" style="color: var(--text-muted)">图像滤镜</h3>
          <!-- 预设：比逐个拖 8 个滑块快得多 -->
          <div class="flex gap-1">
            <button
              v-for="p in presets"
              :key="p.k"
              :data-wallpaper-preset="p.k"
              class="px-1.5 py-0.5 text-[10px] rounded t-micro"
              :class="activePreset === p.k ? 'bg-white/15' : 'hover:bg-white/5'"
              @click="applyPreset(p)"
            >{{ p.label }}</button>
          </div>
          <button
            v-if="!isDefault"
            data-wallpaper-action="reset-filters"
            class="ml-auto text-[10px] px-1.5 py-0.5 rounded hover:bg-white/10 t-micro"
            @click="resetFilters"
          >重置滤镜</button>
        </div>
        <div class="grid gap-x-4 gap-y-1.5 [grid-template-columns:repeat(auto-fit,minmax(10rem,1fr))]">
          <label v-for="s in sliders" :key="s.k" class="flex items-center gap-1.5">
            <span class="text-[10px] w-8 shrink-0" style="color: var(--text-muted)">{{ s.short }}</span>
            <input
              :data-wallpaper-slider="s.k"
              :aria-label="s.short"
              type="range"
              :min="s.min"
              :max="s.max"
              :value="filters[s.k]"
              class="min-w-0 flex-1 accent-white"
              style="height: 14px"
              @input="onSlider(s.k, ($event.target as HTMLInputElement).value)"
            />
            <span class="text-[10px] w-7 text-right tabular-nums" style="color: var(--text-muted)">
              {{ filters[s.k] }}
            </span>
          </label>
        </div>
        <div class="flex items-center gap-3 mt-2">
          <label class="flex items-center gap-1.5 text-[11px] cursor-pointer">
            <input
              data-wallpaper-overlay="clock"
              type="checkbox"
              :checked="filters.clock"
              class="accent-white"
              @change="onClock(($event.target as HTMLInputElement).checked)"
            />
            时钟
          </label>
          <input
            data-wallpaper-overlay="text"
            type="text"
            placeholder="叠加文字（留空不显示）"
            class="min-w-0 flex-1 bg-transparent text-[11px] px-2 py-1 rounded glass outline-none"
            :value="filters.text"
            @input="onText(($event.target as HTMLInputElement).value)"
          />
        </div>
      </section>

        <button data-wallpaper-action="reset-all" class="justify-self-start glass px-3 py-1.5 rounded text-xs" @click="resetAll">
          恢复编辑默认值
        </button>
      </fieldset>
    </template>
    <DisclosureRow v-if="state && !editor" v-model:open="sections.cache" label="缓存" button-mark="data-cache-section">
      <section class="glass rounded-lg p-3 shrink-0 flex flex-col">
        <h3 class="text-[11px] mb-1.5" style="color: var(--text-muted)">本地缓存</h3>
        <p class="text-[11px] tabular-nums">
          {{ state?.cache.count ?? 0 }} 张 · {{ cacheSize }}
        </p>
        <p class="text-[10px] mt-0.5 truncate" :title="state?.cache.dir" style="color: var(--text-muted)">
          {{ state?.cache.dir }}
        </p>
        <div class="flex gap-1 mt-2">
          <button
            data-wallpaper-action="open-cache"
            class="flex-1 px-1 py-1 text-[10px] rounded hover:bg-white/10 t-micro"
            @click="openCacheDir"
          >打开目录</button>
          <button
            data-wallpaper-action="clear-cache"
            class="flex-1 px-1 py-1 text-[10px] rounded hover:bg-white/10 t-micro"
            @click="clearCache"
          >清空</button>
        </div>
        <p class="text-[10px] mt-1.5" style="color: var(--text-muted)">
          上限 {{ state?.cacheMaxMB ?? 500 }} MB / 保留 {{ state?.cacheMaxAgeDays ?? 7 }} 天
        </p>
      </section>
    </DisclosureRow>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch, watchEffect } from 'vue'
import { DEFAULT_FILTERS, paintWallpaper, paintWallpaperWithBlurredSides, previewImageRect } from '@/lib/wallpaper-render'
import { useAppStore } from '@/stores/app'
import WallpaperRecordImage from '@/components/WallpaperRecordImage.vue'
import DisclosureRow from '@/components/DisclosureRow.vue'
import WallpaperSpectrumEditor from '@/components/WallpaperSpectrum.vue'
import { spectrumDraft as copySpectrumDraft } from '@/lib/spectrum/preferences'
import { api } from '@/lib/ipc'
import type { WallpaperFilters, WallpaperFillMode, WallpaperImage, WallpaperMode, WallpaperSpectrum, WallpaperState, WallpaperTransition } from '@/lib/ipc'

const app = useAppStore()
const state = ref<WallpaperState | null>(null)
const editor = ref<WallpaperMode | null>(null)
const sections = reactive({ wallpaper: true, spectrum: false, cache: false })
const spectrumDraft = ref<WallpaperSpectrum>()
const spectrumDrafts = reactive<Partial<Record<WallpaperSpectrum['shape'], WallpaperSpectrum>>>({})
const folder = ref('')
const images = ref<WallpaperImage[]>([])
const randomFirst = ref<WallpaperImage | null>(null)
const selectedId = ref('')
const skippedVideo = ref(0)
const loadingChoices = ref(false)
const choicesError = ref('')
const loadError = ref('')
const busy = ref<'' | 'apply' | 'navigate'>('')
const feedback = ref('')
const filters = reactive<WallpaperFilters>({ ...DEFAULT_FILTERS })
const interval = ref('300')
const order = ref<'sequential' | 'random'>('sequential')
const fillMode = ref<WallpaperFillMode>('fill')
const wallpaperPage = ref<HTMLElement | null>(null)
const previewRef = ref<HTMLElement | null>(null)
const previewCanvas = ref<HTMLCanvasElement | null>(null)
const transitionCanvas = ref<HTMLCanvasElement | null>(null)
const transition = reactive<WallpaperTransition>({ style: 'none', durationMs: 2000 })
const previewPlaying = ref(false)
const transitionMessage = ref('')
const loadedImage = shallowRef<HTMLImageElement | null>(null)
const previewStatus = ref<'idle' | 'loading' | 'error' | 'ready'>('idle')
const originalStatus = ref<'idle' | 'loading' | 'ready' | 'fallback' | 'local-variant'>('idle')
const cacheRevision = ref(0)
const previewWidth = ref(0)
const clockTick = ref(0)
const dragging = ref(false)
const activePreset = ref<string | null>(null)
const editorDrafts = new Map<WallpaperMode, {
  filters: WallpaperFilters; folder: string; imageId: string; fillMode: WallpaperFillMode
  interval: string; order: 'sequential' | 'random'; transition: WallpaperTransition
}>()
let navigationPending = 0
let settingEditor = false

const intervalPresets = [
  { v: 30, label: '30 秒' },
  { v: 300, label: '5 分钟' },
  { v: 1800, label: '30 分钟' },
  { v: 3600, label: '1 小时' },
  { v: 21600, label: '6 小时' }
]
const orderOptions = [
  { v: 'sequential' as const, label: '顺序' },
  { v: 'random' as const, label: '随机' }
]
const fillModes: Array<{ v: WallpaperFillMode; label: string }> = [
  { v: 'fill', label: '填充' },
  { v: 'fit', label: '适应' },
  { v: 'stretch', label: '拉伸' },
  { v: 'tile', label: '平铺' },
  { v: 'center', label: '居中' },
  { v: 'span', label: '跨屏' },
  { v: 'blurred-sides', label: '模糊补边' }
]
const sliders: Array<{
  k: Exclude<keyof WallpaperFilters, 'clock' | 'text' | 'overlayX' | 'overlayY'>
  short: string
  min: number
  max: number
}> = [
  { k: 'brightness', short: '亮度', min: -100, max: 100 },
  { k: 'contrast', short: '对比', min: -100, max: 100 },
  { k: 'saturation', short: '饱和', min: -100, max: 100 },
  { k: 'temperature', short: '色温', min: -100, max: 100 },
  { k: 'blur', short: '模糊', min: 0, max: 20 },
  { k: 'grayscale', short: '灰度', min: 0, max: 100 },
  { k: 'vignette', short: '暗角', min: 0, max: 100 },
  { k: 'noise', short: '噪点', min: 0, max: 100 }
]

/** 内置预设：只改图像参数，绝不碰时钟/文字 */
const presets: Array<{ k: string; label: string; f: Partial<WallpaperFilters> }> = [
  { k: 'cool', label: '冷色调', f: { temperature: -35, saturation: 6, contrast: 8, brightness: -3 } },
  { k: 'warm', label: '暖阳', f: { temperature: 40, saturation: 12, brightness: 5, vignette: 10 } },
  {
    k: 'retro',
    label: '复古',
    f: { saturation: -30, contrast: -12, temperature: 18, grayscale: 15, vignette: 25, noise: 12 }
  },
  { k: 'punch', label: '高对比', f: { contrast: 35, saturation: 18, brightness: -5, vignette: 15 } },
  { k: 'clean', label: '清透', f: { brightness: 8, contrast: 6, saturation: 4 } }
]

const intervalError = computed(() => {
  if (editor.value !== 'rotation') return ''
  const seconds = Number(interval.value)
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 2147483 ? '' : '请输入有效的整数秒数'
})
const controlsRotation = computed(() => editor.value === 'rotation' &&
  state.value?.mode === 'rotation' && state.value.rotation?.folder === folder.value)
const currentRotation = computed(() => controlsRotation.value && !!target.value &&
  target.value.id === state.value?.displayed?.id)
const target = computed(() => {
  if (editor.value === 'single') return images.value.find((item) => item.id === selectedId.value)
  if (editor.value !== 'rotation' || !images.value.length) return
  const playing = state.value?.displayed
  if (controlsRotation.value && images.value.some((item) => item.id === playing?.id)) return playing
  const next = state.value?.nextImage
  if (state.value?.rotation?.folder === folder.value && state.value.rotation.order === order.value &&
      images.value.some((item) => item.id === next?.id)) return next
  return order.value === 'random' ? randomFirst.value : images.value[0]
})
const previewAspect = computed(() => {
  const screen = state.value?.screen
  return screen?.width && screen.height ? screen.width / screen.height : 16 / 9
})
const previewMessage = computed(() => {
  if (loadingChoices.value || previewStatus.value === 'loading') return '正在加载预览…'
  if (previewStatus.value === 'error') return '预览加载失败'
  if (!folder.value) return '先选一个收藏夹'
  if (!images.value.length) return '这个收藏夹没有可用的静态图片'
  return '请选择一张图片'
})
const cacheSize = computed(() => {
  const bytes = state.value?.cache.bytes ?? 0
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`
})
const isDefault = computed(() => sliders.every(({ k }) => filters[k] === DEFAULT_FILTERS[k]))
function openEditor(mode: WallpaperMode) {
  const record = state.value?.[mode]
  const draft = editorDrafts.get(mode)
  Object.assign(filters, DEFAULT_FILTERS, draft?.filters ?? record?.filters)
  activePreset.value = null
  fillMode.value = draft?.fillMode ?? record?.fillMode ?? 'fill'
  interval.value = draft?.interval ?? String(mode === 'rotation' ? state.value?.rotation?.intervalSec ?? 300 : 300)
  order.value = draft?.order ?? (mode === 'rotation' ? state.value?.rotation?.order ?? 'sequential' : 'sequential')
  settingEditor = true
  Object.assign(transition, { style: 'none', durationMs: 2000 }, draft?.transition ??
    (mode === 'rotation' ? state.value?.rotation?.transition : undefined))
  settingEditor = false
  feedback.value = ''
  editor.value = mode
  void onFolderChange(draft?.folder ?? record?.folder ?? '',
    draft?.imageId ?? (mode === 'single' ? state.value?.single?.image.id : undefined))
}

function closeEditor() {
  if (!editor.value) return
  editorDrafts.set(editor.value, {
    filters: { ...filters }, fillMode: fillMode.value, folder: folder.value, imageId: selectedId.value,
    interval: interval.value, order: order.value, transition: { ...transition }
  })
  editor.value = null
}

let choicesRequest = 0
async function onFolderChange(name: string, wantedId = '') {
  const request = ++choicesRequest
  folder.value = name
  selectedId.value = wantedId
  images.value = []
  randomFirst.value = null
  choicesError.value = ''
  feedback.value = ''
  skippedVideo.value = 0
  loadingChoices.value = !!name
  if (!name) return
  try {
    const choices = await api().wallpaperChoices(name)
    if (request !== choicesRequest) return
    images.value = choices.images
    skippedVideo.value = choices.skippedVideo
    randomFirst.value = choices.randomFirst
    if (wantedId && !images.value.some(({ id }) => id === wantedId)) {
      selectedId.value = ''
      feedback.value = '上次选中的图片已不可用，请重新选择'
    }
  } catch (error) {
    if (request === choicesRequest) choicesError.value = String((error as Error).message || error)
  } finally {
    if (request === choicesRequest) loadingChoices.value = false
  }
}

async function applyNow() {
  const mode = editor.value
  const picture = target.value
  if (!mode || !picture || busy.value || intervalError.value) return
  stopRehearsal()
  const draft = {
    mode, folder: folder.value, imageId: picture.id, fillMode: fillMode.value,
    order: order.value, intervalSec: Number(interval.value), filters: { ...filters }, transition: { ...transition }
  }
  const result = await runAction('apply', () => api().wallpaperApplyNow(draft))
  if (result) feedback.value = '已应用到桌面'
}

async function navigate(direction: 'previous' | 'next') {
  if (!controlsRotation.value || busy.value === 'apply' || (direction === 'previous' && navigationPending)) return
  navigationPending++
  busy.value = 'navigate'
  feedback.value = ''
  try {
    const result = await (direction === 'next' ? api().wallpaperNext() : api().wallpaperPrevious())
    state.value = result.state
    if (!result.ok) feedback.value = result.error || '切换壁纸失败'
  } catch (error) {
    feedback.value = (error as Error).message
  } finally {
    if (--navigationPending === 0) busy.value = ''
  }
}

async function runAction(
  action: 'apply' | 'navigate',
  run: () => Promise<{ ok: boolean; error?: string; state: WallpaperState }>
) {
  if (busy.value) return false
  busy.value = action
  feedback.value = ''
  try {
    const result = await run()
    state.value = result.state
    if (!result.ok) feedback.value = result.error || '壁纸操作失败，请重试'
    return result.ok
  } catch (error) {
    feedback.value = String((error as Error).message || error)
    return false
  } finally {
    busy.value = ''
  }
}

async function togglePause() {
  try {
    state.value = await (state.value?.paused ? api().wallpaperResume() : api().wallpaperPause())
  } catch (error) {
    feedback.value = String((error as Error).message || error)
  }
}

function onSlider(key: (typeof sliders)[number]['k'], raw: string) {
  filters[key] = Number(raw)
  activePreset.value = null
}
function onClock(value: boolean) { filters.clock = value }
function onText(value: string) { filters.text = value }

function applyPreset(preset: { k: string; f: Partial<WallpaperFilters> }) {
  resetFilters()
  Object.assign(filters, preset.f)
  activePreset.value = preset.k
}
function resetFilters() {
  for (const { k } of sliders) filters[k] = DEFAULT_FILTERS[k]
  activePreset.value = null
}
function resetAll() {
  Object.assign(filters, DEFAULT_FILTERS)
  activePreset.value = null
  fillMode.value = 'fill'
  interval.value = '300'
  order.value = 'sequential'
  Object.assign(transition, { style: 'none', durationMs: 2000 })
  feedback.value = '已恢复编辑默认值'
}

watch([() => target.value?.id, () => target.value?.url, folder], ([imageId, url, sourceFolder], _old, cleanup) => {
  loadedImage.value = null
  previewStatus.value = imageId ? 'loading' : 'idle'
  originalStatus.value = imageId ? 'loading' : 'idle'
  if (!imageId || !sourceFolder) return

  let disposed = false
  let blobUrl: string | undefined
  const placeholder = new Image()
  cleanup(() => {
    disposed = true
    placeholder.onload = placeholder.onerror = null
    if (blobUrl) URL.revokeObjectURL(blobUrl)
  })
  const showImage = (image: HTMLImageElement) => {
    loadedImage.value = image
    previewStatus.value = 'ready'
  }
  function loadPlaceholder() {
    if (!url) return
    placeholder.onload = () => {
      if (originalStatus.value !== 'ready' && originalStatus.value !== 'local-variant') showImage(placeholder)
    }
    placeholder.onerror = () => { if (!loadedImage.value) previewStatus.value = 'error' }
    placeholder.src = url
  }

  void (async () => {
    try {
      const selection = { folder: sourceFolder, imageId }
      let result = await api().wallpaperOriginalPreview({ ...selection, localOnly: true })
      if (disposed) return
      if (!result.ok) {
        loadPlaceholder()
        result = await api().wallpaperOriginalPreview(selection)
      }
      if (disposed) return
      if (!result.ok) throw new Error(result.error)
      const original = new Image()
      blobUrl = URL.createObjectURL(new Blob([result.bytes]))
      original.src = blobUrl
      await original.decode()
      if (disposed) return
      originalStatus.value = result.localVariant ? 'local-variant' : 'ready'
      showImage(original)
    } catch {
      if (disposed) return
      originalStatus.value = 'fallback'
      if (!url) previewStatus.value = 'error'
      else if (!placeholder.src) loadPlaceholder()
    } finally {
      if (blobUrl) URL.revokeObjectURL(blobUrl)
      blobUrl = undefined
    }
  })()
}, { immediate: true })

watch(previewRef, (element, _old, cleanup) => {
  if (!element) return
  const resize = new ResizeObserver(() => {
    previewWidth.value = Math.round(element.clientWidth * Math.min(window.devicePixelRatio || 1, 2))
  })
  resize.observe(element)
  cleanup(() => resize.disconnect())
})

watch(editor, () => { wallpaperPage.value?.scrollIntoView({ block: 'start' }) }, { flush: 'post' })

const geometry = computed(() => {
  const img = loadedImage.value
  const width = previewWidth.value
  if (!img || !width) return
  const useActualSize = originalStatus.value === 'ready' || originalStatus.value === 'local-variant'
  const w = (useActualSize ? img.naturalWidth : target.value?.width) || img.naturalWidth
  const h = (useActualSize ? img.naturalHeight : target.value?.height) || img.naturalHeight
  return frameGeometry(width, w, h)
})

function frameGeometry(width: number, w: number, h: number) {
  const height = Math.max(1, Math.round(width / previewAspect.value))
  const screen = state.value?.screen
  const normalize = Math.min(1, 5120 / Math.max(w, h))
  const scale = screen?.width ? width / (screen.width * screen.scaleFactor) : width / 1920
  return { width, height, ...previewImageRect(width, height, w * normalize, h * normalize, fillMode.value, scale),
    sourceWidth: w * normalize }
}

watchEffect(() => {
  const rect = geometry.value
  const canvas = previewCanvas.value
  const img = loadedImage.value
  if (!rect || !canvas || !img) return
  if (filters.clock) void clockTick.value
  paintPreviewFrame(canvas, img, rect)
}, { flush: 'post' })

function paintPreviewFrame(canvas: HTMLCanvasElement, img: HTMLImageElement, rect: ReturnType<typeof frameGeometry>, opaque = false) {
  canvas.width = rect.width
  canvas.height = rect.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  if (opaque) {
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  const look = { ...filters }
  if (fillMode.value === 'tile') {
    const tile = document.createElement('canvas')
    tile.width = Math.max(1, Math.round(rect.w))
    tile.height = Math.max(1, Math.round(rect.h))
    const tileCtx = tile.getContext('2d')
    if (!tileCtx) return
    paintWallpaper(tileCtx, img, tile.width, tile.height, look, rect.w / rect.sourceWidth)
    const pattern = ctx.createPattern(tile, 'repeat')
    if (pattern) {
      ctx.fillStyle = pattern
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    }
  } else if (fillMode.value === 'blurred-sides') {
    paintWallpaperWithBlurredSides(ctx, img, rect, look, rect.w / rect.sourceWidth)
  } else {
    ctx.translate(rect.x, rect.y)
    paintWallpaper(ctx, img, rect.w, rect.h, look, rect.w / rect.sourceWidth)
  }
}

let rehearsal = 0
let rehearsalTimer: ReturnType<typeof setTimeout> | undefined
let runningRehearsal: Animation | undefined

function stopRehearsal() {
  rehearsal++
  clearTimeout(rehearsalTimer)
  runningRehearsal?.cancel()
  runningRehearsal = undefined
  previewPlaying.value = false
  transitionMessage.value = ''
}

watch([() => target.value?.id, editor, folder], stopRehearsal)
watch([() => transition.style, () => transition.durationMs], () => {
  if (settingEditor || editor.value !== 'rotation') return
  stopRehearsal()
  if (transition.style === 'none') return
  const sequence = rehearsal
  rehearsalTimer = setTimeout(() => { void playRehearsal(sequence) }, 180)
}, { flush: 'sync' })

async function playRehearsal(sequence: number) {
  const previousId = target.value?.id
  const indexed = images.value.findIndex(image => image.id === previousId)
  const upcoming = state.value?.nextImage
  const next = controlsRotation.value && upcoming?.id !== previousId && images.value.some(item => item.id === upcoming?.id)
    ? upcoming : images.value[(indexed + 1) % images.value.length]
  if (!next || next.id === previousId || !previousId) {
    transitionMessage.value = '至少需要两张可用图片才能试播转场'
    return
  }
  let blob: string | undefined
  try {
    const bytes = await api().wallpaperOriginalPreview({ folder: folder.value, imageId: next.id })
    if (sequence !== rehearsal) return
    if (!bytes.ok) throw new Error(bytes.error)
    const image = new Image()
    blob = URL.createObjectURL(new Blob([bytes.bytes]))
    image.src = blob
    await image.decode()
    const canvas = transitionCanvas.value
    if (sequence !== rehearsal || !canvas || !previewWidth.value || !loadedImage.value) return
    paintPreviewFrame(canvas, image, frameGeometry(previewWidth.value, image.naturalWidth, image.naturalHeight), true)
    previewPlaying.value = true
    const blur = transition.style === 'blur' ? 'blur(22px)' : 'blur(0px)'
    runningRehearsal = canvas.animate([
      { opacity: 0, filter: blur, offset: 0 },
      { opacity: 1, filter: 'blur(0px)', offset: 0.86 },
      { opacity: 1, filter: 'blur(0px)', offset: 1 }
    ], { duration: transition.durationMs, easing: 'ease-in-out' })
    await runningRehearsal.finished
  } catch (error) {
    if (sequence === rehearsal) transitionMessage.value = '转场预览未能加载下一张图片'
  } finally {
    if (blob) URL.revokeObjectURL(blob)
    if (sequence === rehearsal) previewPlaying.value = false
  }
}

function onAnchorDown(event: PointerEvent) {
  if (busy.value || (!filters.clock && !filters.text.trim())) return
  dragging.value = true
  ;(event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId)
  onAnchorMove(event)
}
function onAnchorMove(event: PointerEvent) {
  const rect = geometry.value
  const bounds = previewCanvas.value?.getBoundingClientRect()
  if (!dragging.value || !rect || !bounds) return
  const x = (event.clientX - bounds.left) * (rect.width / bounds.width) - rect.x
  const y = (event.clientY - bounds.top) * (rect.height / bounds.height) - rect.y
  filters.overlayX = Math.max(0, Math.min(1, (fillMode.value === 'tile' ? x % rect.w : x) / rect.w))
  filters.overlayY = Math.max(0, Math.min(1, (fillMode.value === 'tile' ? y % rect.h : y) / rect.h))
}

async function openCacheDir() {
  const result = await api().wallpaperOpenFolder()
  if (!result.ok) loadError.value = result.error || '打开目录失败'
}
async function clearCache() {
  state.value = (await api().wallpaperCacheClear()).state
  cacheRevision.value++
}

let offState: (() => void) | undefined
let clockTimer: ReturnType<typeof setInterval> | undefined

onMounted(async () => {
  offState = api().onWallpaperState((snapshot) => { state.value = snapshot })
  clockTimer = setInterval(() => { clockTick.value++ }, 15000)
  try {
    const [snapshot] = await Promise.all([api().wallpaperState(), app.refreshFolders()])
    state.value ??= snapshot
  } catch (error) {
    loadError.value = String((error as Error).message || error)
  }
})

watch(() => state.value?.spectrum, (applied) => {
  if (applied && !spectrumDraft.value) spectrumDraft.value = copySpectrumDraft(applied)
}, { immediate: true })

onUnmounted(() => {
  offState?.()
  clearInterval(clockTimer)
  stopRehearsal()
})
</script>

<style scoped>
.wallpaper-editor-layout {
  grid-template-columns: minmax(0, 1fr) clamp(19rem, 32%, 28rem);
}
@media (max-width: 900px) {
  .wallpaper-editor-layout { grid-template-columns: minmax(0, 1fr); }
}
</style>
