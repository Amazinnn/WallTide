<template>
  <!-- 不承载滚动：由 CenterStage 的外层容器统一滚动（ADR-0024）。
       原先这里自带 `h-full overflow-y-auto`，导致推荐页真正滚动的是本层，
       而本组件挂在 `v-else-if="app.view === 'feed'"` 上、切走即卸载 → scrollTop 归零。 -->
  <div class="min-h-0">
    <!-- Feed 头部：策略意图 chip -->
    <div class="flex items-center gap-2 px-4 py-2 text-[11px]">
      <SparklesIcon class="w-3.5 h-3.5" style="color: var(--text-muted)" />
      <span style="color: var(--text-muted)">{{ app.feedIntent || '推荐' }}</span>
      <span v-if="app.feedRevealed.length" style="color: var(--text-muted)">· 已看 {{ app.feedRevealed.length }}</span>
      <button v-if="deepDive" class="ml-auto glass px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="exitDeepDive">退出相似探索</button>
    </div>

    <SkeletonGrid v-if="!app.feedRevealed.length && (app.feedLoading || app.feedPosts.length)" />
    <WallGrid :posts="app.feedPosts" :revealed="app.feedRevealed" @reveal="app.feedRevealed.push($event)" />

    <div ref="sentinel" class="h-4" />
    <template v-if="!app.feedLoading && !app.feedPosts.length">
      <EmptyState v-if="app.allSourcesPaused" text="暂时没有可用来源，请在来源栏查看暂停状态" />
      <EmptyState v-else text="推荐流还是空的" action-label="重新加载" @action="app.loadFeed()" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue'
import { Sparkles as SparklesIcon } from 'lucide-vue-next'
import WallGrid from '@/components/WallGrid.vue'
import SkeletonGrid from '@/components/SkeletonGrid.vue'
import EmptyState from '@/components/EmptyState.vue'
import { useListContinuation } from '@/lib/list-continuation'
import { useAppStore } from '@/stores/app'
import { initRecommendation, deepDiveEnd, reward, viewSignal } from '@/services/recommendation'
import type { NormalizedPost } from '@/types'

const app = useAppStore()
const sentinel = ref<HTMLElement | null>(null)
const deepDive = ref(false)
/** `$onAction` 的退订句柄 —— 同上，不收回就会随进出次数叠加监听 */
let stopAction: (() => void) | null = null

function exitDeepDive() {
  deepDiveEnd()
  deepDive.value = false
  app.resetFeed()
  app.loadFeed()
}

// 交互 → 推荐信号
stopAction = app.$onAction(({ name, args, after }) => {
  if (name === 'openDetail') {
    viewSignal(args[0] as NormalizedPost)
  }
  if (name === 'saveFavoriteFolders') {
    const [post, folders] = args
    const wasFavorite = app.favoriteIds.has(app.postId(post))
    const willBeFavorite = folders.length > 0
    if (wasFavorite !== willBeFavorite) {
      after((result) => {
        if (result.ok) reward(post, willBeFavorite ? 1 : -0.2)
      })
    }
  }
})

useListContinuation(sentinel, () => app.feedRevealed.length, () => app.feedPosts.length - app.feedRevealed.length, app.loadFeed)

onMounted(() => {
  initRecommendation()
  if (!app.feedPosts.length) void app.loadFeed()
})

onBeforeUnmount(() => {
  stopAction?.()
  stopAction = null
})
</script>
