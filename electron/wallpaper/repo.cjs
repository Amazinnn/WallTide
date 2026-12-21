/* wallpaper/repo.cjs — 壁纸缓存的**唯一**解析入口（ADR-0028）
 *
 * 为什么单独一个文件：缓存目录有两处消费者 —— 主进程的轮播器与壁纸探针。
 * 与 ADR-0026 的 download-dir.cjs 同构：解析顺序固定为
 *   settings 里的 `wallpaperCacheDir` → 校验 → 通过即用；不通过回落默认。
 * 校验逻辑直接复用 download-dir.cjs 的 `validateDir()`，两处判据不分叉。
 *
 * 默认位置是下载目录的**兄弟**（userData/wallpaper-cache），而不是另立一套
 * 「数据根」概念 —— 用户当轮明确选了「保持现有下载目录，缓存作兄弟目录」。
 *
 * LRU 索引放在缓存目录内的 index.json，不进数据库：缓存是纯临时数据，
 * 删了可以重建。放目录里意味着换目录时索引自动跟着走，不会出现
 * 「库里记着某个文件、文件其实早没了」的不一致。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { validateDir, resolveDownloadDir } = require('../download-dir.cjs')

/** settings 里存壁纸缓存目录的 key */
const CACHE_SETTING_KEY = 'wallpaperCacheDir'
/** 缓存体积上限的 setting key（MB） */
const MAX_MB_SETTING_KEY = 'wallpaperCacheMaxMB'
/** 缓存保留天数的 setting key */
const MAX_AGE_SETTING_KEY = 'wallpaperCacheMaxAgeDays'

const DEFAULT_MAX_MB = 500
// 30 天太长：半年没轮到的图基本不会再需要（用户实拍后确认改成 7 天）
const DEFAULT_MAX_AGE_DAYS = 7
const INDEX_NAME = 'index.json'

/**
 * 默认缓存目录：下载目录的兄弟。
 *
 * 注意这里跟着**下载目录**走而不是硬编码 userData —— 用户把下载目录改到 D 盘时，
 * 缓存也跟到 D 盘，不会一半在 C 盘一半在 D 盘。
 */
function defaultCacheDir(db, app, getSetting) {
  const downloads = resolveDownloadDir(db, app, getSetting)
  return path.join(path.dirname(downloads), 'wallpaper-cache')
}

/**
 * 解析当前生效的缓存目录。**主进程与探针都必须走这里**，不要自己拼路径。
 *
 * @returns {string} 一定是一个可写目录（不可写时已回落到默认目录）
 */
function resolveCacheDir(db, app, getSetting) {
  const fallback = defaultCacheDir(db, app, getSetting)
  let saved = null
  try {
    const read = getSetting || require('../ipc/data.cjs').getSetting
    saved = read(db, CACHE_SETTING_KEY, null)
  } catch {
    saved = null
  }
  if (!saved) return ensureDir(fallback) ? fallback : fallback
  const v = validateDir(saved)
  if (v.ok) return v.dir
  // 自定义目录不可用 → 回落默认，绝不让「存了个坏路径」把壁纸功能整体搞死
  return fallback
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    return true
  } catch {
    return false
  }
}

/** 缓存文件名：用 post_id 的哈希，避免 source_id 里的 / : 等字符变成路径穿越 */
function cacheFileName(postId, ext) {
  const h = crypto.createHash('sha1').update(String(postId)).digest('hex').slice(0, 20)
  return `${h}.${ext}`
}

function indexPath(dir) {
  return path.join(dir, INDEX_NAME)
}

/** 读索引。损坏/缺失一律当成空索引 —— 缓存可以重建，不值得为它报错 */
function readIndex(dir) {
  try {
    const raw = fs.readFileSync(indexPath(dir), 'utf8')
    const j = JSON.parse(raw)
    if (!j || typeof j !== 'object' || typeof j.entries !== 'object' || !j.entries) {
      return { version: 1, entries: {} }
    }
    return { version: 1, entries: j.entries }
  } catch {
    return { version: 1, entries: {} }
  }
}

function writeIndex(dir, index) {
  if (!ensureDir(dir)) return false
  const tmp = path.join(dir, `.${INDEX_NAME}.tmp`)
  try {
    fs.writeFileSync(tmp, JSON.stringify(index))
    fs.renameSync(tmp, indexPath(dir))
    return true
  } catch {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* 清不掉临时文件不影响主流程 */
    }
    return false
  }
}

/** 把一条缓存记进索引（下载/合成完成后调用） */
function touch(dir, postId, file, bytes) {
  const idx = readIndex(dir)
  const now = Math.floor(Date.now() / 1000)
  const prev = idx.entries[postId]
  idx.entries[postId] = {
    file,
    bytes,
    createdAt: prev?.createdAt ?? now,
    // 刚生成/刚用到的算「用过」
    usedAt: now
  }
  writeIndex(dir, idx)
  return idx.entries[postId]
}

/** 标记「这张被轮播到了」，LRU 依据就是它 */
function markUsed(dir, postId) {
  const idx = readIndex(dir)
  const e = idx.entries[postId]
  if (!e) return false
  e.usedAt = Math.floor(Date.now() / 1000)
  writeIndex(dir, idx)
  return true
}

