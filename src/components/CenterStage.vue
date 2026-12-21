<template>
  <!-- 列表唯一的滚动容器（ADR-0024）：四个视图共用这一层、跨视图常驻，
       所以 scrollTop 天然保留。视图自身一律不得再套 overflow-y-auto。 -->
  <div ref="scroller" data-blank-zone class="flex-1 min-h-0 overflow-y-auto relative [scrollbar-gutter:stable]">
    <!-- 搜索视图 -->
    <template v-if="app.view === 'search'">
      <SkeletonGrid v-if="!app.searchRevealed.length && (app.searching || app.loadingMore || app.merged.length)" />
      <WallGrid :key="app.searchGeneration" search :posts="app.merged" :revealed="app.searchRevealed"
        :load-next="app.searchHasMore && !app.searching && !app.loadingMore && !app.searchError ? app.loadMoreSearch : undefined"
        @reveal="app.searchRevealed.push($event)" />
      <p v-if="app.loadingMore && app.searchRevealed.length" role="status" class="py-2 text-center text-xs" style="color: var(--text-muted)">加载中…</p>
      <!-- 空结果：有源失败时列出来，否则普通空态 -->
      <div v-if="!app.merged.length && !app.searching && !app.loadingMore" class="flex-1 grid place-items-center p-6">
        <EmptyState v-if="app.allSourcesPaused" text="暂时没有可用来源，请在来源栏查看暂停状态" />
        <div v-else-if="Object.keys(app.sourceErrors).length" class="text-center space-y-3 max-w-md w-full">
          <p class="text-sm" style="color: var(--text-muted)">以下源当前不可用：</p>
          <div class="space-y-1.5">
            <div v-for="(e, sid) in app.sourceErrors" :key="sid" class="glass px-3 py-2 text-[11px] flex items-center justify-between gap-3">
              <span class="shrink-0">{{ sid }}</span>
              <span class="truncate" style="color: #f87171">{{ e.error }}</span>
            </div>
          </div>
          <button class="glass px-3 py-1.5 text-xs t-micro hover:bg-white/10" @click="app.runSearch(app.queryInput)">重试</button>
        </div>
        <EmptyState v-else text="没有找到相关壁纸" action-label="去推荐看看" @action="app.switchView('feed')" />
      </div>
    </template>

    <!-- 推荐视图 -->
    <FeedView v-else-if="app.view === 'feed'" />

    <!-- 壁纸设置视图（ADR-0028）：非 Windows 时左栏不会出现入口，这里也自会空转 -->
    <WallpaperView v-else-if="app.view === 'wallpaper'" />

    <!-- 收藏视图：两级 —— 夹列表（卡片网格）→ 夹内条目（ADR-0027）。
         没有「全部收藏」聚合视图：必须先选一个夹。 -->
    <template v-else-if="app.view === 'favorites'">
      <FolderGrid v-if="app.activeFolder === null" />
      <template v-else>
        <div class="flex items-center gap-2 px-4 py-2">
          <button
            data-folder-back
            class="glass px-2 py-1 text-[11px] t-micro hover:bg-white/10 flex items-center gap-1"
            @click="app.openFolder(null)"
          >
            <ChevronLeft :size="12" aria-hidden="true" />
            收藏夹
          </button>
          <span class="text-[11px] truncate" style="color: var(--text-muted)">
            {{ app.activeFolder }} · {{ app.favoriteItems.length }}
          </span>
        </div>
        <WallGrid v-if="app.favoriteItems.length" :posts="app.favoriteItems.map((f) => f.post)" />
        <EmptyState
          v-else
          text="这个收藏夹还是空的"
          action-label="返回收藏夹"
          @action="app.openFolder(null)"
        />
      </template>
    </template>

    <!-- 关注动态视图 -->
    <template v-else-if="app.view === 'follows'">
      <div v-if="app.follows.length" class="px-4 py-2 space-y-4">
        <section v-for="f in app.follows" :key="`${f.source}:${f.uploader}`">
          <h3 class="text-xs mb-2 flex items-center gap-2" style="color: var(--text-muted)">
            <span style="color: var(--text)">{{ f.display || f.uploader }}</span>
            <span class="text-[10px]">· {{ f.source }}</span>
          </h3>
          <WallGrid :posts="postsOf(f)" />
        </section>
      </div>
      <EmptyState v-else text="还没有关注任何作者" action-label="去推荐看看" @action="app.switchView('feed')" />
    </template>

    <!-- 下载管理视图：只呈现队列态（失败重试 / 进行中与排队 / 已完成折叠 / 汇总） -->
    <template v-else-if="app.view === 'downloads'">
      <div v-if="total" class="pb-2 text-xs">
        <!-- ① 失败区（有失败才置顶出现）：完整原因不截断，便于照着改 -->
        <template v-if="failCount">
          <div class="px-4 pt-3 flex items-center gap-2 text-[11px]">
            <span style="color: #f87171">{{ failCount }} 个失败</span>
            <button data-retry-all class="glass px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="retryAll">重试全部失败</button>
          </div>
          <div class="px-4 pt-2 space-y-2">
            <DownloadRow v-for="t in failedList" :key="t.id" :task="t">
              <button class="shrink-0 px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="retryOne(t.id)">重试</button>
              <template #below>
                <!-- 失败原因独占一行、完整不截断（照着改 URL / 换源都靠它） -->
                <p class="whitespace-normal break-words leading-snug pt-0.5" style="color: #f87171">{{ t.error || '未知原因' }}</p>
              </template>
            </DownloadRow>
          </div>
        </template>

        <!-- ② 进行中 / 排队区 -->
        <div v-if="activeList.length" class="px-4 pt-3 space-y-2">
          <DownloadRow v-for="t in activeList" :key="t.id" :task="t">
            <span v-if="t.status === 'downloading'" style="color: var(--text-muted)">{{ progressPct(t) }}%</span>
            <span v-else style="color: var(--text-muted)">排队中</span>
          </DownloadRow>
        </div>

        <!-- ③ 已完成区（默认折叠；点标题展开文件名清单） -->
        <div v-if="doneList.length" class="px-4 pt-3">
          <DisclosureRow v-model:open="doneOpen" :label="`已完成 ${doneList.length} 项`" button-mark="data-done-group">
            <div class="space-y-2">
              <DownloadRow v-for="t in doneList" :key="t.id" :task="t" compact />
            </div>
          </DisclosureRow>
        </div>

        <!-- ④ 底部汇总行（always）：有排队项才出现「取消未开始」 -->
        <div class="px-4 pt-3 flex items-center gap-2 text-[11px]">
          <span class="flex-1">
            <span>{{ total }} 任务 · {{ running }} 进行 · {{ queued }} 排队</span>
            <span v-if="failCount" style="color: #f87171"> · {{ failCount }} 失败</span>
          </span>
          <button data-cancel-queued v-if="queued > 0" class="glass px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="cancelQueued">
            取消未开始 {{ queued }}
          </button>
          <button class="px-2 py-0.5 rounded t-micro hover:bg-white/10" @click="clearDone">清除已完成</button>
        </div>
      </div>
      <EmptyState v-else text="下载队列是空的" action-label="去推荐看看" @action="app.switchView('feed')" />
    </template>
  </div>
