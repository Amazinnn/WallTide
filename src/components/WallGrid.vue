<template>
  <div ref="root" data-wall-grid class="wall-grid" :style="{ height: `${layout.height}px` }">
    <div v-for="item in cards" :key="idOf(item.post)" data-grid-cell class="grid-cell"
      :data-pending="item.staged || undefined" :inert="item.staged"
      :class="{ 'placing-card': justRevealed.has(idOf(item.post)) }"
      :style="{ width: `${layout.cardWidth}px`, transform: `translate(${item.x}px, ${item.y}px)` }">
      <WallCard :post="item.post" :index="item.index" :staged="item.staged"
        :saved-ratio="item.savedRatio" :failed="item.failed" :search="search"
        @aspect="(ratio) => { if (!revealed) ratios.set(idOf(item.post), ratio) }"
        @settled="(ratio, failed) => reveal(item.post, ratio, failed)"
        @preview-result="(failed) => reportPreview(item.post, failed)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, reactive, ref, shallowRef, watch, watchEffect } from 'vue'
import WallCard from './WallCard.vue'
import { idOf } from '@/lib/selection'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import type { NormalizedPost, RevealedWallpaper } from '@/types'

const props = defineProps<{ posts: NormalizedPost[]; revealed?: RevealedWallpaper[]; search?: boolean; loadNext?: () => unknown }>()
const emit = defineEmits<{ reveal: [item: RevealedWallpaper] }>()
const app = useAppStore()
const settings = useSettingsStore()
const root = ref<HTMLElement | null>(null)
const width = ref(0)
const ratios = reactive(new Map<string, number>())
const justRevealed = reactive(new Set<string>())

let resize: ResizeObserver | undefined
let dock: HTMLElement | null | undefined
let scroller: HTMLElement | null | undefined
const viewport = shallowRef({ top: 0, height: 0 })
function measureViewport() {
  if (!scroller) return
  const top = scroller.scrollTop
  const height = scroller.clientHeight
  if (top !== viewport.value.top || height !== viewport.value.height) viewport.value = { top, height }
}
function measure() {
  if (!root.value) return
  const dockStyle = dock && getComputedStyle(dock)
  const correction = dock && dockStyle && dockStyle.position !== 'absolute'
    ? dock.getBoundingClientRect().width - (app.selectedId ? parseFloat(dockStyle.getPropertyValue('--detail-width')) : 0)
    : 0
  // 使用滑动结束时的宽度，让详情栏和卡片同时向最终位置过渡。
  width.value = Math.max(0, Math.round(root.value.getBoundingClientRect().width + correction))
}
onMounted(() => {
  dock = root.value?.closest('[data-workbench]')?.querySelector('[data-detail-slot]')
  measure()
  resize = new ResizeObserver(() => {
    measure()
    measureViewport()
  })
  if (root.value) resize.observe(root.value)
  if (props.search) {
    scroller = root.value?.closest('[data-blank-zone]')
    scroller?.addEventListener('scroll', measureViewport, { passive: true })
    if (scroller) resize.observe(scroller)
    measureViewport()
  }
})
watch(() => app.selectedId, measure, { flush: 'post' })
watch(() => props.posts, (posts) => {
  const active = new Set(posts.map(idOf))
  for (const id of ratios.keys()) if (!active.has(id)) ratios.delete(id)
})
onBeforeUnmount(() => {
  resize?.disconnect()
  scroller?.removeEventListener('scroll', measureViewport)
})

const PAD = 16
const GAP = 12
const COL_W = 264
const PREVIEW_CONCURRENCY = 12
const SEARCH_PREVIEW_CONCURRENCY = 4
const postsById = computed(() => new Map(props.posts.map((post) => [idOf(post), post])))
const shownIds = computed(() => new Set(props.revealed?.map(({ id }) => id)))
const visible = computed(() => {
  if (!props.revealed) return props.posts.map((post) => ({ post, savedRatio: undefined, failed: false }))
  return props.revealed.flatMap(({ id, ratio, failed }) => {
    const post = postsById.value.get(id)
    return post ? [{ post, savedRatio: ratio, failed: !!failed }] : []
  })
})

function reveal(post: NormalizedPost, ratio: number, failed: boolean) {
  const id = idOf(post)
  if (!postsById.value.has(id) || shownIds.value.has(id)) return
  justRevealed.add(id)
  emit('reveal', { id, ratio, failed })
  // 首次出现时直接放到列底，下次改变列宽时仍可过渡。
  requestAnimationFrame(() => requestAnimationFrame(() => justRevealed.delete(id)))
}

