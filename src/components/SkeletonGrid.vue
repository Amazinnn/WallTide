<template>
  <!-- 玻璃骨架屏：块宽与列宽一致 -->
  <div class="grid gap-3 px-4 pb-6" :style="gridStyle">
    <div v-for="i in count" :key="i" class="skeleton" :style="{ aspectRatio: i % 3 === 0 ? '3/4' : '16/10' }" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
const props = withDefaults(defineProps<{ count?: number }>(), { count: 12 })
const gridStyle = computed(() => {
  const containerW = Math.max(320, window.innerWidth - 260)
  const cols = Math.max(2, Math.floor(containerW / 272))
  return { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }
})
</script>