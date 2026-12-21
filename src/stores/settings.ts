/** 设置 store：玻璃档位/减弱动效/默认分级/启用源/每源代理
 *
 * ADR-0016：源清单不再硬编码。`allSources` / 代理默认值全部来自后端 `sources:list`，
 * 热装载后重新拉一次；用户勾选按 id 保持。
 */
import { defineStore } from 'pinia'
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { api } from '@/lib/ipc'
import { decodePreview } from '@/lib/preview-image'
import type { QualityTarget } from '@/lib/download-plan'

export type GlassPreset = 'light' | 'standard' | 'heavy'
const FAILURE_WINDOW_MS = 120_000
const FAILURE_THRESHOLD = 3
const PAUSE_MS = 300_000

interface PausedSource {
  samples: string[]
  nextSample: number
  checking: boolean
}

function normalizePreviewMinimum(value: number) {
  return Number.isFinite(value) ? Math.round(Math.max(0, Math.min(4320, value))) : 0
}

/** 后端下发的源条目 */
export interface SourceEntry {
  id: string
  name: string
  caps: unknown
  defaultProxy: boolean
  loadError: string | null
}

export const useSettingsStore = defineStore('settings', () => {
  const glass = ref<GlassPreset>('standard')
  const reducedMotion = ref(false)
  const defaultRating = ref<'safe' | 'sketchy' | 'nsfw' | 'all'>('safe')
  /**
   * 下载质量（ADR-0022）：全局唯一的「下载档位上限」。
   * `max` = 不设上限 = 不传 variant = 下 full_url（与引入质量之前逐字节一致）。
   */
  const downloadQuality = ref<QualityTarget>('max')
  const previewMinimum = ref(0)
  /** 源清单（来自 sources:list；插件热装载后刷新） */
  const allSources = ref<SourceEntry[]>([])
  const disabledSources = ref<string[]>([])
  const manualEnabledSources = computed(() => allSources.value.map((s) => s.id).filter((id) => !disabledSources.value.includes(id)))
  const pausedSources = reactive(new Map<string, PausedSource>())
  const enabledSources = computed(() => manualEnabledSources.value.filter((id) => !pausedSources.has(id)))
  const sourceVersions = new Map<string, number>()
  const failures = new Map<string, Map<string, { at: number; url: string }>>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const retryRequests = new Map<string, AbortController>()
  const savingSources = ref(false)
  const sourceOptions = ref<Record<string, { useProxy?: boolean }>>({})
  const proxyUrl = ref('http://127.0.0.1:7890')
  /**
   * 保存位置（ADR-0026）：当前生效的下载目录绝对路径。
   * 默认值由主进程决定（userData/downloads），渲染层不拼路径 —— 只显示与切换。
   * 只影响**新入队**的任务，队列中已有任务的 target 不会被改写。
   */
  const downloadDir = ref('')
  const showSettings = ref(false)

  let sourcesLoaded: Promise<void> | undefined
  function loadSources() {
    sourcesLoaded ??= (async () => {
      const [list, saved] = await Promise.all([
        api().sourcesList(),
        api().getSetting<string[] | null>('disabledSources', null)
      ])
      if (Array.isArray(saved)) {
        disabledSources.value = saved
      } else {
        const legacy = await api().getSetting<string[] | null>('enabledSources', null)
        if (Array.isArray(legacy) && legacy.length) {
          disabledSources.value = list.map((s) => s.id).filter((id) => !legacy.includes(id))
          await api().setSetting('disabledSources', disabledSources.value)
        }
      }
      allSources.value = list
    })().catch((error) => {
      sourcesLoaded = undefined
      throw error
    })
    return sourcesLoaded
  }

  async function refreshSources() {
    await loadSources()
    allSources.value = await api().sourcesList()
  }

  async function load() {
    const [g, rm, dr, dq, pm, so, pu] = await Promise.all([
      api().getSetting<GlassPreset>('glass', 'standard'),
      api().getSetting<boolean>('reducedMotion', false),
      api().getSetting('defaultRating', 'safe'),
      api().getSetting<QualityTarget>('downloadQuality', 'max'),
      api().getSetting<number>('previewMinimum', 0),
      api().sourceOptions(),
      api().proxyUrl(),
      loadSources()
    ])
    glass.value = g || 'standard'
    reducedMotion.value = !!rm
    defaultRating.value = (dr as typeof defaultRating.value) || 'safe'
    downloadQuality.value = dq === '4k' || dq === '2k' || dq === '1080p' ? dq : 'max'
    previewMinimum.value = normalizePreviewMinimum(pm)
    sourceOptions.value = so || {}
    if (pu) proxyUrl.value = pu
    // 当前生效的下载目录由主进程解析（可能已回落默认），渲染层不自己推
    try {
      downloadDir.value = await api().downloadDir()
    } catch {
      downloadDir.value = ''
    }
    // 跟随系统减弱动效
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) reducedMotion.value = true
  }

  function isProxyOn(id: string): boolean {
    const v = sourceOptions.value[id]?.useProxy
    if (v !== undefined) return !!v
    // 默认值来自插件清单的 defaultProxy（核心不再持有 OVERSEAS_DEFAULT 表）
    return !!allSources.value.find((s) => s.id === id)?.defaultProxy
  }

  async function toggleSourceProxy(id: string) {
    const on = !isProxyOn(id)
    await api().setSourceProxy(id, on)
    sourceOptions.value = { ...sourceOptions.value, [id]: { ...(sourceOptions.value[id] || {}), useProxy: on } }
  }

  async function setProxyUrlValue(u: string) {
    await api().setProxyUrl(u)
    proxyUrl.value = u
  }

  async function setGlass(v: GlassPreset) {
    glass.value = v
    await api().setSetting('glass', v)
  }
  async function setReducedMotion(v: boolean) {
    reducedMotion.value = v
    await api().setSetting('reducedMotion', v)
  }
  async function setDefaultRating(v: typeof defaultRating.value) {
    defaultRating.value = v
    await api().setSetting('defaultRating', v)
  }
  async function setDownloadQuality(v: QualityTarget) {
    downloadQuality.value = v
    await api().setSetting('downloadQuality', v)
  }
  async function setPreviewMinimum(value: number) {
    const minimum = normalizePreviewMinimum(value)
    await api().setSetting('previewMinimum', minimum)
    previewMinimum.value = minimum
  }

  /**
   * 弹系统目录选择框并设置保存位置（ADR-0026）。
   * 返回可读失败原因（调用方决定怎么显示）；取消不算失败。
   */
  async function pickDownloadDir(): Promise<{ ok: boolean; error?: string; canceled?: boolean }> {
    const r = await api().downloadPickDir()
    if (r.ok && r.dir) downloadDir.value = r.dir
    return r
  }

  /** 恢复默认保存位置（主进程的默认值，不在这里拼） */
  async function resetDownloadDir(): Promise<{ ok: boolean; error?: string }> {
    const r = await api().downloadSetDir(null)
    if (r.ok && r.dir) downloadDir.value = r.dir
    return r
  }

  /**
   * 该源清单是否声明了「提供真分档」（ADR-0016 的 `caps.hasVariants`，随 `sources:list` 下发）。
   * 只用于判断「值不值得为这条多拉一次详情补档位」（ADR-0022）——
   * 无分档的 18 个源永远补不出档，不该为它们白跑一次请求。
   */
  function sourceHasVariants(id: string): boolean {
    const caps = allSources.value.find((s) => s.id === id)?.caps as { hasVariants?: boolean } | undefined
    return !!caps?.hasVariants
  }
  function sourceUsesSession(id: string): boolean {
    const caps = allSources.value.find((s) => s.id === id)?.caps as { sessionAsset?: boolean } | undefined
    return !!caps?.sessionAsset
  }
  function sourceUsesHostedPreview(id: string): boolean {
    const caps = allSources.value.find((s) => s.id === id)?.caps as { hostedPreview?: boolean } | undefined
    return !!caps?.hostedPreview
  }

  function currentSourceVersions(sources = enabledSources.value) {
    return new Map(sources.map((id) => [id, sourceVersions.get(id) ?? 0]))
  }

  function isCurrentSource(id: string, versions: ReadonlyMap<string, number>) {
    return enabledSources.value.includes(id) && versions.get(id) === (sourceVersions.get(id) ?? 0)
  }

  function recordPreviewResult(source: string, postId: string, url: string, failed: boolean) {
    if (!url || !enabledSources.value.includes(source)) return
    if (!failed) {
      failures.delete(source)
      return
    }

    const now = Date.now()
    const recent = failures.get(source) ?? new Map<string, { at: number; url: string }>()
    for (const [id, result] of recent) {
      if (now - result.at > FAILURE_WINDOW_MS) recent.delete(id)
    }
    if (!recent.has(postId)) recent.set(postId, { at: now, url })
    if (recent.size < FAILURE_THRESHOLD) {
      failures.set(source, recent)
      return
    }

    failures.delete(source)
    sourceVersions.set(source, (sourceVersions.get(source) ?? 0) + 1)
    pausedSources.set(source, { samples: [...new Set([...recent.values()].map((sample) => sample.url))], nextSample: 0, checking: false })
    scheduleSourceRetry(source)
  }

  function scheduleSourceRetry(id: string) {
    clearTimeout(retryTimers.get(id))
    retryTimers.set(id, setTimeout(() => { void retrySource(id) }, PAUSE_MS))
  }

  async function retrySource(id: string) {
    const pause = pausedSources.get(id)
    if (!pause || pause.checking || !manualEnabledSources.value.includes(id)) return
    clearTimeout(retryTimers.get(id))
    retryTimers.delete(id)
    const request = new AbortController()
    retryRequests.set(id, request)
    pause.checking = true
    const address = pause.samples[pause.nextSample]
    pause.nextSample = (pause.nextSample + 1) % pause.samples.length
    let recovered = false
    try {
      recovered = await decodePreview(id, address, sourceUsesHostedPreview(id), request.signal).catch(() => false)
    } finally {
      if (retryRequests.get(id) === request) {
        retryRequests.delete(id)
        if (recovered) pausedSources.delete(id)
        else {
          pause.checking = false
          scheduleSourceRetry(id)
        }
      }
    }
  }

  watch(manualEnabledSources, (enabled, previous) => {
    for (const id of previous) {
      if (enabled.includes(id)) continue
      sourceVersions.set(id, (sourceVersions.get(id) ?? 0) + 1)
      clearTimeout(retryTimers.get(id))
      retryTimers.delete(id)
      retryRequests.get(id)?.abort()
      retryRequests.delete(id)
      failures.delete(id)
      pausedSources.delete(id)
    }
  }, { flush: 'sync' })

  onScopeDispose(() => {
    for (const timer of retryTimers.values()) clearTimeout(timer)
    for (const request of retryRequests.values()) request.abort()
    retryTimers.clear()
    retryRequests.clear()
  })

  async function toggleSource(id: string) {
    if (savingSources.value || !allSources.value.some((s) => s.id === id)) return
    const disabled = new Set(disabledSources.value)
    if (!disabled.delete(id)) {
      if (manualEnabledSources.value.length <= 1) return
      disabled.add(id)
    }
    savingSources.value = true
    try {
      const next = [...disabled]
      await api().setSetting('disabledSources', next)
      disabledSources.value = next
    } finally {
      savingSources.value = false
    }
  }
  return {
    glass, reducedMotion, defaultRating, downloadQuality, allSources, enabledSources, sourceOptions, proxyUrl, showSettings,
    downloadDir, previewMinimum, setPreviewMinimum,
    load, loadSources, refreshSources, savingSources, setGlass, setReducedMotion, setDefaultRating, setDownloadQuality, toggleSource,
    pickDownloadDir, resetDownloadDir,
    isProxyOn, toggleSourceProxy, setProxyUrlValue, sourceHasVariants, sourceUsesSession, sourceUsesHostedPreview,
    manualEnabledSources, pausedSources, currentSourceVersions, isCurrentSource, recordPreviewResult, retrySource
  }
})
