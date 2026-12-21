<template>
  <div class="spectrum-editor grid gap-4 px-2 py-2">
    <fieldset :disabled="busy" class="min-w-0 glass rounded-lg p-3 space-y-3 text-xs">
      <div class="flex items-center justify-between gap-2">
        <label class="flex items-center gap-2"><input v-model="draft.enabled" type="checkbox" />显示桌面频谱</label>
        <div class="flex gap-2">
          <button v-if="isDirty" type="button" class="rounded px-2 py-1.5 hover:bg-white/10"
            :disabled="busy" @click="discard">还原</button>
          <button type="button" data-spectrum-apply class="glass rounded px-3 py-1.5 disabled:opacity-40" :disabled="busy" @click="apply">
            {{ busy ? '正在应用…' : '应用' }}
          </button>
        </div>
      </div>
      <div class="preset-grid" role="group" aria-label="声音效果">
        <button v-for="preset in presets" :key="preset.id" type="button" :data-spectrum-shape="preset.id"
          :aria-pressed="draft.shape === preset.id" class="preset-card" @click="selectPreset(preset.id)">
          <img v-if="thumbnails[preset.id]" :src="thumbnails[preset.id]" alt="" />
          <span>{{ preset.label }}</span>
          <span v-if="state.spectrum.enabled && state.spectrum.shape === preset.id" class="preset-live">使用中</span>
        </button>
      </div>
      <label class="flex items-center justify-between gap-3">
        <span>声音预览</span>
        <select v-model="previewMode" class="glass rounded px-2 py-1">
          <option value="sample">示例频谱</option>
          <option value="system">实时系统声音</option>
        </select>
      </label>
      <label v-if="!fullScene" class="flex items-center justify-between gap-3">
        <span>配色</span>
        <span class="flex items-center gap-2">
          <input v-if="draft.colorMode === 'fixed'" v-model="draft.color" aria-label="频谱颜色" type="color" />
          <select v-model="draft.colorMode" class="glass rounded px-2 py-1">
            <option value="fixed">固定颜色</option>
            <option value="wallpaper">随壁纸取色</option>
            <option value="gradient">渐变</option>
          </select>
        </span>
      </label>
      <div v-if="!fullScene && draft.colorMode === 'gradient'" class="space-y-2">
        <div class="flex flex-wrap gap-2" role="group" aria-label="内置渐变">
          <button v-for="palette in palettes" :key="palette.label" type="button" class="glass rounded px-2 py-1"
            @click="draft.gradient = { ...makeGradient(palette.colors), direction: draft.gradient.direction, angle: draft.gradient.angle }">
            <span class="inline-block h-2 w-5 rounded-full" :style="{ background: 'linear-gradient(90deg,' + palette.colors.join(',') + ')' }" />
            {{ palette.label }}
          </button>
        </div>
        <div class="h-2 rounded-full" :style="{ background: gradientSwatch }" />
        <div v-for="(stop, index) in draft.gradient.stops" :key="index" class="grid grid-cols-[2rem_minmax(0,1fr)_2.5rem_2rem] items-center gap-2">
          <input v-model="stop.color" type="color" class="w-full" :aria-label="'色标 ' + (index + 1) + ' 颜色'" />
          <input type="range" min="0" max="100" :value="Math.round(stop.offset * 100)"
            :aria-label="'色标 ' + (index + 1) + ' 位置'" @input="moveStop(index, $event)" />
          <span class="text-right tabular-nums">{{ Math.round(stop.offset * 100) }}%</span>
          <button type="button" :disabled="draft.gradient.stops.length <= 2" class="rounded px-1 py-1 disabled:opacity-30"
            :aria-label="'删除色标 ' + (index + 1)" @click="draft.gradient.stops.splice(index, 1)">×</button>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <button type="button" :disabled="draft.gradient.stops.length >= 5" class="glass rounded px-2 py-1 disabled:opacity-30"
            @click="addStop">添加色标</button>
          <label v-if="radial" class="flex items-center gap-2">
            渐变起点 <input v-model.number="draft.gradient.angle" type="range" min="0" max="360" />
            <span class="w-9 tabular-nums">{{ draft.gradient.angle }}°</span>
          </label>
          <label v-else class="flex items-center gap-2">
            渐变方向
            <select v-model="draft.gradient.direction" class="glass rounded px-2 py-1">
              <option value="horizontal">横向</option>
              <option value="vertical">纵向</option>
            </select>
          </label>
        </div>
      </div>
      <div v-if="sceneSelected" class="space-y-2">
        <label class="flex items-center gap-2"><input v-model="draft.auxiliaryEnabled" type="checkbox" />{{ auxiliaryLabel }}</label>
        <label v-if="draft.auxiliaryEnabled" class="grid grid-cols-[4rem_1fr_3rem] items-center gap-2">
          <span>动效强度</span><input v-model.number="draft.auxiliaryStrength" type="range" min="0" max="1" step="0.05" />
          <span class="text-right tabular-nums">{{ Math.round(draft.auxiliaryStrength * 100) }}%</span>
        </label>
        <div class="grid grid-cols-2 gap-2">
          <input v-model.trim="draft.title" aria-label="标题" placeholder="标题（选填）" maxlength="48" class="min-w-0 glass rounded px-2 py-1.5" />
          <input v-model.trim="draft.subtitle" aria-label="副标题" placeholder="副标题（选填）" maxlength="64" class="min-w-0 glass rounded px-2 py-1.5" />
        </div>
      </div>
      <label v-if="!fullScene" class="grid grid-cols-[4rem_1fr_3rem] items-center gap-2">
        <span>大小</span><input v-model.number="draft.size" type="range" min="0.1" max="0.8" step="0.01" />
        <span class="text-right tabular-nums">{{ Math.round(draft.size * 100) }}%</span>
      </label>
      <label class="grid grid-cols-[4rem_1fr_3rem] items-center gap-2">
        <span>灵敏度</span><input v-model.number="draft.sensitivity" type="range" min="0.25" :max="maxSensitivity" step="0.05" />
        <span class="text-right tabular-nums">{{ draft.sensitivity.toFixed(2) }}</span>
      </label>
      <p v-if="feedback || renderError || (previewMode === 'system' && (state.audioError || !audible))" role="status">
        {{ feedback || renderError || state.audioError || '等待系统声音' }}
      </p>
    </fieldset>
    <div class="spectrum-preview relative self-start overflow-hidden rounded-lg glass bg-black" :style="{ aspectRatio }">
      <div v-if="background && fill === 'tile'" class="absolute inset-0" :style="{ backgroundImage: `url(${background})` }" />
      <img v-else-if="background" :src="background" alt="" class="absolute h-full w-full" :style="{ objectFit }" />
      <div v-if="recordSelected && background" ref="recordBlur" class="absolute inset-0 pointer-events-none"
        style="opacity: 0" aria-hidden="true" />
      <canvas ref="canvas" data-spectrum-preview class="absolute inset-0 h-full w-full touch-none" :tabindex="fullScene ? undefined : 0"
        :class="{ 'cursor-move': !fullScene }" :aria-label="fullScene ? '频谱预览' : '频谱预览，可拖动调整位置'"
        @keydown="moveWithKeys" @pointerdown="startDrag" @pointermove="drag" @pointerup="dragging = false" @pointercancel="dragging = false" />
      <span class="absolute left-2 top-2 pointer-events-none rounded bg-black/60 px-2 py-1 text-[11px]"
        data-spectrum-preview-source>{{ previewMode === 'system' ? '实时系统声音' : '示例频谱' }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type PropType } from 'vue'
