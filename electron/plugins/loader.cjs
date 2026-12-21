/* plugins/loader.cjs — 插件发现、校验、加载、热装载
 *
 * 设计见 openspec/changes/add-plugin-source-system/design.md D6/D7。
 *
 * 纪律：
 *  · manifest 是唯一真相：超时预算 / 默认代理 / 最小间隔 / 能力边界 / 会话开关全在清单里。
 *    本文件与宿主核心 MUST NOT 出现任何源名（ADR-0016）。
 *  · 校验一次列全部问题，不是遇到第一个就停 —— 改三轮才能装好是浪费。
 *  · 加载失败的插件仍进 sources 列表并带 loadError：否则「装了为什么没生效」没有输出面。
 *  · 进程内加载 + 调用级隔离（宿主的 withTimeout + try/catch 兜住），不用 worker_threads
 *    （host 对象不可跨线程序列化）。
 *
 * ponytail: fs.watch 的 recursive 在 Windows 上够用；若某天失效，退化成「只 watch 目录本身
 *  + 启动时全扫」，不要在这里写轮询。
 */
const fs = require('node:fs')
const path = require('node:path')

const CONTRACT_VERSION = 1
const REQUIRED_METHODS = ['search', 'detail', 'authorWorks']
const OPTIONAL_METHODS = ['detailFromPage']
const PAGING = ['page', 'offset', 'none']
const ASSET_KIND = ['original', 'preview_only']
const ID_RE = /^[a-z0-9-]+$/
const REQUIRED_FIELDS = ['contractVersion', 'id', 'name', 'entry', 'minIntervalMs', 'timeoutMs', 'defaultProxy', 'assetKind']

/** 校验一份 manifest（不 require entry）。返回问题数组，空数组 = 合法。 */
function validateManifest(m, dirName) {
  const errs = []
  if (!m || typeof m !== 'object') return ['manifest 不是对象']

  for (const f of REQUIRED_FIELDS) {
    if (m[f] === undefined) errs.push(`缺必填字段 ${f}`)
  }
  if (m.contractVersion !== undefined && m.contractVersion !== CONTRACT_VERSION) {
    errs.push(`契约版本不符（清单 ${m.contractVersion}，宿主只认识 ${CONTRACT_VERSION}）`)
  }
  if (m.id !== undefined && !ID_RE.test(String(m.id))) {
    errs.push(`id 非法（${m.id}，只允许 a-z 0-9 -）`)
  }
  if (m.id !== undefined && dirName && m.id !== dirName) {
    errs.push(`id 与目录名不一致（清单 ${m.id}，目录 ${dirName}）`)
  }
  if (m.minIntervalMs !== undefined && !(Number(m.minIntervalMs) >= 0)) errs.push('minIntervalMs 必须是 ≥0 的数字')
  if (m.timeoutMs !== undefined && !(Number(m.timeoutMs) > 0)) errs.push('timeoutMs 必须是正数')
  if (m.defaultProxy !== undefined && typeof m.defaultProxy !== 'boolean') errs.push('defaultProxy 必须是布尔')
  if (m.assetKind !== undefined && !ASSET_KIND.includes(m.assetKind)) {
    errs.push(`assetKind 只能是 ${ASSET_KIND.join(' / ')}`)
  }
  if (m.paging !== undefined && !PAGING.includes(m.paging)) {
    errs.push(`paging 只能是 ${PAGING.join(' / ')}`)
  }
  if (m.entry !== undefined && !/^[\w./-]+$/.test(String(m.entry))) errs.push('entry 路径非法')
  if (m.previewHosts !== undefined && (!Array.isArray(m.previewHosts) ||
    !m.previewHosts.length || m.previewHosts.some((host) =>
      typeof host !== 'string' || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host)))) {
    errs.push('previewHosts 必须是小写域名列表')
  }
  if ((m.sessionPage || m.sessionAsset) && !m.sessionHome) {
    errs.push('声明了 sessionPage/sessionAsset 时必须给 sessionHome（会话预热目标）')
  }
  return errs
}

/** 校验入口导出。 */
function validateEntry(mod) {
  const errs = []
  if (!mod || typeof mod !== 'object') return ['入口脚本没有导出对象']
  for (const f of REQUIRED_METHODS) {
    if (typeof mod[f] !== 'function') errs.push(`缺方法 ${f}`)
  }
  for (const f of OPTIONAL_METHODS) {
    if (mod[f] !== undefined && typeof mod[f] !== 'function') errs.push(`可选方法 ${f} 必须是函数`)
  }
  return errs
}

