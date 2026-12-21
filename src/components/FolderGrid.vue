<template>
  <!-- 收藏夹卡片网格（ADR-0027）：先选夹，再进夹看条目。
       本组件不自建滚动容器 —— 唯一滚动容器在 CenterStage（ADR-0024）。 -->
  <div data-folder-grid class="px-4 py-3">
    <div class="flex items-center justify-between mb-3">
      <span class="text-[11px]" style="color: var(--text-muted)">
        共 {{ app.folders.length }} 个收藏夹
      </span>
      <button
        data-folder-action="create"
        class="glass px-2.5 py-1 text-[11px] t-micro hover:bg-white/10 flex items-center gap-1"
        @click="startCreate"
      >
        <FolderPlus :size="12" aria-hidden="true" />
        新建收藏夹
      </button>
    </div>

    <div
      class="grid gap-3"
      style="grid-template-columns: repeat(auto-fill, minmax(168px, 1fr))"
    >
      <article
        v-for="(f, i) in app.folders"
        :key="f.name"
        :data-folder-card="f.name"
        class="glass rounded-lg overflow-hidden t-micro cursor-pointer group relative"
        :class="[
          dragIndex === i ? 'opacity-40' : 'hover:bg-white/10',
          dragOverIndex === i && dragIndex !== i ? 'ring-1 ring-white/40' : ''
        ]"
        draggable="true"
        @dragstart="onDragStart(i, $event)"
        @dragover.prevent="dragOverIndex = i"
        @dragleave="onDragLeave(i)"
        @drop.prevent="onDrop(i)"
        @dragend="onDragEnd"
        @click="app.openFolder(f.name)"
        @dblclick.stop="startRename(f.name)"
      >
        <!-- 封面：空夹给占位框，绝不显示破图 -->
        <div class="relative aspect-[4/3] overflow-hidden" style="background: var(--panel)">
          <img
            v-if="f.cover"
            :src="f.cover"
            referrerpolicy="no-referrer"
            alt=""
            loading="lazy"
            class="w-full h-full object-cover"
            @error="($event.target as HTMLImageElement).style.visibility = 'hidden'"
          />
          <div
            v-else
            class="w-full h-full grid place-items-center"
            style="color: var(--text-muted)"
          >
            <FolderOpen :size="22" aria-hidden="true" />
          </div>
          <!-- 条目数徽标 -->
          <span
            class="absolute right-1.5 top-1.5 px-1.5 py-0.5 rounded text-[10px]"
            style="background: rgba(0, 0, 0, 0.55); color: #fff"
          >
            {{ f.count }}
          </span>
        </div>

        <div class="px-2 py-1.5 flex items-center gap-1">
          <span class="text-[11px] truncate flex-1" :title="f.name">{{ f.name }}</span>
          <!-- 悬停才出的操作，避免静态界面干扰 -->
          <span class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 t-micro">
            <button
              data-folder-action="rename"
              class="p-0.5 rounded hover:bg-white/15"
              title="重命名"
              @click.stop="startRename(f.name)"
            >
              <Pencil :size="11" aria-hidden="true" />
            </button>
            <button
              data-folder-action="delete"
              class="p-0.5 rounded hover:bg-white/15"
              title="删除"
              @click.stop="startDelete(f.name)"
            >
              <Trash2 :size="11" aria-hidden="true" />
            </button>
          </span>
        </div>
      </article>
    </div>

    <p v-if="!app.folders.length" class="text-[11px] py-6 text-center" style="color: var(--text-muted)">
      还没有收藏夹，点右上角新建
    </p>

    <!-- 新建 / 重命名：内联轻量弹层，不用系统对话框 -->
    <div
      v-if="dialog === 'create' || dialog === 'rename'"
      class="fixed inset-0 z-50 grid place-items-center"
      style="background: rgba(9, 9, 11, 0.72)"
      @click.self="closeDialog"
    >
      <div class="glass rounded-xl p-4 w-72" @click.stop>
        <p class="text-xs mb-2.5">{{ dialog === 'create' ? '新建收藏夹' : `重命名「${target}」` }}</p>
        <input
          ref="nameInput"
          v-model="draft"
          data-folder-input
          class="w-full px-2 py-1.5 rounded text-xs outline-none"
          style="background: rgba(255, 255, 255, 0.06); border: 1px solid var(--panel-border); color: var(--text)"
          placeholder="收藏夹名称"
          @keydown.enter="submitName"
          @keydown.esc="closeDialog"
        />
        <p v-if="hint" class="text-[10px] mt-1.5" style="color: #f87171">{{ hint }}</p>
        <div class="flex justify-end gap-1.5 mt-3">
          <button class="px-2.5 py-1 text-[11px] rounded t-micro hover:bg-white/10" @click="closeDialog">
            取消
          </button>
          <button
            data-folder-action="submit-name"
            class="px-2.5 py-1 text-[11px] rounded t-micro bg-white/15 hover:bg-white/25"
            @click="submitName"
          >
            确定
          </button>
        </div>
      </div>
    </div>

    <!-- 删除：必须让用户选条目去向（spec: 不得在用户未表态时删任何条目） -->
    <div
      v-if="dialog === 'delete'"
      class="fixed inset-0 z-50 grid place-items-center"
      style="background: rgba(9, 9, 11, 0.72)"
      @click.self="closeDialog"
    >
      <div class="glass rounded-xl p-4 w-80" @click.stop>
        <p class="text-xs mb-1">
          删除收藏夹「{{ target }}」？
        </p>
        <p class="text-[11px] mb-3" style="color: var(--text-muted)">
          这夹里有 {{ targetCount }} 张图。请选择它们的去向：
        </p>
        <div class="space-y-1.5">
          <label
            v-for="opt in deleteOptions"
            :key="opt.value"
            class="flex items-start gap-2 px-2 py-1.5 rounded cursor-pointer t-micro"
            :class="deleteMode === opt.value ? 'bg-white/12' : 'hover:bg-white/5'"
            :data-folder-delete-mode="opt.value"
          >
            <input v-model="deleteMode" type="radio" :value="opt.value" class="mt-0.5" />
            <span class="flex-1">
              <span class="text-[11px] block">{{ opt.label }}</span>
              <span class="text-[10px] block" style="color: var(--text-muted)">{{ opt.desc }}</span>
            </span>
          </label>
        </div>
        <div class="flex justify-end gap-1.5 mt-3">
          <button class="px-2.5 py-1 text-[11px] rounded t-micro hover:bg-white/10" @click="closeDialog">
            取消
          </button>
          <button
            data-folder-action="confirm-delete"
            class="px-2.5 py-1 text-[11px] rounded t-micro"
            style="background: rgba(220, 38, 38, 0.75); color: #fff"
            @click="confirmDelete"
          >
            删除
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick } from 'vue'
import { FolderPlus, FolderOpen, Pencil, Trash2 } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'

