<template>
  <!-- 右栏详情面板：上图下文纵滚（窄窗为唤出式抽屉） -->
  <aside
    data-detail-pane
    class="glass h-full flex flex-col relative overflow-hidden !rounded-2xl"
  >
    <div class="flex-1 overflow-y-auto">
      <!-- 预览 -->
      <div class="relative">
        <img
          v-if="displayPreview && !previewFailed"
          :src="displayPreview"
          referrerpolicy="no-referrer"
          class="w-full block bg-white/5"
          :style="{ aspectRatio: ratio }"
          @load="onPreviewLoad"
          @error="onPreviewError"
        />
        <!-- 预览加载失败要可见（ADR-0011）：破图图标无法定位问题 -->
        <div
          v-else
          class="w-full grid place-items-center bg-white/5 text-center px-3"
          :style="{ aspectRatio: ratio }"
        >
          <div v-if="previewFailed || !basePreview" class="space-y-1">
            <p class="text-[11px]" style="color: var(--text-muted)">
              {{ post?.preview_url ? '预览图加载失败' : '该条目没有预览图' }}
            </p>
            <button
              v-if="post?.preview_url"
              class="text-[10px] underline"
              style="color: var(--text-muted)"
              @click="retryPreview"
            >
              重试
            </button>
          </div>
          <span v-else class="skeleton w-full h-full" />
        </div>
        <button v-if="narrow" class="absolute top-2 right-2 w-7 h-7 grid place-items-center rounded-full glass" @click="app.clearSelection()">
          <XIcon class="w-3.5 h-3.5" />
        </button>
      </div>

      <div v-if="app.detailLoading" class="p-4 text-xs" style="color: var(--text-muted)">加载详情…</div>

      <template v-else-if="post">
        <!-- 作者卡（置顶） -->
        <div v-if="post.uploader" class="flex items-center gap-2 p-3 border-b" style="border-color: var(--panel-border)">
          <div class="w-8 h-8 rounded-full bg-white/10 grid place-items-center text-[11px]">{{ initial }}</div>
          <div class="flex-1 min-w-0">
            <p class="text-xs truncate">{{ post.uploader_name || post.uploader }}</p>
            <p class="text-[10px]" style="color: var(--text-muted)">{{ post.source }}</p>
          </div>
          <button v-if="supportsAuthor" class="text-[11px] px-2 py-1 rounded t-micro" :class="followed ? 'bg-white/15' : 'hover:bg-white/10 glass'" @click="app.toggleFollow(post.source, post.uploader!, post.uploader_name || undefined)">
            {{ followed ? '已关注' : '关注' }}
          </button>
        </div>

        <!-- tag chips（可点搜） -->
        <div class="p-3 flex flex-wrap gap-1.5">
          <button v-for="t in post.tags" :key="t" class="glass px-1.5 py-0.5 rounded text-[11px] t-micro hover:bg-white/10" @click="app.runSearch(t)">
            {{ t }}
          </button>
          <span v-if="!post.tags.length" class="text-[11px]" style="color: var(--text-muted)">（该源未提供标签）</span>
        </div>

        <!-- 元信息 -->
        <div class="px-3 pb-3 text-[11px] space-y-1" style="color: var(--text-muted)">
          <p v-if="post.width">{{ post.width }} × {{ post.height }}<span v-if="post.is_video"> · 动态壁纸</span></p>
          <p v-if="post.created_at">{{ new Date(post.created_at * 1000).toLocaleDateString('zh-CN') }}</p>
          <a v-if="post.page_url" class="underline tip-host relative w-fit" @click="api().openExternal(post.page_url)">原站页面 ↗</a>
        </div>
      </template>
    </div>

    <!-- 底部固定操作条 -->
    <div v-if="post" class="p-3 border-t flex gap-2" style="border-color: var(--panel-border)">
      <button data-detail-action="favorite" aria-haspopup="dialog"
        class="flex-1 glass py-1.5 text-xs t-micro hover:bg-white/10" @click="app.favoriteEditorPost = post">
        {{ app.favoriteIds.has(postId) ? '编辑收藏夹' : '收藏' }}
      </button>
      <button class="flex-1 py-1.5 text-xs rounded t-micro bg-white text-black hover:bg-white/85 tip-host relative" data-download-btn @click="app.download(post)">
        下载
        <span class="tooltip-bubble glass">{{ downloadTip }}</span>
      </button>
      <button class="glass px-2 py-1.5 text-xs t-micro hover:bg-white/10 tip-host relative" @click="app.startDeepDive(post)">
        找相似
        <span class="tooltip-bubble glass">以这张图为种子推荐相似内容</span>
      </button>
      <button data-detail-action="preview" class="glass px-2 py-1.5 text-xs whitespace-nowrap t-micro hover:bg-white/10" @click="app.openLightbox(post)">
        全屏预览
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { X as XIcon } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import { api } from '@/lib/ipc'
import { dimsLabel } from '@/lib/download-plan'
import { usePreviewQuality } from '@/lib/preview-quality'
import type { NormalizedPost } from '@/types'

