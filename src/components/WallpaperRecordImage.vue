<template>
  <img v-if="url" :src="url" alt="上次应用的图片"
    class="w-full aspect-video object-cover rounded" @error="onError" />
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { api, type WallpaperImage, type WallpaperMode } from '@/lib/ipc'

const props = defineProps<{ image: WallpaperImage; mode: WallpaperMode }>()
const url = ref<string | null>(null)

watch([() => props.image.id, () => props.image.cacheKey, () => props.image.url], async (_value, _old, cleanup) => {
  url.value = null
  let stopped = false
  let blob: string | undefined
  cleanup(() => {
    stopped = true
    if (blob) URL.revokeObjectURL(blob)
  })
  const bytes = await api().wallpaperRecordPreview(props.mode).catch(() => null)
  if (stopped) return
  if (bytes) blob = URL.createObjectURL(new Blob([bytes]))
  url.value = blob || props.image.url
}, { immediate: true })

function onError() {
  url.value = url.value !== props.image.url ? props.image.url : null
}
</script>
