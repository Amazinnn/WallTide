<template>
  <button type="button" class="w-full flex items-center gap-2 px-2 py-1 rounded t-micro hover:bg-white/10 text-left"
    :aria-expanded="open" v-bind="buttonMark ? { [buttonMark]: '' } : {}" @click="$emit('update:open', !open)">
    <span>{{ label }}</span>
    <span class="opacity-65">{{ open ? '收起' : '展开' }}</span>
  </button>
  <div v-if="open" class="pt-1.5"><slot /></div>
</template>

<script setup lang="ts">
defineProps<{ label: string; open: boolean; buttonMark?: string }>()
defineEmits<{ 'update:open': [open: boolean] }>()
</script>
