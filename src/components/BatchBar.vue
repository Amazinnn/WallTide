<template>
  <!--
    底部辅助小部件（ADR-0023）：**仅仅是辅助选择**。
    只在已选 > 0 时出现，内容只有「数字 / 取消 / 下载」三样 ——
    不报体积、不报档位名、不给入队回执；点下载后自己消失，视图不跳。

    两个约束别踩：
      · `data-keep-selection` 必须留着：否则点击它会触发 App.vue 的判外收起详情；
      · 属性名必须是 data-batch-*：card-probe 对 `[data-download-btn]` 与 `[data-variant]`
        是 document 全局查询，占用会污染既有断言。
  -->
  <div
    v-if="count > 0"
    data-keep-selection
    data-batch-bar
    class="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 glass px-3 py-2 flex items-center gap-3 t-micro"
  >
    <span class="text-[11px] tabular-nums w-4 text-center" data-batch-count>{{ count }}</span>
    <button
      class="text-[11px] px-2 py-0.5 rounded t-micro hover:bg-white/10"
      data-batch-cancel
      @click="app.clearSelected()"
    >
      取消
    </button>
    <button
      class="text-[11px] px-2 py-0.5 rounded t-micro bg-white text-black hover:bg-white/85"
      data-batch-download
      :disabled="busy"
      @click="onDownload"
    >
      下载
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useAppStore } from '@/stores/app'

const app = useAppStore()
/** 补档 + 入队期间禁止重复点击；不做 loading 文案（小部件不给额外文字） */
const busy = ref(false)

const count = computed(() => app.selectedIds.size)

/**
 * 下载：取当前视图里被勾选的条目（按可见顺序），交给 store 统一解析档位后批量入队。
 * 入队成功后 store 自己清空已选 → 本小部件随之消失。
 */
async function onDownload() {
  if (busy.value) return
  const posts = app.selectedPosts()
  if (!posts.length) return
  busy.value = true
  try {
    await app.downloadMany(posts)
  } finally {
    busy.value = false
  }
}
</script>
