<template>
  <!-- 设置模态：玻璃大面板，Esc / 点遮罩关闭 -->
  <div class="fixed inset-0 z-50 grid place-items-center" style="background: rgba(9,9,9,.45)" @click.self="$emit('close')">
    <div class="glass w-[520px] max-h-[80vh] overflow-y-auto p-5 space-y-5">
      <div class="flex items-center justify-between">
        <h2 class="text-sm font-medium">设置</h2>
        <button class="w-7 h-7 grid place-items-center rounded t-micro hover:bg-white/10" @click="$emit('close')">
          <XIcon class="w-3.5 h-3.5" />
        </button>
      </div>

      <section v-if="startup?.windows || startupError" class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">启动与后台</h3>
        <label v-if="startup?.loginAvailable" class="flex items-center justify-between gap-4 text-xs">
          随 Windows 登录启动
          <input type="checkbox" role="switch" :checked="startup.openAtLogin" :disabled="savingStartup"
            @change="changeStartup('openAtLogin', $event)" />
        </label>
        <label v-if="startup?.windows" class="flex items-center justify-between gap-4 text-xs">
          关闭窗口时收到托盘
          <input type="checkbox" role="switch" :checked="startup.trayResident" :disabled="savingStartup"
            @change="changeStartup('trayResident', $event)" />
        </label>
        <p v-if="startupError" role="alert" class="text-[11px] text-red-400">{{ startupError }}</p>
      </section>

      <!-- 玻璃档位 -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">玻璃面板浓度</h3>
        <div class="flex gap-2">
          <button v-for="g in presets" :key="g.v" class="flex-1 py-1.5 text-xs rounded t-micro" :class="settings.glass === g.v ? 'bg-white/15' : 'hover:bg-white/5'" @click="applyGlass(g.v)">
            {{ g.label }}
          </button>
        </div>
      </section>

      <!-- 下载质量（ADR-0022）：全局唯一，条目级不再有选档控件 -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">下载质量</h3>
        <div class="flex gap-2">
          <button
            v-for="q in qualities"
            :key="q.v"
            class="flex-1 py-1.5 text-xs rounded t-micro"
            :class="settings.downloadQuality === q.v ? 'bg-white/15' : 'hover:bg-white/5'"
            :data-quality="q.v"
            @click="settings.setDownloadQuality(q.v)"
          >
            {{ q.label }}
          </button>
        </div>
      </section>

      <!-- 减弱动效 -->
      <section class="space-y-2">
        <label class="flex items-center justify-between gap-4 text-xs">
          最低预览清晰度
          <input type="number" min="0" max="4320" step="1" data-preview-minimum
            :value="settings.previewMinimum" :disabled="savingPreviewMinimum" @change="changePreviewMinimum"
            class="glass w-24 px-2 py-1 text-right tabular-nums" />
        </label>
        <p class="text-[11px]" style="color: var(--text-muted)">按图片实际短边像素计算，低于设定值时尝试加载更清晰的版本。0 使用默认策略。</p>
        <p v-if="previewMinimumError" role="alert" class="text-[11px] text-red-400">{{ previewMinimumError }}</p>
      </section>

      <section class="flex items-center justify-between">
        <div>
          <h3 class="text-xs">减弱动效</h3>
          <p class="text-[10px]" style="color: var(--text-muted)">关闭全部过渡动画（等同系统 prefers-reduced-motion）</p>
        </div>
        <button class="w-10 h-6 rounded-full t-micro relative" :class="settings.reducedMotion ? 'bg-white/70' : 'bg-white/15'" @click="applyMotion(!settings.reducedMotion)">
          <span class="absolute top-0.5 w-5 h-5 rounded-full bg-white t-micro" :class="settings.reducedMotion ? 'left-4.5' : 'left-0.5'" />
        </button>
      </section>

      <!-- 快捷键陈列（无命令面板的可发现性兜底） -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">快捷键</h3>
        <div class="text-[11px] space-y-1" style="color: var(--text-muted)">
          <p><kbd>Enter</kbd> 搜索 · <kbd>Esc</kbd> 关闭灯箱/详情 · <kbd>←</kbd> <kbd>→</kbd> 灯箱翻页 · <kbd>+</kbd> <kbd>-</kbd> 灯箱缩放</p>
          <p><kbd>单击</kbd> 网格卡片看详情 · <kbd>双击</kbd> 进全屏灯箱</p>
        </div>
      </section>

      <!-- 代理地址 -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">代理地址（左栏各源的 🌐 开关开启时生效）</h3>
        <div class="flex gap-2 items-center">
          <input
            v-model="proxyInput"
            class="glass flex-1 px-2 py-1 text-xs bg-transparent outline-none"
            placeholder="http://127.0.0.1:7890"
            @change="settings.setProxyUrlValue(proxyInput.trim())"
          />
          <span class="text-[10px]" style="color: var(--text-muted)">默认 Clash/mihomo 混合端口</span>
        </div>
      </section>

      <!-- 保存位置（ADR-0026）：只影响新入队任务；队列非空时才提这一句 -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">保存位置</h3>
        <div class="flex gap-2 items-center">
          <p
            data-download-dir
            class="glass flex-1 min-w-0 px-2 py-1 text-xs truncate"
            :title="settings.downloadDir"
          >
            {{ settings.downloadDir || '（读取中…）' }}
          </p>
          <button data-dir-pick class="glass px-2 py-1 text-[11px] rounded t-micro hover:bg-white/10" @click="pickDir">
            更改
          </button>
          <button data-dir-reset class="px-2 py-1 text-[11px] rounded t-micro hover:bg-white/10" @click="resetDir">
            恢复默认
          </button>
        </div>
        <p v-if="dirError" class="text-[10px]" style="color: #f87171">{{ dirError }}</p>
        <p v-if="activeCount > 0" class="text-[10px]" style="color: var(--text-muted)">
          队列中还有 {{ activeCount }} 项，改保存位置只影响之后新加的任务。
        </p>
      </section>

      <!-- 别名表更新 -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">三语别名表</h3>
        <p class="text-[10px]" style="color: var(--text-muted)">
          当前内置词条 {{ aliasCount }} 条（离线）。可从 ffdkj 中英对照表（MIT）拉取增量更新。
        </p>
        <button class="glass px-2 py-1 text-[11px] rounded t-micro hover:bg-white/10" :disabled="updating" @click="updateAlias">
          {{ updating ? `更新中…（${progress}）` : '更新标签表' }}
        </button>
      </section>

      <!-- 画像 -->
      <section class="space-y-2">
        <h3 class="text-[11px]" style="color: var(--text-muted)">推荐画像</h3>
        <p class="text-[10px]" style="color: var(--text-muted)">画像仅存本地；清空后推荐恢复为冷启动状态。</p>
        <button class="glass px-2 py-1 text-[11px] rounded t-micro hover:bg-white/10" @click="clearProfile">
          清空画像
        </button>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { X as XIcon } from 'lucide-vue-next'