const app = useAppStore()

type DialogKind = 'create' | 'rename' | 'delete' | null
const dialog = ref<DialogKind>(null)
const draft = ref('')
const hint = ref('')
const target = ref('')
const nameInput = ref<HTMLInputElement | null>(null)
const deleteMode = ref<'move-to-default' | 'delete-all'>('move-to-default')

const targetCount = computed(
  () => app.folders.find((f) => f.name === target.value)?.count ?? 0
)
const deleteOptions = [
  {
    value: 'move-to-default' as const,
    label: '移到默认收藏夹',
    desc: '一张都不丢，条目搬去「默认收藏夹」'
  },
  {
    value: 'delete-all' as const,
    label: '一并删除',
    desc: '连同这夹里的图一起从收藏中移除（磁盘文件不受影响）'
  }
]

// ---- 拖拽排序（HTML5 DnD，不引依赖）----
const dragIndex = ref<number | null>(null)
const dragOverIndex = ref<number | null>(null)

function onDragStart(i: number, e: DragEvent) {
  dragIndex.value = i
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    // Firefox 必须 setData 才会真正开始拖拽
    e.dataTransfer.setData('text/plain', String(i))
  }
}
function onDragLeave(i: number) {
  if (dragOverIndex.value === i) dragOverIndex.value = null
}
function onDragEnd() {
  dragIndex.value = null
  dragOverIndex.value = null
}
async function onDrop(i: number) {
  const from = dragIndex.value
  onDragEnd()
  if (from === null || from === i) return
  const names = app.folders.map((f) => f.name)
  const [moved] = names.splice(from, 1)
  names.splice(i, 0, moved)
  await app.reorderFolders(names)
}

// ---- 新建 / 重命名 ----
async function startCreate() {
  dialog.value = 'create'
  draft.value = ''
  hint.value = ''
  await nextTick()
  nameInput.value?.focus()
}
async function startRename(name: string) {
  dialog.value = 'rename'
  target.value = name
  draft.value = name
  hint.value = ''
  await nextTick()
  nameInput.value?.focus()
  nameInput.value?.select()
}
async function submitName() {
  const name = draft.value.trim()
  if (!name) {
    hint.value = '名称不能为空'
    return
  }
  if (dialog.value === 'create') {
    const r = await app.createFolder(name)
    if (!r.ok) {
      hint.value = r.error || '创建失败'
      return
    }
  } else if (dialog.value === 'rename') {
    if (name !== target.value) {
      const r = await app.renameFolder(target.value, name)
      if (!r.ok) {
        hint.value = r.error || '重命名失败'
        return
      }
    }
  }
  closeDialog()
}

// ---- 删除 ----
function startDelete(name: string) {
  dialog.value = 'delete'
  target.value = name
  // 默认「移到默认收藏夹」更安全，但用户必须点确认才会执行
  deleteMode.value = 'move-to-default'
}
async function confirmDelete() {
  await app.deleteFolder(target.value, deleteMode.value)
  closeDialog()
}

function closeDialog() {
  dialog.value = null
  hint.value = ''
  target.value = ''
}
</script>