</template>

<script setup lang="ts">
import DisclosureRow from './DisclosureRow.vue'
import { computed, nextTick, ref, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import { api } from '@/lib/ipc'
import WallGrid from './WallGrid.vue'
import SkeletonGrid from './SkeletonGrid.vue'
import EmptyState from './EmptyState.vue'
import DownloadRow from './DownloadRow.vue'
import FolderGrid from './FolderGrid.vue'
import FeedView from '@/views/FeedView.vue'
import WallpaperView from '@/views/WallpaperView.vue'
import { ChevronLeft } from 'lucide-vue-next'
import type { DownloadTask, FollowEntry, NormalizedPost } from '@/types'

const app = useAppStore()

/* ---- 列表滚动位置（ADR-0024） ----
 * 外层容器跨视图常驻，scrollTop 会在视图间**共享**。所以：
 *  · 离开推荐页时把它的位置记下来，并把容器归零（别的视图从顶部开始）；
 *  · 回到推荐页时恢复记下的值。
 * 只记推荐页 —— 其余三个视图回到顶部是既有行为，不顺手改。
 */
const scroller = ref<HTMLElement | null>(null)
/** 推荐页上次的滚动位置（不进持久化，重启即忘） */
let feedScrollTop = 0

watch(
  [() => app.view, () => app.searchGeneration],
  async ([to], [from]) => {
    const el = scroller.value
    if (!el) return
    if (from === 'feed') feedScrollTop = el.scrollTop
    // 等目标视图渲染完再定位，否则内容高度还是旧的，scrollTop 会被夹到 0
    await nextTick()
    el.scrollTop = to === 'feed' ? feedScrollTop : 0
  }
)

function postsOf(f: FollowEntry): NormalizedPost[] {
  return app.followPosts.filter((p) => p.source === f.source && p.uploader === f.uploader)
}

/* ---- 下载管理页的派生数据（不在模板里堆积行内表达式） ---- */

const total = computed(() => app.downloads.length)
const failedList = computed<DownloadTask[]>(() => app.downloads.filter((t) => t.status === 'failed'))
const failCount = computed(() => failedList.value.length)
/** 进行中 + 排队（都算「进行」，与汇总行的「N 进行」同口径） */
const activeList = computed<DownloadTask[]>(() =>
  app.downloads.filter((t) => t.status === 'downloading' || t.status === 'queued')
)
const running = computed(() => activeList.value.length)
const queued = computed(() => app.downloads.filter((t) => t.status === 'queued').length)
const doneList = computed<DownloadTask[]>(() => app.downloads.filter((t) => t.status === 'done'))
/** 已完成区默认收起：下载完的东西不该常驻占位 */
const doneOpen = ref(false)

const progressPct = (t: DownloadTask) => Math.min(100, Math.round((t.received / (t.total || 1)) * 100))

/** 重试单个失败任务 */
async function retryOne(id: string) {
  await api().downloadRetry(id)
  await app.refreshDownloads()
}

/** 重试全部失败：逐条下发，一次刷新 */
async function retryAll() {
  for (const t of failedList.value) await api().downloadRetry(t.id)
  await app.refreshDownloads()
}

/** 取消未开始：只移出 queued，进行中的任务继续跑完 */
async function cancelQueued() {
  await api().downloadCancelQueued()
  await app.refreshDownloads()
}

/** 清除已完成记录（不动失败与进行中） */
async function clearDone() {
  await api().downloadClearDone()
  await app.refreshDownloads()
}
</script>