import { useSettingsStore } from '@/stores/settings'
import { api, type StartupSettings } from '@/lib/ipc'
import { aliasCount, mergeRemoteAliases } from '@/lib/alias'
import { decayProfile } from '@/services/recommendation'

defineEmits<{ close: [] }>()

const settings = useSettingsStore()
const startup = ref<StartupSettings>()
const startupError = ref('')
const savingStartup = ref(false)
api().startupSettings().then(value => { startup.value = value }).catch(() => {
  startupError.value = '无法读取启动与后台设置'
})

async function changeStartup(key: 'openAtLogin' | 'trayResident', event: Event) {
  const input = event.target as HTMLInputElement
  startupError.value = ''
  savingStartup.value = true
  try {
    startup.value = await api().setStartupSetting(key, input.checked)
  } catch {
    startupError.value = key === 'openAtLogin' ? 'Windows 未能更新登录启动项' : '无法保存托盘设置'
    try {
      startup.value = await api().startupSettings()
    } catch {
      startupError.value = '无法确认当前设置，请重新打开设置'
    }
  } finally {
    input.checked = startup.value?.[key] ?? false
    savingStartup.value = false
  }
}
const presets = [
  { v: 'light' as const, label: '清淡' },
  { v: 'standard' as const, label: '标准' },
  { v: 'heavy' as const, label: '浓' }
]
/** 下载质量四档（ADR-0022）：最高 = 不设上限 = 下 full_url */
const qualities = [
  { v: 'max' as const, label: '最高' },
  { v: '4k' as const, label: '4K' },
  { v: '2k' as const, label: '2K' },
  { v: '1080p' as const, label: '1080p' }
]

function applyGlass(v: 'light' | 'standard' | 'heavy') {
  settings.setGlass(v)
  document.documentElement.dataset.glass = v
}
function applyMotion(v: boolean) {
  settings.setReducedMotion(v)
  document.documentElement.dataset.reducedMotion = String(v)
}

const updating = ref(false)
const progress = ref('')
const proxyInput = ref(settings.proxyUrl)

/* ---- 保存位置（ADR-0026）---- */
const dirError = ref('')
const previewMinimumError = ref('')
const savingPreviewMinimum = ref(false)

async function changePreviewMinimum(event: Event) {
  const input = event.target as HTMLInputElement
  previewMinimumError.value = ''
  savingPreviewMinimum.value = true
  try {
    await settings.setPreviewMinimum(input.valueAsNumber)
  } catch {
    previewMinimumError.value = '最低预览清晰度保存失败'
  } finally {
    input.value = String(settings.previewMinimum)
    savingPreviewMinimum.value = false
  }
}
/** 队列里未终结的任务数：>0 时提示「只影响新任务」 */
const activeCount = ref(0)

async function refreshActiveCount() {
  try {
    const list = await api().downloads()
    activeCount.value = list.filter((t) => t.status === 'queued' || t.status === 'downloading').length
  } catch {
    activeCount.value = 0
  }
}
refreshActiveCount()

async function pickDir() {
  dirError.value = ''
  const r = await settings.pickDownloadDir()
  if (!r.ok && !r.canceled) dirError.value = r.error || '设置失败'
}
async function resetDir() {
  dirError.value = ''
  const r = await settings.resetDownloadDir()
  if (!r.ok) dirError.value = r.error || '恢复默认失败'
}

function clearProfile() {
  api().clearProfile()
  decayProfile()
}

/** 从 ffdkj 仓库拉取中英对照表增量（CSV: en,zh） */
async function updateAlias() {
  updating.value = true
  try {
    const url = 'https://raw.githubusercontent.com/ffdkj/ffdkj-Danbooru_Tag-Chinese-English-Translation-Table/main/data/tags_translate_zh-CN.csv'
    const res = await fetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    const lines = text.split('\n').slice(1, 200000) // 限流保护：最多 20 万行
    const entries: Array<{ canonical: string; aliases: string[] }> = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!line) continue
      const [en, zh] = line.split(',')
      if (en && zh) entries.push({ canonical: en.trim().toLowerCase(), aliases: [zh.trim()] })
      if (i % 20000 === 0) progress.value = `${lines.length - i}`
    }
    const added = mergeRemoteAliases(entries)
    progress.value = `+${added}`
  } catch (e) {
    progress.value = '失败：' + (e as Error).message
  } finally {
    updating.value = false
  }
}
</script>

<style scoped>
.left-4\.5 {
  left: 1.125rem;
}
</style>
