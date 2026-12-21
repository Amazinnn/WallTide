<template>
  <!--
    右下角迷你玻璃进度条（specs/wallpaper-download「下载提示条的自动消失」）：
      · ≤3 条 —— 逐条显示：成功 2s、失败 8s 后**各自**自行消失，先完成的先收起；
      · >3 条 —— 折叠成一条聚合摘要（逐条刷屏没有意义），计时口径同上但按整批算。
    计时只影响「浮层里还显示哪些」，不删任务、不动状态 —— 记录仍在下载管理页。
  -->
  <div v-if="visible.length || aggregateView" class="fixed bottom-4 right-4 z-40 space-y-2">
    <!-- 聚合摘要（候选 >3 条时出现；用 aggregateView 是因为还要受 linger 计时约束） -->
    <div
      v-if="aggregateView"
      data-download-aggregate
      class="glass px-3 py-2 text-[11px] w-64 t-panel"
      :class="aggregateView.failed ? 'cursor-pointer hover:bg-white/10' : ''"
      :title="aggregateView.failed ? '点开下载管理页查看并重试' : ''"
      @click="onAggregateClick"
    >
      <p class="mb-1">{{ aggregateView.total }} 个任务</p>
      <p class="mb-1">
        <span>{{ aggregateView.running }} 进行 · {{ aggregateView.done }} 完成</span>
        <span v-if="aggregateView.failed" style="color: #f87171"> · {{ aggregateView.failed }} 失败</span>
      </p>
      <!-- 总进度：已终结数 / 总数 -->
      <div class="h-1 rounded bg-white/10 overflow-hidden">
        <div class="h-full transition-all bg-white/70" :style="{ width: aggregateView.pct + '%' }" />
      </div>
    </div>

    <!-- 逐条进度（≤3 条时才有；行为逐字节保持原样） -->
    <div
      v-for="t in visible"
      :key="t.id"
      class="glass px-3 py-2 text-[11px] w-64 t-panel"
      :class="t.status === 'failed' ? 'cursor-pointer hover:bg-white/10' : ''"
      :title="t.status === 'failed' ? '点开下载管理页查看并重试' : ''"
      @click="t.status === 'failed' && openDownloads()"
    >
      <div class="flex justify-between mb-1">
        <span class="truncate" style="max-width: 70%">{{ t.filename }}</span>
        <span v-if="t.status === 'downloading'">{{ pct(t) }}%</span>
        <span v-else-if="t.status === 'failed'" style="color: #f87171">失败</span>
        <span v-else style="color: var(--text-muted)">排队中</span>
      </div>
      <div class="h-1 rounded bg-white/10 overflow-hidden">
        <div
          class="h-full transition-all"
          :class="t.status === 'failed' ? 'bg-red-400/80' : 'bg-white/70'"
          :style="{ width: (t.status === 'failed' ? 100 : pct(t)) + '%' }"
        />
      </div>
      <!-- 失败原因：一行截断，完整原因在下载管理页 -->
      <p v-if="t.status === 'failed' && t.error" class="mt-1 truncate" style="color: #fca5a5">{{ t.error }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import type { DownloadTask } from '@/types'

/**
 * 可见性规则（specs/wallpaper-download / design D7）：
 *   · done    → 完成后 2s 收起（成功不打扰）
 *   · failed  → 停留 8s（够看清原因），期间整条可点，进下载管理页
 * 计时只影响「浮层里还显示哪些」，不删任务、不动状态 —— 记录仍在下载管理页。
 */
const DONE_LINGER = 2000
const FAILED_LINGER = 8000

/** 聚合卡的计时键：与单任务 id 共用同一套 hideAt / timers，只是换成固定字符串 */
const AGG_KEY = '__aggregate__'

/** 一屏最多逐条显示几条；超过就折叠成聚合摘要 */
const MAX_ROWS = 3

const app = useAppStore()

/** key -> 到期时间戳（Date.now()）。同一任务/同一批重新开始下载会重置。 */
const hideAt = ref<Record<string, number>>({})
/** 计时器句柄，卸载时清掉，避免泄漏 */
const timers = new Map<string, number>()
/** 每 500ms 重算一次可见集合，驱动到点自动消失 */
const now = ref(Date.now())
let ticker: number | null = null

const candidates = computed(() =>
  app.downloads.filter(
    (t) => t.status === 'downloading' || t.status === 'queued' || t.status === 'failed' || t.status === 'done'
  )
)

/**
 * 聚合摘要：候选 >3 条时才有数据。
 *   · running = queued + downloading（还没终结的都算「进行」）
 *   · done / failed = 两种终结态
 *   · pct = 已终结数 / 总数
 */
const aggregate = computed(() => {
  const list = candidates.value
  if (list.length <= MAX_ROWS) return null
  const total = list.length
  const done = list.filter((t) => t.status === 'done').length
  const failed = list.filter((t) => t.status === 'failed').length
  const finished = done + failed
  return {
    total,
    done,
    failed,
    running: total - finished,
    pct: total ? Math.round((finished / total) * 100) : 0
  }
})

/** 聚合卡此刻是否该显示：还有未终结任务 → 常显；全部终结 → 按失败/成功各留 2s/8s */
const aggregateView = computed(() => {
  const a = aggregate.value
  if (!a) return null
  if (a.running > 0) return a
  const until = hideAt.value[AGG_KEY]
  return !until || until > now.value ? a : null
})

/** ≤3 条时逐条显示（原有过滤逻辑不动）；>3 条时让位给聚合卡 */
const visible = computed<DownloadTask[]>(() => {
  if (candidates.value.length > MAX_ROWS) return []
  return candidates.value
    .filter((t) => {
      const until = hideAt.value[t.id]
      if (t.status === 'downloading' || t.status === 'queued') return true
      return !until || until > now.value
    })
    .slice(0, MAX_ROWS)
})

/**
 * 计时机制的唯一实现：`linger` 为 null 表示「此刻不该计时」（进行中/不该显示）。
 * 值给了就顺延到 `now + linger`，同一状态不重复顺延（只有状态变化才重新计时）。
 */
function arm(key: string, linger: number | null) {
  if (linger === null) {
    const prev = hideAt.value[key]
    if (prev !== undefined) {
      const next = { ...hideAt.value }
      delete next[key]
      hideAt.value = next
    }
    return
  }
  const until = Date.now() + linger
  const cur = hideAt.value[key]
  const curLeft = cur === undefined ? -1 : cur - now.value
  if (curLeft > linger) return
  hideAt.value = { ...hideAt.value, [key]: until }
  const prevTimer = timers.get(key)
  if (prevTimer) window.clearTimeout(prevTimer)
  timers.set(
    key,
    window.setTimeout(() => {
      now.value = Date.now()
      timers.delete(key)
    }, linger + 50) as unknown as number
  )
}

/** 单任务计时（≤3 条逐条模式，与改动前逐字节一致） */
function schedule(task: DownloadTask) {
  if (task.status !== 'done' && task.status !== 'failed') {
    arm(task.id, null)
    return
  }
  arm(task.id, task.status === 'done' ? DONE_LINGER : FAILED_LINGER)
}

/** 聚合计时（>3 条模式）：还有未终结 → 常显；全终结 → 失败 8s / 全成功 2s */
function scheduleAggregate() {
  const a = aggregate.value
  if (!a) {
    arm(AGG_KEY, null)
    return
  }
  if (a.running > 0) {
    arm(AGG_KEY, null)
    return
  }
  arm(AGG_KEY, a.failed > 0 ? FAILED_LINGER : DONE_LINGER)
}

watch(
  () => app.downloads.map((t) => `${t.id}:${t.status}`).join('|'),
  () => {
    // 两种模式各自计时：>3 条只按整批算，≤3 条仍然逐任务算（互不污染）
    if (aggregate.value) scheduleAggregate()
    else for (const t of app.downloads) schedule(t)
    now.value = Date.now()
  },
  { immediate: true }
)

ticker = window.setInterval(() => {
  now.value = Date.now()
}, 500) as unknown as number

onBeforeUnmount(() => {
  if (ticker) window.clearInterval(ticker)
  for (const t of timers.values()) window.clearTimeout(t)
  timers.clear()
})

const pct = (t: { received: number; total: number | null }) =>
  t.total ? Math.min(100, Math.round((t.received / t.total) * 100)) : t.received ? 50 : 0

function openDownloads() {
  app.switchView('downloads')
}

/** 只有「有失败」的聚合卡可点（与逐条失败条一致：进下载管理页查看并重试） */
function onAggregateClick() {
  if (aggregateView.value?.failed) openDownloads()
}
</script>
