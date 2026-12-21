import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { useSettingsStore } from '@/stores/settings'
import { openHostedPreview, PreviewDeferred } from './preview-image'
import type { NormalizedPost } from '@/types'

export function usePreviewQuality(
  post: () => NormalizedPost | null,
  baseUrl: Readonly<Ref<string | null>>,
  options: { active?: () => boolean; allowHostedUpgrade?: boolean; allowUpgrade?: boolean } = {}
) {
  const settings = useSettingsStore()
  const source = computed(() => post()?.source ?? '')
  const key = computed(() => `${post()?.source}:${post()?.source_id}:${baseUrl.value ?? ''}`)
  const hosted = computed(() => settings.sourceUsesHostedPreview(source.value))
  const active = computed(() => options.active?.() ?? true)
  const measured = shallowRef<{ key: string; shortEdge: number }>()
  const upgrading = ref(false)
  const upgrade = shallowRef<{ address: string; url: string } | null>(null)
  const hostedUrl = ref<string | null>(null)
  const fetchFailed = ref<'failed' | 'deferred' | null>(null)
  const attempts = ref(0)
  const resolvedBase = computed(() => hosted.value ? hostedUrl.value : baseUrl.value)
  const url = computed(() => upgrade.value?.url || resolvedBase.value)
  const address = computed(() => upgrade.value?.address || baseUrl.value)

  watch([key, hosted, active, attempts], async (_current, _old, cleanup) => {
    fetchFailed.value = null
    hostedUrl.value = null
    if (!active.value || !hosted.value || !baseUrl.value) return
    const preview = openHostedPreview(source.value, baseUrl.value)
    let canceled = false
    cleanup(() => { canceled = true; preview.release() })
    try {
      const resolved = await preview.ready
      if (!canceled) hostedUrl.value = resolved
    } catch (error) {
      if (!canceled) fetchFailed.value = error instanceof PreviewDeferred ? 'deferred' : 'failed'
    }
  }, { immediate: true, flush: 'sync' })

  watch(key, () => { upgrade.value = null }, { flush: 'sync' })
  watch([key, measured, () => settings.previewMinimum, post, hosted, active], async ([imageKey, size, minimum, picture], _old, cleanup) => {
    upgrade.value = null
    if (options.allowUpgrade === false || !picture || !size || size.key !== imageKey || size.shortEdge >= minimum || !active.value) return
    if (hosted.value && options.allowHostedUpgrade === false) return

    const { detail_preview_url, variants = [], full_url } = picture
    const edge = (item: { width: number; height: number }) => Math.min(item.width, item.height)
    const larger = variants.filter((item) => edge(item) > size.shortEdge).sort((a, b) => edge(a) - edge(b))
    const ranked = [...larger.filter((item) => edge(item) >= minimum), ...larger.filter((item) => edge(item) < minimum).reverse()]
    const candidates = new Set([detail_preview_url, ...ranked.map((item) => item.url)])
    if (!picture.is_video && picture.asset_kind !== 'preview_only' && !picture.needs_session && !settings.sourceUsesSession(picture.source)) {
      candidates.add(full_url)
    }
    candidates.delete(baseUrl.value)
    candidates.delete(null)
    candidates.delete(undefined)
    if (!candidates.size) return
    upgrading.value = true

    let current: HTMLImageElement | undefined
    let currentPreview: ReturnType<typeof openHostedPreview> | undefined
    let bestPreview: typeof currentPreview
    let canceled = false
    cleanup(() => {
      canceled = true
      upgrading.value = false
      current?.removeAttribute('src')
      currentPreview?.release()
      bestPreview?.release()
    })
    let best = size.shortEdge
    let bestImage: { address: string; url: string } | null = null
    for (const candidate of candidates) {
      if (!candidate) continue
      const image = current = new Image()
      currentPreview = hosted.value ? openHostedPreview(picture.source, candidate) : undefined
      try {
        const src = currentPreview ? await currentPreview.ready : candidate
        if (canceled) return
        image.src = src
        await image.decode()
      } catch {
        currentPreview?.release()
        currentPreview = undefined
        if (canceled) return
        continue
      }
      if (canceled) return
      const shortEdge = Math.min(image.naturalWidth, image.naturalHeight)
      if (shortEdge > best) {
        best = shortEdge
        bestPreview?.release()
        bestPreview = currentPreview
        currentPreview = undefined
        bestImage = { address: candidate, url: image.src }
      }
      currentPreview?.release()
      currentPreview = undefined
      if (best >= minimum) break
    }
    current = undefined
    upgrade.value = bestImage
    upgrading.value = false
  })

  function measure(target: Event | HTMLImageElement) {
    const image = target instanceof HTMLImageElement ? target : target.currentTarget as HTMLImageElement
    if (image.getAttribute('src') !== resolvedBase.value) return
    const shortEdge = Math.min(image.naturalWidth, image.naturalHeight)
    if (!shortEdge || (measured.value?.key === key.value && measured.value.shortEdge === shortEdge)) return
    measured.value = { key: key.value, shortEdge }
  }

  function restoreBase() {
    if (!upgrade.value) return false
    upgrade.value = null
    return true
  }

  return { url, address, fetchFailed, measure, restoreBase, upgrading, retry: () => { attempts.value++ } }
}