/** manifest → registry 项（与旧 initRegistry 的 bound 形状保持一致，减少下游改动）
 *
 * 行为函数的签名是 registry 内部的 (query, host) / (id, host)；
 * `{ query, host }` 的对象包装在 bind 里完成，插件入口看到的是契约里的形状。
 */
function bind(manifest, mod, dirPath, makeHost) {
  const meta = {
    id: manifest.id,
    sessionPage: !!manifest.sessionPage,
    sessionAsset: !!manifest.sessionAsset,
    sessionHome: manifest.sessionHome || null
  }
  // 每个源一个 host 实例：host 内部只做「带 source 的转发」，无状态，可复用
  const host = makeHost(meta)

  return {
    id: manifest.id,
    name: manifest.name,
    dir: dirPath,
    manifest,
    needsReferer: !!manifest.needsReferer,
    refererOrigin: manifest.refererOrigin || null,
    previewHosts: manifest.previewHosts || [],
    minIntervalMs: manifest.minIntervalMs,
    timeoutMs: manifest.timeoutMs,
    defaultProxy: !!manifest.defaultProxy,
    baseUrl: manifest.baseUrl || null,
    supportsTagSearch: manifest.supportsTagSearch !== false,
    supportsPaging: (manifest.paging || 'page') !== 'none',
    paging: manifest.paging || 'page',
    maxItems: typeof manifest.maxItems === 'number' ? manifest.maxItems : null,
    hasVariants: !!manifest.hasVariants,
    assetKind: manifest.assetKind,
    assetExt: manifest.assetExt || null,
    sessionPage: meta.sessionPage,
    sessionAsset: meta.sessionAsset,
    sessionHome: meta.sessionHome,
    probeUnsupported: !!manifest.probeUnsupported,
    supportsAuthor: typeof mod.authorWorks === 'function',
    // `.call(mod, …)` 保留 Adaptor 的 this 语义：迁移过来的 19 个 entry 里
    // `this.id` / `this.buildQuery` / `this.refererOrigin` 共 90 处，零手改（ponytail）
    detailFromPage: typeof mod.detailFromPage === 'function' ? (url) => mod.detailFromPage.call(mod, url, host) : null,
    search: (query) => mod.search.call(mod, query, host),
    detail: (id) => mod.detail.call(mod, id, host),
    authorWorks: typeof mod.authorWorks === 'function' ? (author, page) => mod.authorWorks.call(mod, author, page, host) : null
  }
}

/** 清掉某个插件目录下的所有 require 缓存（目录内共享文件也算） */
function clearCache(dirPath) {
  const resolved = path.resolve(dirPath)
  for (const key of Object.keys(require.cache)) {
    if (path.resolve(key).startsWith(resolved + path.sep)) delete require.cache[key]
    else if (path.resolve(key) === path.join(resolved, 'entry.cjs')) delete require.cache[key]
  }
}

class PluginLoader {
  constructor({ builtinDir, userDir }) {
    this.builtinDir = builtinDir
    this.userDir = userDir
    this.entries = new Map() // id -> { manifest, mod, dir, loadError }
    this.watchers = []
    this.reloadTimer = null
    this.onReload = null
  }

  /** 扫描两个目录。builtin 先、user 后；同 id 的 user 被拒绝。 */
  scan() {
    const found = []
    const dirs = [
      { root: this.builtinDir, builtin: true },
      { root: this.userDir, builtin: false }
    ]
    for (const { root, builtin } of dirs) {
      if (!root || !fs.existsSync(root)) continue
      for (const name of fs.readdirSync(root)) {
        if (name.startsWith('_') || name.startsWith('.')) continue // _shared / 隐藏目录
        const dir = path.join(root, name)
        let stat
        try { stat = fs.statSync(dir) } catch { continue }
        if (!stat.isDirectory()) continue
        found.push({ id: name, dir, builtin })
      }
    }
    return found
  }

  /** 加载单个插件目录。返回 entry 记录（含 loadError）。 */
  loadOne({ id, dir }) {
    const manifestPath = path.join(dir, 'manifest.json')
    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch (e) {
      return { id, dir, manifest: null, mod: null, loadError: `manifest.json 读不到或不是合法 JSON：${e.message}` }
    }

    const errs = validateManifest(manifest, id)
    if (errs.length) return { id, dir, manifest, mod: null, loadError: errs.join('；') }

    let mod
    try {
      clearCache(dir) // 每次加载都是新实例，避免热重载拿到旧闭包
      mod = require(path.join(dir, manifest.entry || 'entry.cjs'))
    } catch (e) {
      return { id, dir, manifest, mod: null, loadError: `入口脚本加载失败：${(e && e.message) || e}` }
    }

    const entryErrs = validateEntry(mod)
    if (entryErrs.length) return { id, dir, manifest, mod: null, loadError: entryErrs.join('；') }

    return { id, dir, manifest, mod, loadError: null }
  }