import { api, type WallpaperSpectrum, type WallpaperState } from '@/lib/ipc'
import { createLiveSpectrumInput, needsWaveform, sampleAudio, spectrumFrameInterval, type SpectrumShape } from '@/lib/spectrum/audio'
import { createSpectrumBackground } from '@/lib/spectrum/background'
import { isRadial, makeGradient, paletteSampler } from '@/lib/spectrum/palette'
import { rgb } from '@/lib/spectrum/gl'
import { maxSensitivity, palettes, spectrumDefaults, spectrumDraft } from '@/lib/spectrum/preferences'
import { isScene } from '@/lib/spectrum/scenes'
import { createSpectrumStage, presets } from '@/lib/spectrum/stage'

const props = defineProps({
  state: { type: Object as PropType<WallpaperState>, required: true },
  draft: { type: Object as PropType<WallpaperSpectrum>, required: true },
  drafts: { type: Object as PropType<Partial<Record<SpectrumShape, WallpaperSpectrum>>>, required: true }
})
const emit = defineEmits<{ applied: [state: WallpaperState] }>()
const canvas = ref<HTMLCanvasElement>()
const recordBlur = ref<HTMLDivElement>()
const background = ref('')
const previewMode = ref<'sample' | 'system'>('system')
const busy = ref(false)
const feedback = ref('')
const renderError = ref('')
const audible = ref(false)
const pageVisible = ref(!document.hidden)
const dragging = ref(false)
const fullScene = computed(() => props.draft.shape === 'kaleidoscope')
const sceneSelected = computed(() => isScene(props.draft.shape))
const fullWave = computed(() => needsWaveform(props.draft.shape))
const recordSelected = computed(() => props.draft.shape === 'record-ring')
const usesCover = computed(() => props.draft.shape === 'cover-wave' || props.draft.shape === 'record-ring')
const radial = computed(() => isRadial(props.draft.shape))
const auxLabels: Partial<Record<SpectrumShape, string>> = {
  'cover-wave': '封面柔光', 'neon-ring': '三角碎片与辉光', 'point-halo': '光粒子与辉光',
  'edge-spectrum': '边缘光线与光点', 'record-ring': '唱片光粒子与辉光'
}
const auxiliaryLabel = computed(() => auxLabels[props.draft.shape] || '辅助动效')
const gradientSwatch = computed(() => 'linear-gradient(90deg,' + props.draft.gradient.stops.map(stop =>
  `${stop.color} ${stop.offset * 100}%`).join(',') + ')')
