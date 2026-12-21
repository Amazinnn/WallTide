import { ref, watch, type Ref } from 'vue'

const PREFETCH_DISTANCE = 240

export function useListContinuation(
  sentinel: Ref<HTMLElement | null>,
  shownCount: () => number,
  pendingCount: () => number,
  load: () => unknown
) {
  const nearEnd = ref(false)

  watch(sentinel, (target, _previous, cleanup) => {
    nearEnd.value = false
    if (!target) return
    const observer = new IntersectionObserver(([entry]) => {
      nearEnd.value = entry.isIntersecting
    }, { root: target.closest('[data-blank-zone]'), rootMargin: `0px 0px ${PREFETCH_DISTANCE}px` })
    observer.observe(target)
    cleanup(() => observer.disconnect())
  }, { flush: 'post' })

  watch([nearEnd, shownCount], ([near, shown]) => {
    if (!near || !shown || pendingCount() >= 4) return
    const target = sentinel.value
    const scroller = target?.closest('[data-blank-zone]')
    if (target && scroller && target.getBoundingClientRect().top <= scroller.getBoundingClientRect().bottom + PREFETCH_DISTANCE) {
      void load()
    }
  }, { flush: 'post' })
}