  /** 全量加载。返回 { [id]: bound }，外加 loadErrors。 */
  loadAll() {
    const records = []
    const seen = new Map() // id -> 'builtin' | 'user'
    for (const item of this.scan()) {
      if (seen.has(item.id)) {
        records.push({
          id: item.id, dir: item.dir, manifest: null, mod: null,
          loadError: `id 冲突：${item.builtin ? '内置' : '用户'}插件与已加载的${seen.get(item.id)}插件同名，已拒绝`
        })
        continue
      }
      seen.set(item.id, item.builtin ? '内置' : '用户')
      records.push(this.loadOne(item))
    }
    this.entries = new Map(records.map((r) => [r.id, r]))
    return records
  }

  /** 全量加载 → registry Map（供 searchSources 等直接使用）。加载失败的进 this.errors。 */
  loadRegistry(makeHost) {
    const records = this.loadAll()
    this.errors = records.filter((r) => r.loadError).map((r) => ({ id: r.id, error: r.loadError }))
    const map = new Map()
    for (const r of records) {
      if (r.loadError) continue
      map.set(r.id, bind(r.manifest, r.mod, r.dir, makeHost))
    }
    return map
  }

  /** 只重载一个 id（热装载用）。成功则替换；失败保留旧实例并返回错误。 */
  reloadOne(id, makeHost) {
    const scanned = this.scan().filter((s) => s.id === id)
    const prev = this.entries.get(id)
    if (!scanned.length) {
      this.entries.delete(id)
      return { id, removed: true }
    }
    const next = this.loadOne(scanned[0])
    if (next.loadError && prev && !prev.loadError) {
      // 回退：保留旧实例，把「已更新但加载失败」记到该记录上
      this.entries.set(id, { ...prev, loadError: `已更新但加载失败：${next.loadError}` })
      return { id, rolledBack: true, error: next.loadError }
    }
    this.entries.set(id, next)
    return { id, ok: !next.loadError, error: next.loadError || null, bound: next.loadError ? null : bind(next.manifest, next.mod, next.dir, makeHost) }
  }

  /** watch 两个目录，300ms 防抖后逐个重载受影响的插件 */
  watch(onReload, makeHost) {
    this.onReload = onReload
    for (const root of [this.builtinDir, this.userDir]) {
      if (!root || !fs.existsSync(root)) continue
      try {
        const w = fs.watch(root, { recursive: true }, (_event, filename) => {
          if (!filename) return
          const id = String(filename).split(/[\\/]/)[0]
          if (id.startsWith('_') || id.startsWith('.')) return
          clearTimeout(this.reloadTimer)
          this.reloadTimer = setTimeout(() => {
            const r = this.reloadOne(id, makeHost)
            this.onReload?.(r)
          }, 300)
        })
        this.watchers.push(w)
      } catch {
        // watch 失败不影响搜索；下次启动会重新全扫
      }
    }
  }

  close() {
    clearTimeout(this.reloadTimer)
    for (const w of this.watchers) {
      try { w.close() } catch { /* ignore */ }
    }
    this.watchers = []
  }

  /** 对外快照：给 sources:list 用。加载失败的也在这里。 */
  snapshot() {
    const out = []
    for (const [id, r] of this.entries) {
      out.push({
        id,
        name: (r.manifest && r.manifest.name) || id,
        caps: r.mod
          ? {
            supportsTagSearch: r.manifest.supportsTagSearch !== false,
            supportsPaging: (r.manifest.paging || 'page') !== 'none',
            paging: r.manifest.paging || 'page',
            maxItems: typeof r.manifest.maxItems === 'number' ? r.manifest.maxItems : null,
            hasVariants: !!r.manifest.hasVariants
          }
          : null,
        timeoutMs: (r.manifest && r.manifest.timeoutMs) || null,
        defaultProxy: !!(r.manifest && r.manifest.defaultProxy),
        sessionPage: !!(r.manifest && r.manifest.sessionPage),
        sessionAsset: !!(r.manifest && r.manifest.sessionAsset),
        loadError: r.loadError || null
      })
    }
    return out
  }
}

module.exports = { PluginLoader, validateManifest, validateEntry, bind, clearCache, CONTRACT_VERSION }
