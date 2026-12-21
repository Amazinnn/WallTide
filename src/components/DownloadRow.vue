<template>
  <!-- 下载任务行（ADR-0025）：
       左端袖珍缩略图 + 右侧文件名与状态。缩略图复用 task.post.preview_url ——
       就是网格里正在显示的那张预览图，Chromium 会复用 HTTP 磁盘缓存与已解码位图，
       所以这里**不需要**自建缩略图缓存或二次压缩。 -->
  <div data-download-row class="glass p-2 flex items-start gap-3">
    <!-- 缩略图：显式 w-10 h-10 让浏览器按显示尺寸解码（850px 的图不会真解出大位图） -->
    <img
      v-if="previewUrl && !imgFailed"
      :src="previewUrl"
      data-download-thumb
      loading="lazy"
      decoding="async"
      referrerpolicy="no-referrer"
      class="w-10 h-10 rounded object-cover shrink-0 bg-white/5"
      @error="imgFailed = true"
    />
    <!-- 没有预览图、或加载失败：一律中性空框。
         这是**正常状态**（该条目本来就没预览图），不是排障现场——
         用「图加载失败」文案会误导用户以为出错了（ADR-0011 那套只用于网格卡片）。 -->
    <span v-else data-download-thumb class="w-10 h-10 rounded shrink-0 bg-white/5" />

    <!-- 内容区撑满缩略图高度并垂直居中：单行文件名不会被顶到 40px 框的顶部留大白 -->
    <div class="flex-1 min-w-0 self-stretch flex flex-col justify-center">
      <div class="flex items-center gap-2">
        <span class="flex-1 min-w-0" :class="compact ? 'truncate' : 'break-words leading-snug'">
          {{ task.filename }}
        </span>
        <!-- compact（已完成折叠区）不带操作，只留文件名 -->
        <slot v-if="!compact" />
      </div>
      <slot v-if="!compact" name="below" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { DownloadTask } from '@/types'

const props = defineProps<{ task: DownloadTask; compact?: boolean }>()

/** 该壁纸的预览地址；null 表示这条目本来就没有预览图（不是加载失败） */
const previewUrl = computed(() => props.task.post?.preview_url || null)
const imgFailed = ref(false)
</script>