const fill = ref('fill')
const objectFit = computed(() => fill.value === 'stretch' ? 'fill' : fill.value === 'fit' ? 'contain' :
  fill.value === 'center' ? 'none' : 'cover')
const isDirty = computed(() => {
  const saved = spectrumDraft(props.state.spectrum)
  return (Object.keys(saved) as (keyof WallpaperSpectrum)[])
    .some(key => key === 'gradient' ? JSON.stringify(saved.gradient) !== JSON.stringify(props.draft.gradient) :
      props.draft[key] !== saved[key])
})
const thumbnails = Object.fromEntries(Object.entries(import.meta.glob('../assets/spectrum/*.png', {
  eager: true, query: '?url', import: 'default'
})).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -4), url as string]))
const aspectRatio = computed(() => props.state.screen ? props.state.screen.width / props.state.screen.height : 16 / 9)
const liveInput = createLiveSpectrumInput()
let stage: ReturnType<typeof createSpectrumStage> | undefined
let previousRender = 0
let animation = 0
let offBands: (() => void) | undefined
let accent = '#8bd5ff'
let requestedLive = false
let picture: ImageBitmap | undefined
let clearCover: ImageBitmap | undefined
let objectUrl: string | undefined
const wallpaperImage = createSpectrumBackground(image => { picture = image })
const coverImage = createSpectrumBackground(image => { clearCover = image })

watch([() => props.state.spectrumBackgroundRevision, usesCover], async ([_version, use], _before, cleanup) => {
  if (!use) return
  let stale = false
  cleanup(() => { stale = true })
  const result = await api().wallpaperSpectrumBackground(true).catch(() => null)
  if (!stale) await coverImage.update(result?.bytes ?? null, () => !stale)
}, { immediate: true })