const props = defineProps<{ narrow: boolean }>()
const app = useAppStore()
const settings = useSettingsStore()

/** 预览图加载失败态（ADR-0011）：换条目时重置 */
const previewFailed = ref(false)
/** 详情大图失败过一次后就不再尝试（避免 error 循环） */
const detailPreviewBroken = ref(false)

/** 详情面板展示的条目：优先详情接口返回值，回落到列表数据 */
const post = shallowRef<NormalizedPost | null>(null)
watch(() => app.detail || app.selected, (selected) => {
  // 退出之前保留正在滑出的图片与详情。
  if (selected) post.value = selected
}, { immediate: true })
const postId = computed(() => (post.value ? `${post.value.source}:${post.value.source_id}` : ''))

/**
 * 详情面板要渲染的图片地址。
 *
 * 优先 `detail_preview_url`（源站提供的大图档）：wallhere 的 `!d` 是 800 宽 257KB，
 * 比列表 `!s2`（37KB）在 320px 宽的面板里明显更清楚；wallpaperscraft 的 1280×720 同理。
 * 该档加载失败 → 回落到 `preview_url`（列表预览一定存在）。
 */
const basePreview = computed<string | null>(() => {
  const p = post.value
  if (!p) return null
  if (!detailPreviewBroken.value) return p.detail_preview_url || p.preview_url
  return fallbackPreview.value
})
const fallbackPreview = computed(() => post.value?.detail_preview_url
  ? post.value.preview_url
  : app.selected?.preview_url || post.value?.preview_url || null)
const { url: displayPreview, fetchFailed, measure, restoreBase, retry, upgrading } = usePreviewQuality(() => post.value, basePreview)
const loadedPreview = ref<string | null>(null)
watch([() => app.selectedId, basePreview, displayPreview, previewFailed, loadedPreview, upgrading], () => {
  app.detailImageLoading = Boolean(app.selectedId && basePreview.value && !previewFailed.value &&
    (upgrading.value || !displayPreview.value || displayPreview.value !== loadedPreview.value))
}, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => { app.detailImageLoading = false })

function onPreviewLoad(event: Event) {
  loadedPreview.value = (event.currentTarget as HTMLImageElement).getAttribute('src')
  measure(event)
}

function onPreviewError() {
  if (restoreBase()) return
  // 大图失败：退到列表预览再试；两者都失败才算真失败
  if (fallbackPreview.value && !detailPreviewBroken.value && basePreview.value !== fallbackPreview.value) {
    detailPreviewBroken.value = true
    return
  }
  previewFailed.value = true
}

watch(fetchFailed, (failed) => { if (failed) onPreviewError() })

function retryPreview() {
  previewFailed.value = false
  retry()
}

watch(basePreview, () => { previewFailed.value = false })

/** 换条目时的失败态重置（ADR-0011） */
watch(
  postId,
  () => {
    previewFailed.value = false
    detailPreviewBroken.value = false
  },
  { immediate: true }
)

/**
 * 悬停气泡：**总是显示这张图实际会下到的分辨率**（ADR-0022）。
 * 无档源用条目自身的真实尺寸；两者都拿不到就只写「下载」，不编造。
 */
const downloadTip = computed(() => {
  const p = post.value
  if (!p) return '下载'
  const dims = dimsLabel(app.previewVariantOf(p), p)
  return dims ? `下载 ${dims}` : '下载'
})
const initial = computed(() => (post.value?.uploader || '?').slice(0, 1).toUpperCase())
const followed = computed(() =>
  !!post.value?.uploader && app.follows.some((f) => f.source === post.value!.source && f.uploader === post.value!.uploader)
)
// 作者区显示与否来自后端 sources:list 的 caps.supportsAuthor（ADR-0016），不再硬编码源名
const supportsAuthor = computed(() => {
  const id = post.value?.source || ''
  const caps = settings.allSources.find((x) => x.id === id)?.caps as { supportsAuthor?: boolean } | undefined
  return !!caps?.supportsAuthor
})
const ratio = computed(() => {
  const w = post.value?.width
  const h = post.value?.height
  return w && h ? `${w} / ${h}` : '16 / 10'
})
</script>
