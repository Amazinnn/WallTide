<template>
  <div
    data-card
    :data-post-id="idOf(post)"
    class="group relative rounded-lg overflow-hidden t-micro hover:ring-1 hover:ring-white/25 cursor-pointer"
    :class="[{ 'ring-1 ring-white/40': active }]"
    @click.stop="onCardClick"
  >
    <!-- 预览图：严格按原图比例显示；尺寸未知时让图片自然撑开（绝不硬套比例导致拉伸） -->
    <img
      v-if="displayUrl && !imgFailed"
      ref="image"
      :src="displayUrl"
      :loading="staged ? 'eager' : 'lazy'"
      decoding="async"
      referrerpolicy="no-referrer"
      class="w-full block bg-white/5"
      :style="ratioStyle"
      @load="onImgLoad"
      @error="onImgError"
    />
    <!-- 加载失败要可见（ADR-0011）：空白卡片会让人以为应用坏了，也查不出原因 -->
    <div
      v-else
      class="w-full grid place-items-center bg-white/5 text-center px-2"
      :style="ratioStyle"
      :title="imgFailed ? '图片加载失败：' + (address || '无地址') : ''"
    >
      <span v-if="imgFailed" class="text-[10px]" style="color: var(--text-muted)">图加载失败</span>
      <span v-else class="skeleton w-full h-full" />
    </div>

    <!-- 悬停控件：收藏左上 / 下载右上（ADR-0004 / ADR-0007 的定位契约不能动） -->
    <div class="absolute inset-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 t-micro pointer-events-none">
      <button
        data-card-action="fav"
        class="absolute top-2 left-2 w-7 h-7 grid place-items-center rounded-full glass pointer-events-auto tip-host"
        :aria-label="fav ? '编辑收藏夹' : '收藏'"
        aria-haspopup="dialog"
        @click.stop="app.favoriteEditorPost = post"
      >
        <StarIcon class="w-3.5 h-3.5" :fill="fav ? 'currentColor' : 'none'" />
        <span class="tooltip-bubble glass">{{ fav ? '编辑收藏夹' : '收藏' }}</span>
      </button>
      <!-- 勾选态下下载钮无意义，直接隐去（不是 CSS 隐藏，避免与批量动作混淆） -->
      <button
        v-if="!selected"
        data-card-action="dl"
        class="absolute top-2 right-2 w-7 h-7 grid place-items-center rounded-full glass pointer-events-auto tip-host"
        @click.stop="app.download(post)"
      >
        <DownloadIcon class="w-3.5 h-3.5" />
        <span class="tooltip-bubble glass">{{ downloadTip }}</span>
      </button>
    </div>

    <!-- 勾选态：常显，不随悬停消失（ADR-0023） -->
    <template v-if="selected">
      <div data-card-check class="absolute inset-0 rounded-lg ring-1 ring-white/70 pointer-events-none" />
      <div
        data-card-check
        class="absolute top-2 right-2 w-7 h-7 grid place-items-center rounded-full bg-white text-black pointer-events-none"
      >
        <CheckIcon class="w-3.5 h-3.5" />
      </div>
    </template>

    <!-- 底部分辨率渐变行 -->
    <div class="absolute bottom-0 left-0 right-0 px-2 py-1 text-[10px] opacity-0 group-hover:opacity-100 t-micro"
      style="background: linear-gradient(transparent, rgba(0,0,0,.55)); color: #fff">
      {{ dimText }}<span v-if="post.is_video"> · 动态</span>
      <span v-if="showOriginalBadge" class="ml-1 opacity-80">· 原图</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Star as StarIcon, Download as DownloadIcon, Check as CheckIcon } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import { api } from '@/lib/ipc'
import { dimsLabel } from '@/lib/download-plan'
import { idOf } from '@/lib/selection'
import { usePreviewQuality } from '@/lib/preview-quality'
import type { NormalizedPost } from '@/types'

const props = defineProps<{ post: NormalizedPost; index: number; staged?: boolean; savedRatio?: number; failed?: boolean; search?: boolean }>()
const emit = defineEmits<{ aspect: [ratio: number]; settled: [ratio: number, failed: boolean]; previewResult: [failed: boolean] }>()
const app = useAppStore()
const settings = useSettingsStore()
const image = ref<HTMLImageElement | null>(null)
onBeforeUnmount(() => image.value?.removeAttribute('src'))