watch([() => props.state.spectrumBackgroundRevision, () => props.state.externalWallpaper, recordSelected], async ([_revision, _external, record], _before, cleanup) => {
  let done = false
  cleanup(() => { done = true })
  const image = await api().wallpaperSpectrumBackground(record ? 'record' : undefined).catch(() => null)
  if (done) return
  await wallpaperImage.update(image?.bytes ?? null, () => !done)
  if (done) return
  if (objectUrl) URL.revokeObjectURL(objectUrl)
  objectUrl = image?.bytes ? URL.createObjectURL(new Blob([image.bytes])) : undefined
  fill.value = image?.fill || 'fill'
  background.value = picture && objectUrl || props.state.displayed?.url || ''
  accent = '#8bd5ff'
  if (!picture) return
  const sample = document.createElement('canvas')
  sample.width = sample.height = 8
  const ctx = sample.getContext('2d')
  if (!ctx) return
  ctx.drawImage(picture, 0, 0, 8, 8)
  const pixels = ctx.getImageData(0, 0, 8, 8).data
  let red = 0, green = 0, blue = 0, total = 0
  for (let i = 0; i < pixels.length; i += 4) {
    const weight = 20 + Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) - Math.min(pixels[i], pixels[i + 1], pixels[i + 2])
    red += pixels[i] * weight
    green += pixels[i + 1] * weight
    blue += pixels[i + 2] * weight
    total += weight
  }
  accent = `rgb(${65 + red / total * 0.75}, ${65 + green / total * 0.75}, ${65 + blue / total * 0.75})`
}, { immediate: true })

watch([previewMode, fullWave, pageVisible], async ([mode, full, visible], previous, onCleanup) => {
  const live = mode === 'system' && visible
  if (!live && !requestedLive) return
  let current = true
  onCleanup(() => { current = false })
  requestedLive = live
  feedback.value = ''
  liveInput.reset()
  if (mode !== previous?.[0]) stage?.reset()
  try {
    const result = await api().wallpaperSpectrumPreview(live, full)
    if (current && !result.ok) feedback.value = result.error || '无法预览系统声音'
  } catch (error) {
    if (current) feedback.value = (error as Error).message
  }
}, { immediate: true })

function paint(now: number) {
  animation = requestAnimationFrame(paint)
  const element = canvas.value
  if (!element || !stage || !pageVisible.value || renderError.value || now - previousRender < spectrumFrameInterval) return
  previousRender = now
  const scale = Math.min(devicePixelRatio, 2160 / Math.max(1, element.clientHeight), 3840 / Math.max(1, element.clientWidth))
  const width = Math.max(1, Math.round(element.clientWidth * scale))
  const height = Math.max(1, Math.round(element.clientHeight * scale))
  if (element.width !== width) element.width = width
  if (element.height !== height) element.height = height
  const options = props.draft
  const input = previewMode.value === 'system' ? liveInput.read(now) :
    sampleAudio(now / 1000, fullWave.value)
  const color = options.colorMode === 'wallpaper' ? input.accent || accent : options.color
  try {
    audible.value = stage.paint(now / 1000, input, { ...options, color }, dragging.value, clearCover)
    if (recordBlur.value) {
      recordBlur.value.style.backdropFilter = `blur(${element.clientHeight * 0.025}px)`
      recordBlur.value.style.opacity = String(stage.opacity())
    }
  } catch (error) {
    renderError.value = (error as Error).message
    stage.reset()
  }
}

function selectPreset(shape: SpectrumShape) {
  if (shape === props.draft.shape) return
  props.drafts[props.draft.shape] = spectrumDraft(props.draft)
  const saved = props.drafts[shape] ?? props.state.spectrumPresets?.[shape]
  Object.assign(props.draft, saved ? spectrumDraft(saved, props.draft.enabled) : spectrumDefaults(shape, props.draft.enabled))
  renderError.value = ''
  feedback.value = ''
}

function discard() {
  delete props.drafts[props.draft.shape]
  const applied = props.state.spectrum
  Object.assign(props.draft, spectrumDraft(props.drafts[applied.shape] ?? applied, applied.enabled))
  renderError.value = ''
  feedback.value = ''
}

function visibleChanged() {
  pageVisible.value = !document.hidden
  if (!pageVisible.value) stage?.reset()
}

