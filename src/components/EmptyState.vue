<template>
  <!-- 空态：一行短语 + 至多一个行动钮 -->
  <div class="flex-1 grid place-items-center">
    <div class="text-center space-y-3">
      <p class="text-sm" style="color: var(--text-muted)">{{ text }}</p>
      <button v-if="actionLabel" class="glass px-3 py-1.5 text-xs t-micro hover:bg-white/10" @click="$emit('action')">
        {{ actionLabel }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
defineProps<{ text: string; actionLabel?: string }>()
defineEmits<{ action: [] }>()
</script>