const active = computed(() => app.selectedId === `${props.post.source}:${props.post.source_id}`)
const fav = computed(() => app.favoriteIds.has(`${props.post.source}:${props.post.source_id}`))
/** 是否被批量勾选（ADR-0023）：与「详情选中」是两回事 */
const selected = computed(() => app.selectedIds.has(idOf(props.post)))

/**
 * 单击手势分流（ADR-0023）：
 *  · Ctrl / Meta → 反选该条，**不动详情面板**；
 *  · Shift       → 从上次单击的锚点到本条做区间选择；
 *  · 普通单击     → 既有行为：开/收/切换详情面板。
 */
function onCardClick(e: MouseEvent) {
  if (e.ctrlKey || e.metaKey) {
    app.toggleSelect(props.post)
    return
  }
  if (e.shiftKey) {
    app.toggleSelect(props.post, { shift: true })
    return
  }
  app.toggleDetail(props.post)
}

/** 悬停气泡：总是显示这张图实际会下到的分辨率（ADR-0022） */
const downloadTip = computed(() => {
  const dims = dimsLabel(app.previewVariantOf(props.post), props.post)
  return dims ? `下载 ${dims}` : '下载'
})

/** 原图体积探测结果：<200KB 时改用原图显示（体积门槛是既有约定，见 ADR-0006） */
const originalBytes = ref<number | null>(null)
const probed = ref(false)
/** 原图地址加载失败过一次就回退预览（避免一个坏地址反复失败） */
const fullFailed = ref(false)
/** 连预览图都加载失败：显示可见占位，别再留一片空白 */
const imgFailed = ref(!!props.failed)

/**
 * 是否可以在网格里直接渲染 full_url（ADR-0009 / ADR-0011 收口）。
 * 三个条件缺一不可：
 *   · 该源确实提供原图（preview_only 的源不算）；
 *   · 原图**能被渲染层直接加载** —— needs_session 的原图要浏览器会话才拿得到，
 *     <img> 取它会 403，而且往往是几十 MB 的巨图，绝不能放进网格；
 *   · 体积探测确认它足够小（<200KB），否则仍用预览图。
 */
const canRenderOriginal = computed(
  () =>
    !props.search && !!props.post.full_url &&
    props.post.asset_kind !== 'preview_only' &&
    !props.post.needs_session &&
    !settings.sourceUsesHostedPreview(props.post.source) &&
    // 视频条目永远不进 `<img>`：动态壁纸的原图是 mp4，塞进网格只会空白，
    // 还会让每张卡片多发一次注定无用的 probeSize（ADR-0021，当前只有 lw4free 命中）
    !props.post.is_video
)
const usingOriginal = computed(
  () =>
    canRenderOriginal.value &&
    !fullFailed.value &&
    originalBytes.value !== null &&
    originalBytes.value > 0 &&
    originalBytes.value < 200 * 1024
)

/**
 * 「原图」标记：表示**网格正在用原图渲染**（不是「下载会得到原图」）。
 * preview_only 或需要会话的源都不标 —— 网格里显示的确实只是预览图。
 */
const baseUrl = computed(() => (
  usingOriginal.value ? props.post.full_url! : props.post.is_video && props.search
    ? props.post.preview_frame || props.post.preview_url : props.post.preview_url
))
const { url: displayUrl, address, fetchFailed, measure, restoreBase } = usePreviewQuality(() => props.post, baseUrl, {
  active: () => !imgFailed.value,
  allowHostedUpgrade: false,
  allowUpgrade: !props.search
})
const showOriginalBadge = computed(() => canRenderOriginal.value && address.value === props.post.full_url)

/**
 * 两套尺寸，职责分开（ADR-0007）：
 *  · dims  —— 壁纸尺寸，来自源站数据，只用于「分辨率标签」；
 *  · aspect —— 显示比例，图片加载后用自然尺寸校正，只用于 aspectRatio。
 * 历史上两者共用一个 ref，导致标签把预览图的像素（如 106×150）当成壁纸分辨率。
 */
const dims = ref<{ w: number; h: number }>({
  w: props.post.width || 0,
  h: props.post.height || 0
})
const ratio = ref(props.savedRatio || (dims.value.w && dims.value.h ? dims.value.h / dims.value.w : 0.625))
const corrected = ref(!!props.savedRatio)
let settled = false
let previewReported = !props.staged

