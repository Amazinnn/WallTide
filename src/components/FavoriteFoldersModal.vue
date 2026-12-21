<template>
  <dialog ref="dialog" data-favorite-dialog aria-labelledby="favorite-folders-heading"
    class="w-[520px] max-w-[calc(100%-2rem)] max-h-[80vh] rounded-lg bg-transparent p-0 text-inherit"
    @cancel.prevent="close" @click.self="close">
    <section class="glass flex max-h-[80vh] flex-col gap-4 p-5" :aria-busy="saving">
      <h2 id="favorite-folders-heading" class="text-sm font-medium">选择收藏夹</h2>
      <p v-if="loading" role="status" class="text-xs">正在读取收藏夹…</p>
      <fieldset v-else-if="folders.length" :disabled="saving" class="min-h-0 space-y-1 overflow-y-auto">
        <legend class="sr-only">此图片所属的收藏夹</legend>
        <label v-for="folder in folders" :key="folder"
          class="flex cursor-pointer items-center gap-3 rounded px-2 py-2 text-xs hover:bg-white/10">
          <input v-model="selected" type="checkbox" :value="folder" class="accent-white" />
          <span class="break-all">{{ folder }}</span>
        </label>
      </fieldset>
      <p v-if="error" role="alert" class="text-xs text-amber-300">{{ error }}</p>
      <div class="flex justify-end gap-2">
        <button autofocus type="button" data-favorite-cancel :disabled="saving"
          class="glass rounded px-3 py-1.5 text-xs hover:bg-white/10 disabled:opacity-50" @click="close">取消</button>
        <button v-if="!loading && !folders.length" type="button"
          class="glass rounded px-3 py-1.5 text-xs hover:bg-white/10" @click="load">重试</button>
        <button v-else type="button" data-favorite-confirm :disabled="loading || saving || (!selected.length && !hadFavorites)"
          class="rounded bg-white/15 px-3 py-1.5 text-xs hover:bg-white/25 disabled:opacity-50" @click="save">
          {{ saving ? '正在保存…' : hadFavorites && !selected.length ? '取消收藏' : '放入' }}
        </button>
      </div>
    </section>
  </dialog>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import { api } from '@/lib/ipc'
import { useAppStore } from '@/stores/app'
import type { NormalizedPost } from '@/types'

const props = defineProps<{ post: NormalizedPost }>()
const emit = defineEmits<{ close: [] }>()
const app = useAppStore()
const dialog = ref<HTMLDialogElement | null>(null)
const folders = ref<string[]>([])
const selected = ref<string[]>([])
const hadFavorites = ref(false)
const loading = ref(true)
const saving = ref(false)
const error = ref('')
let opener: HTMLElement | null = null

async function load() {
  loading.value = true
  error.value = ''
  try {
    const result = await api().favoriteFolders(app.postId(props.post))
    folders.value = result.folders
    selected.value = result.selected
    hadFavorites.value = result.selected.length > 0
  } catch {
    error.value = '读取收藏夹失败，请重试'
  } finally {
    loading.value = false
  }
}

async function close() {
  if (saving.value || !dialog.value?.open) return
  dialog.value.close()
  emit('close')
  await nextTick()
  const target = opener?.isConnected ? opener : document.querySelector<HTMLElement>('main input')
  target?.focus({ preventScroll: true })
}

async function save() {
  if (loading.value || saving.value || (!selected.value.length && !hadFavorites.value)) return
  saving.value = true
  error.value = ''
  try {
    const result = await app.saveFavoriteFolders(props.post, [...selected.value])
    if (!result.ok) {
      error.value = result.error || '保存收藏失败，请重试'
      return
    }
    saving.value = false
    await close()
  } catch {
    error.value = '保存收藏失败，请重试'
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  dialog.value?.showModal()
  void load()
})
</script>

<style scoped>
dialog::backdrop {
  background: rgba(9, 9, 9, 0.45);
}
</style>