function startDrag(event: PointerEvent) {
  if (fullScene.value || busy.value) return
  dragging.value = true
  ;(event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId)
  drag(event)
}
function drag(event: PointerEvent) {
  if (!dragging.value || !canvas.value) return
  const bounds = canvas.value.getBoundingClientRect()
  props.draft.x = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width))
  props.draft.y = Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height))
}
function moveWithKeys(event: KeyboardEvent) {
  if (busy.value || fullScene.value) return
  const offsets: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]
  }
  const offset = offsets[event.key]
  if (!offset) return
  event.preventDefault()
  const step = event.shiftKey ? 0.04 : 0.01
  props.draft.x = Math.min(1, Math.max(0, props.draft.x + offset[0] * step))
  props.draft.y = Math.min(1, Math.max(0, props.draft.y + offset[1] * step))
}

function moveStop(index: number, event: Event) {
  const stops = props.draft.gradient.stops
  const offset = Number((event.target as HTMLInputElement).value) / 100
  stops[index].offset = Math.min(stops[index + 1]?.offset ?? 1, Math.max(stops[index - 1]?.offset ?? 0, offset))
}

function addStop() {
  const stops = props.draft.gradient.stops
  let gapIndex = 0
  for (let i = 1; i < stops.length - 1; i++) {
    if (stops[i + 1].offset - stops[i].offset > stops[gapIndex + 1].offset - stops[gapIndex].offset) gapIndex = i
  }
  const offset = (stops[gapIndex].offset + stops[gapIndex + 1].offset) / 2
  const components = rgb(paletteSampler(props.draft.color, props.draft.gradient)(offset))
  const color = '#' + components.map(channel => Math.round(channel * 255).toString(16).padStart(2, '0')).join('')
  stops.splice(gapIndex + 1, 0, { offset, color })
}
async function apply() {
  busy.value = true
  feedback.value = ''
  try {
    const result = await api().wallpaperSpectrumApply(spectrumDraft(props.draft))
    emit('applied', result.state)
    if (result.ok) {
      delete props.drafts[props.draft.shape]
      Object.assign(props.draft, spectrumDraft(result.state.spectrum))
    }
    feedback.value = result.ok ? (result.state.spectrum.enabled ? '桌面频谱已开启，有系统声音时显示' : '桌面频谱已关闭') :
      (result.error || '应用频谱失败')
  } catch (error) {
    feedback.value = (error as Error).message
  } finally { busy.value = false }
}
onMounted(() => {
  document.addEventListener('visibilitychange', visibleChanged)
  if (canvas.value) stage = createSpectrumStage(canvas.value)
  offBands = api().onWallpaperBands(frame => {
    if (requestedLive && Array.isArray(frame?.bands) && frame.bands.length === 32)
      liveInput.push(frame, performance.now())
  })
  animation = requestAnimationFrame(paint)
})
onUnmounted(() => {
  cancelAnimationFrame(animation)
  document.removeEventListener('visibilitychange', visibleChanged)
  stage?.reset()
  wallpaperImage.dispose()
  coverImage.dispose()
  if (objectUrl) URL.revokeObjectURL(objectUrl)
  offBands?.()
  if (requestedLive) void api().wallpaperSpectrumPreview(false).catch(() => {})
})
</script>

<style scoped>
.spectrum-editor { grid-template-columns: minmax(17rem, 0.8fr) minmax(0, 1.2fr); }
.spectrum-preview { position: sticky; top: 0.5rem; }
.preset-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.45rem; }
.preset-card { display: grid; text-align: left; border: 1px solid rgb(255 255 255 / 11%); border-radius: 0.55rem; overflow: hidden; }
.preset-card:hover, .preset-card:focus-visible { background: rgb(255 255 255 / 9%); }
.preset-card[aria-pressed="true"] { border-color: #8bd5ff; }
.preset-card img { width: 100%; aspect-ratio: 2.35; background: radial-gradient(ellipse at 50% 55%, #192d43, #101218); }
.preset-card span { padding: 0.25rem 0.4rem; }
.preset-card .preset-live { padding-top: 0; color: #85d9ba; font-size: 0.65rem; }
@media (max-width: 900px) {
  .spectrum-editor { grid-template-columns: minmax(0, 1fr); }
  .spectrum-preview { position: relative; top: 0; grid-row: 1; }
}
</style>
