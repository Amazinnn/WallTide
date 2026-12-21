<template>
  <!-- 全屏灯箱：半屏点击翻页 / 滚轮缩放 / 双击适应 / 键盘 / Esc；无管理按钮 -->
  <div data-lightbox role="dialog" aria-label="全屏预览" aria-modal="true"
    class="fixed inset-0 z-50 flex flex-col" style="background: rgba(9,9,11,.92)" @click.self="close">
    <div class="flex-1 relative overflow-hidden flex items-center justify-center" @click.self="close">
      <div class="absolute left-0 top-0 bottom-0 w-1/2 cursor-pointer" @click.stop="app.lightboxStep(-1)" />
      <div class="absolute right-0 top-0 bottom-0 w-1/2 cursor-pointer" @click.stop="app.lightboxStep(1)" />
      <img
        v-if="url && !failed"
        :src="url"
        referrerpolicy="no-referrer"
        class="max-h-full max-w-full object-contain t-micro"
        :style="{ transform: `scale(${zoom})`, cursor: zoom > 1 ? 'grab' : 'zoom-in' }"
        @wheel.prevent="onWheel"
        @dblclick.stop="zoom = zoom === 1 ? 2 : 1"
        @load="measure"
        @error="onError"
      />
      <p v-else class="text-xs" role="status">{{ failed || !baseUrl ? '这张图片没有可用预览' : '加载预览…' }}</p>
    </div>
    <progress v-if="total" class="h-0.5 w-full accent-white/80" :value="index + 1" :max="total" aria-label="当前图片位置" />
    <!-- 底部细进度：第 N / 总 M -->
    <div class="h-8 flex items-center justify-center gap-3 text-[11px]" style="color: var(--text-muted)">
      <span>{{ index + 1 }} / {{ total }}</span>
      <span v-if="post?.is_video">动态壁纸 · 原图请从详情页下载</span>
      <template v-if="total > 1">
        <button class="px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="app.lightboxStep(-1)">上一张</button>
        <button class="px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="app.lightboxStep(1)">下一张</button>
      </template>
      <button ref="exitButton" class="px-2 py-0.5 rounded t-micro hover:bg-white/10" @click.stop="close">退出 (Esc)</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import { usePreviewQuality } from '@/lib/preview-quality'

const app = useAppStore()
const zoom = ref(1)

const post = computed(() => app.lightboxPosts[app.lightbox.index] || null)
const index = computed(() => app.lightbox.index)
const total = computed(() => app.lightboxPosts.length)
const failed = ref(false)
const useThumbnail = ref(false)
const baseUrl = computed(() => (useThumbnail.value ? null : post.value?.detail_preview_url) || post.value?.preview_url || null)
const { url, fetchFailed, measure, restoreBase } = usePreviewQuality(() => post.value, baseUrl)
const exitButton = ref<HTMLButtonElement | null>(null)
const returnFocus = document.activeElement
watch(post, () => {
  zoom.value = 1
  failed.value = false
  useThumbnail.value = false
})

function onError() {
  if (restoreBase()) return
  if (baseUrl.value !== post.value?.preview_url && post.value?.preview_url) useThumbnail.value = true
  else failed.value = true
}

watch(fetchFailed, (failed) => { if (failed) onError() })

function close() {
  zoom.value = 1
  app.closeLightbox()
}
function onWheel(e: WheelEvent) {
  zoom.value = Math.min(4, Math.max(1, zoom.value - e.deltaY * 0.002))
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') close()
  if (e.key === 'ArrowLeft') app.lightboxStep(-1)
  if (e.key === 'ArrowRight') app.lightboxStep(1)
  if (e.key === '+' || e.key === '=') zoom.value = Math.min(4, zoom.value + 0.25)
  if (e.key === '-') zoom.value = Math.max(1, zoom.value - 0.25)
}

onMounted(() => {
  exitButton.value?.focus()
  window.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  if (returnFocus instanceof HTMLElement) returnFocus.focus({ preventScroll: true })
})
</script>