const ratioStyle = computed(() => {
  return { aspectRatio: `1 / ${ratio.value}` }
})

const dimText = computed(() => (dims.value.w && dims.value.h ? `${dims.value.w}×${dims.value.h}` : '尺寸未知'))

async function onImgLoad(e: Event) {
  // 以图片自身比例为准：源站元数据可能与实际比例不符（实测有 7% 偏差）。
  // 只校正 aspect，不动 dims —— 标签永远是壁纸尺寸。
  const img = e.target as HTMLImageElement
  if (!img.naturalWidth || !img.naturalHeight) return
  if (!previewReported) {
    try { await img.decode() } catch {
      if (img.isConnected && img.getAttribute('src') === displayUrl.value) onImgError()
      return
    }
    if (!img.isConnected || img.getAttribute('src') !== displayUrl.value) return
  }
  measure(img)
  if (!corrected.value) {
    corrected.value = true
    ratio.value = img.naturalHeight / img.naturalWidth
    emit('aspect', ratio.value)
  }
  if (props.staged) finishStaging(false)
  reportPreview(false)
  if (!props.staged) void probeOriginal()
}

/**
 * 图片加载失败的处理（ADR-0011）。
 * 之前失败就是一片空白，用户与开发者都看不出发生了什么。现在：
 *  · 若正在用原图渲染（体积小所以换的），先退到预览图再试一次；
 *  · 预览图也失败 → 显示「图加载失败」占位，并在 title 里带上地址便于排查。
 */
function onImgError() {
  if (restoreBase()) return
  if (usingOriginal.value && !fullFailed.value) {
    fullFailed.value = true
    return
  }
  imgFailed.value = true
  if (props.staged) finishStaging(true)
  reportPreview(true)
}

watch(fetchFailed, (failed) => {
  if (failed === 'deferred') previewReported = true
  if (failed) onImgError()
})

function finishStaging(failed: boolean) {
  if (settled) return
  settled = true
  imgFailed.value = failed
  emit('settled', ratio.value, failed)
}

function reportPreview(failed: boolean) {
  if (previewReported) return
  previewReported = true
  emit('previewResult', failed)
}

watch(() => props.staged, (staged, _old, cleanup) => {
  if (!staged) {
    if (previewReported) void probeOriginal()
    return
  }
  if (!baseUrl.value) {
    finishStaging(true)
    return
  }
  // 先推进网格布局，仍由在途图片的 load/error 决定是否成功。
  const timer = window.setTimeout(() => {
    if (!props.search) return finishStaging(false)
    image.value?.removeAttribute('src')
    onImgError()
  }, props.search ? 20000 : 15000)
  cleanup(() => window.clearTimeout(timer))
}, { immediate: true, flush: 'post' })

async function probeOriginal() {
  // 只对「网格里真的可能用原图渲染」的条目做体积探测：
  // preview_only 的源没有原图；needs_session 的原图在渲染层加载不了（<img> 会 403，
  // 而且动辄几十 MB），探测了也没法用 —— 两者都直接跳过。
  if (probed.value || imgFailed.value || !canRenderOriginal.value) return
  probed.value = true
  // 适配器已经给了原图字节数（yande.re / e-shuushuu）→ 直接用，省一次网络往返
  if (typeof props.post.asset_bytes === 'number' && props.post.asset_bytes > 0) {
    originalBytes.value = props.post.asset_bytes
    return
  }
  // 该源程序化探测必然 403（如 anime-pictures）：别发注定失败的请求，
  // 否则既白等一次，又让「原图是否可用」的判断失真（ADR-0011）
  if (props.post.probe_unsupported) return
  try {
    const r = await api().probeSize(props.post.full_url!, props.post.source)
    // probeSize 现在只在「2xx + image/video 类型 + 长度可信」时才给数字，
    // 拿不到（null）就老老实实继续用预览图，不再把错误页的长度当成原图体积。
    if (r?.bytes) originalBytes.value = r.bytes
  } catch {
    /* 探测失败就继续用预览图 */
  }
}

/** 条目变化（列表复用节点）时重置失败态，否则会一直停在「图加载失败」 */
watch(
  () => `${props.post.source}:${props.post.source_id}`,
  () => {
    imgFailed.value = false
    fullFailed.value = false
    corrected.value = false
  }
)
</script>
