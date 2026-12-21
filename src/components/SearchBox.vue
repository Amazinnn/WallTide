<template>
  <div class="px-4 pt-3 pb-2">
    <div class="glass flex items-center gap-2 px-3 py-2">
      <SearchIcon class="w-4 h-4 shrink-0" style="color: var(--text-muted)" />
      <input
        v-model="input"
        class="bg-transparent outline-none text-sm flex-1"
        placeholder="搜索壁纸：tag / 中文 / 日文 / rating:safe atleast=3840x2160"
        @keydown.enter="submit()"
      />
      <span v-if="app.searching" class="text-[11px]" style="color: var(--text-muted)">搜索中…</span>
      <button v-else class="text-[11px] px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="submit()">搜索</button>
    </div>
    <!-- 查询回显：三语 chip 可移除 -->
    <div v-if="app.aliasChips.length && app.view === 'search'" class="flex flex-wrap items-center gap-1.5 mt-2 text-[11px]">
      <span style="color: var(--text-muted)">已扩展：</span>
      <span v-for="c in app.aliasChips" :key="c.input" class="glass px-1.5 py-0.5 rounded">
        {{ c.input }} → {{ c.aliases.slice(0, 3).join(' / ') }}
      </span>
    </div>
    <!-- 搜索错误上屏 -->
    <div v-if="app.searchError" class="mt-2 text-[11px] px-2 py-1 rounded" style="color: #f87171; background: rgba(248,113,113,.08)">
      搜索出错：{{ app.searchError }}
      <button class="ml-2 underline" @click="submit()">重试</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { Search as SearchIcon } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'

const app = useAppStore()
const input = ref(app.queryInput)
watch(
  () => app.queryInput,
  (v) => (input.value = v)
)

function submit() {
  app.queryInput = input.value
  app.runSearch(input.value)
}
</script>