function reportPreview(post: NormalizedPost, failed: boolean) {
  if (!props.revealed || !post.preview_url || !postsById.value.has(idOf(post))) return
  settings.recordPreviewResult(post.source, post.source_id, post.preview_url, failed)
}

const layout = computed(() => {
  if (!width.value) return { items: [], height: 0, cardWidth: 0, bottoms: [] }
  const available = Math.max(0, width.value - 2 * PAD)
  const count = Math.max(2, Math.floor((available + GAP) / (COL_W + GAP)))
  const cardWidth = Math.max(1, (available - GAP * (count - 1)) / count)
  const bottoms: number[] = Array(count).fill(0)
  const items = visible.value.map((entry, index) => {
    const { post, savedRatio } = entry
    const ratio = savedRatio ?? ratios.get(idOf(post)) ?? aspect(post)
    const column = bottoms.indexOf(Math.min(...bottoms))
    const item = { ...entry, index, x: PAD + column * (cardWidth + GAP), y: bottoms[column], staged: false }
    bottoms[column] += cardWidth * ratio + GAP
    return item
  })
  return { items, height: items.length ? Math.max(...bottoms) + GAP : 0, cardWidth, bottoms }
})

function aspect(post: NormalizedPost) {
  return post.width && post.height ? post.height / post.width : 0.625
}

const stagedSearch = shallowRef<NormalizedPost[]>([])
let filling = true
let wasForeground = false
let previousSize = ''
let previousTop = 0
watchEffect(() => {
  if (!props.search || !layout.value.cardWidth || !viewport.value.height) return
  const { top, height } = viewport.value
  const { bottoms, cardWidth } = layout.value
  const visibleEnd = top + height
  const readyEnd = Math.min(...bottoms)
  const foreground = app.detailLoading || (!!app.selectedId && app.detailImageLoading) ||
    app.downloads.some(({ status }) => status === 'queued' || status === 'downloading')
  const size = `${cardWidth}:${height}`
  const refillDistance = height * (top > previousTop ? 0.9 : 0.5)
  if (readyEnd < visibleEnd + refillDistance || previousSize !== size || (wasForeground && !foreground)) filling = true
  if (!foreground && readyEnd >= visibleEnd + height) filling = false
  wasForeground = foreground
  previousSize = size
  previousTop = top
  const target = visibleEnd + (filling && !foreground ? height : 0)
  const staged = stagedSearch.value.filter((post) => {
    const id = idOf(post)
    return postsById.value.has(id) && !shownIds.value.has(id)
  })
  const admitted = new Set(staged.map(idOf))
  const projected = [...bottoms]
  function project(post: NormalizedPost) {
    projected[projected.indexOf(Math.min(...projected))] += cardWidth * aspect(post) + GAP
  }
  for (const post of staged) project(post)
  for (const [id, post] of postsById.value) {
    if (Math.min(...projected) >= target) break
    if (shownIds.value.has(id) || admitted.has(id)) continue
    project(post)
    if (staged.length < SEARCH_PREVIEW_CONCURRENCY) staged.push(post)
  }
  if (staged.length !== stagedSearch.value.length || staged.some((post, index) => post !== stagedSearch.value[index])) {
    stagedSearch.value = staged
  }
  if (Math.min(...projected) < target) void props.loadNext?.()
}, { flush: 'post' })

const cards = computed(() => {
  const items = layout.value.items
  if (!props.revealed || !layout.value.cardWidth) return items
  if (props.search) {
    return [...items, ...stagedSearch.value.filter((post) => {
      const id = idOf(post)
      return postsById.value.has(id) && !shownIds.value.has(id)
    }).map((post) => ({ post, index: -1, x: 0, y: 0, staged: true, savedRatio: undefined, failed: false }))]
  }
  const staging = []
  for (const [id, post] of postsById.value) {
    if (shownIds.value.has(id)) continue
    staging.push({ post, index: -1, x: 0, y: 0, staged: true, savedRatio: undefined, failed: false })
    if (staging.length === PREVIEW_CONCURRENCY) break
  }
  return [...items, ...staging]
})
</script>

<style scoped>
.wall-grid {
  position: relative;
  overflow-x: clip;
  transition: height var(--detail-motion, 220ms ease);
}
.grid-cell {
  position: absolute;
  inset: 0 auto auto 0;
  transition: transform var(--detail-motion, 220ms ease), width var(--detail-motion, 220ms ease);
}
.grid-cell[data-pending] { visibility: hidden; height: 0; overflow: clip; }
.grid-cell.placing-card { transition: none; }
</style>