/**
 * 把 usedAt 归零：表示「已下载但从没上过桌面」。
 * 预取用 —— 预取 ≠ 用过。若预取也算用过，那些从没真正被轮播到的图
 * 会一直躲过 LRU 淘汰，反而把真正用过的图挤出去。
 */
function markUnused(dir, postId) {
  const idx = readIndex(dir)
  const e = idx.entries[postId]
  if (!e) return false
  e.usedAt = 0
  writeIndex(dir, idx)
  return true
}

/** 查一条缓存是否真的在盘上（索引说有但文件没了 → 不认） */
function lookup(dir, postId) {
  const idx = readIndex(dir)
  const e = idx.entries[postId]
  if (!e || !e.file) return null
  try {
    const st = fs.statSync(e.file)
    if (!st.isFile() || st.size === 0) return null
    return { ...e, bytes: st.size }
  } catch {
    return null
  }
}

/**
 * 双维度清理（ADR-0028 D9）。
 *
 * 为什么两个维度都要：
 *   - 只按总量：半年前收藏的一批图只要没超总量就一直占着，而它们很可能再也不会被播到
 *   - 只按天数：一天内塞 500 张 8K 图能瞬间吃掉几十 GB
 *
 * 依据是 `usedAt`（最近一次被轮播到），**不是文件 mtime** ——
 * 复制或备份会让 mtime 变新，但图片并没有被用到。
 *
 * @returns {{ removed: number, freedBytes: number, keptBytes: number }}
 */
function gc(dir, opts = {}) {
  const maxBytes = Math.max(0, Number(opts.maxMB ?? DEFAULT_MAX_MB)) * 1024 * 1024
  const maxAgeDays = Number(opts.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS)
  const now = Math.floor(Date.now() / 1000)
  const idx = readIndex(dir)
  const entries = Object.entries(idx.entries)
  if (!entries.length) return { removed: 0, freedBytes: 0, keptBytes: 0 }

  // 先把「索引里有、盘上没了」的条目清掉（不算删除，只是对账）
  const live = []
  let changed = false
  for (const [id, e] of entries) {
    try {
      const st = fs.statSync(e.file)
      if (!st.isFile() || st.size === 0) throw new Error('gone')
      live.push([id, { ...e, bytes: st.size }])
    } catch {
      delete idx.entries[id]
      changed = true
    }
  }

  let removed = 0
  let freedBytes = 0
  const drop = (id, e) => {
    try {
      fs.unlinkSync(e.file)
    } catch {
      /* 文件已不在就当删掉了 */
    }
    delete idx.entries[id]
    removed++
    freedBytes += e.bytes || 0
    changed = true
  }

  // ① 超龄：按 usedAt 从旧到新
  live.sort((a, b) => (a[1].usedAt || 0) - (b[1].usedAt || 0))
  if (maxAgeDays > 0) {
    const cutoff = now - maxAgeDays * 86400
    for (const [id, e] of live) {
      if ((e.usedAt || 0) >= cutoff) break // 已排序，后面的都更新
      drop(id, e)
    }
  }

  // ② 超总量：仍然从最久没用到的开始删
  let total = Object.values(idx.entries).reduce((s, e) => s + (e.bytes || 0), 0)
  if (maxBytes > 0 && total > maxBytes) {
    for (const [id, e] of live) {
      if (total <= maxBytes) break
      if (!idx.entries[id]) continue // 上一轮已经删了
      drop(id, e)
      total -= e.bytes || 0
    }
  }

  if (changed) writeIndex(dir, idx)
  const keptBytes = Object.values(idx.entries).reduce((s, e) => s + (e.bytes || 0), 0)
  return { removed, freedBytes, keptBytes }
}

/** 当前占用统计，给设置界面显示 */
function stats(dir) {
  const idx = readIndex(dir)
  const ids = Object.keys(idx.entries)
  const bytes = Object.values(idx.entries).reduce((s, e) => s + (e.bytes || 0), 0)
  return { dir, count: ids.length, bytes }
}

/** 清空缓存（界面上的「清理缓存」按钮） */
function clear(dir) {
  const idx = readIndex(dir)
  let removed = 0
  let freedBytes = 0
  for (const [id, e] of Object.entries(idx.entries)) {
    try {
      fs.unlinkSync(e.file)
    } catch {
      /* 已经不在了 */
    }
    delete idx.entries[id]
    removed++
    freedBytes += e.bytes || 0
  }
  writeIndex(dir, idx)
  return { removed, freedBytes }
}

module.exports = {
  CACHE_SETTING_KEY,
  MAX_MB_SETTING_KEY,
  MAX_AGE_SETTING_KEY,
  DEFAULT_MAX_MB,
  DEFAULT_MAX_AGE_DAYS,
  defaultCacheDir,
  resolveCacheDir,
  cacheFileName,
  readIndex,
  writeIndex,
  touch,
  markUsed,
  markUnused,
  lookup,
  gc,
  stats,
  clear
}
