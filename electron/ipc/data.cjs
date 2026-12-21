/* ipc/data.cjs — 收藏/关注/画像/设置 数据域 */
function postId(p) {
  return `${p.source}:${p.source_id}`
}

/** 默认收藏夹名：多处引用，集中一处避免拼错 */
const DEFAULT_FOLDER = '默认收藏夹'

/** 收藏夹名规整：去首尾空白；非字符串或空串返回 null */
function normalizeFolderName(name) {
  if (typeof name !== 'string') return null
  const t = name.trim()
  return t || null
}

function favorite(db, { post, folder }) {
  const f = normalizeFolderName(folder) || DEFAULT_FOLDER
  db.prepare(
    `INSERT OR REPLACE INTO favorites (post_id, folder, added_at, note) VALUES (?, ?, ?, ?)`
  ).run(postId(post), f, Math.floor(Date.now() / 1000), null)
  // 收藏夹必须作为独立实体存在（ADR-0027）：否则这夹一旦被取消收藏就整个消失
  db.prepare(`INSERT OR IGNORE INTO folders (name, sort_order, created_at) VALUES (?, ?, ?)`).run(
    f,
    nextFolderSortOrder(db),
    Math.floor(Date.now() / 1000)
  )
  recordInteraction(db, post, 'favorite', 1)
  return { ok: true, id: postId(post) }
}

function unfavorite(db, { post, folder }) {
  db.prepare(`DELETE FROM favorites WHERE post_id = ? AND folder = ?`).run(
    postId(post),
    normalizeFolderName(folder) || DEFAULT_FOLDER
  )
  return { ok: true }
}

function favoriteIds(db) {
  return db.prepare('SELECT DISTINCT post_id FROM favorites').all().map((row) => row.post_id)
}

function favoriteFolders(db, id) {
  const folders = db.prepare('SELECT name FROM folders ORDER BY sort_order, name').all().map((row) => row.name)
  const selected = db.prepare('SELECT folder FROM favorites WHERE post_id = ?').all(id).map((row) => row.folder)
  return { folders: folders.length ? folders : [DEFAULT_FOLDER], selected }
}

function setFavoriteFolders(db, input) {
  const { post, folders } = input || {}
  if (typeof post?.source !== 'string' || !post.source || typeof post.source_id !== 'string' || !post.source_id ||
      !Array.isArray(folders) || folders.some((name) => !normalizeFolderName(name))) {
    return { ok: false, error: '收藏图片或收藏夹无效' }
  }
  const id = postId(post)
  const wanted = new Set(folders.map(normalizeFolderName))
  return db.transaction(() => {
    const options = favoriteFolders(db, id)
    if ([...wanted].some((name) => !options.folders.includes(name))) {
      return { ok: false, error: '收藏夹已不存在，请调整勾选后重试' }
    }
    const current = new Set(options.selected)
    const added = [...wanted].filter((name) => !current.has(name))
    const removed = [...current].filter((name) => !wanted.has(name))
    if (added.length) {
      // 空库沿用原先首次收藏时建立默认收藏夹的行为。
      if (added.includes(DEFAULT_FOLDER)) createFolder(db, DEFAULT_FOLDER)
      const insert = db.prepare('INSERT INTO favorites (post_id, folder, added_at) VALUES (?, ?, ?)')
      const now = Math.floor(Date.now() / 1000)
      for (const name of added) insert.run(id, name, now)
      recordInteraction(db, post, 'favorite', 1)
    }
    if (removed.length) {
      const remove = db.prepare('DELETE FROM favorites WHERE post_id = ? AND folder = ?')
      for (const name of removed) remove.run(id, name)
    }
    return { ok: true, changed: added.length > 0 || removed.length > 0 }
  })()
}

function nextFolderSortOrder(db) {
  return db.prepare(`SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM folders`).get().n
}

/**
 * 列出收藏夹。用 `folders LEFT JOIN favorites` 而不是 `GROUP BY folder`：
 * 后者只能看见「有条目的夹」，空夹永远查不出来（ADR-0027）。
 *
 * 附带给每个夹取一张封面（夹内最新一条的预览图），供收藏页卡片网格使用。
 * 封面用窗口函数一次取完，避免每个夹单独查一次；拆 post_id 交给
 * `source || ':' || source_id` 拼接比较，不去 parse 字符串（source_id 里可能出现任意字符）。
 */
function listFolders(db) {
  const rows = db
    .prepare(
      `SELECT f.name AS name, COUNT(v.post_id) AS count, f.sort_order AS sortOrder
         FROM folders f
         LEFT JOIN favorites v ON v.folder = f.name
        GROUP BY f.name
        ORDER BY f.sort_order ASC, f.name ASC`
    )
    .all()

  const covers = new Map()
  const coverRows = db
    .prepare(
      `SELECT folder, preview_url FROM (
         SELECT v.folder AS folder, p.preview_url AS preview_url,
                ROW_NUMBER() OVER (PARTITION BY v.folder ORDER BY v.added_at DESC) AS rn
           FROM favorites v
           LEFT JOIN posts p ON (p.source || ':' || p.source_id) = v.post_id
       ) WHERE rn = 1`
    )
    .all()
  for (const c of coverRows) covers.set(c.folder, c.preview_url ?? null)

  return rows.map((r) => ({
    name: r.name,
    count: r.count,
    sortOrder: r.sortOrder,
    cover: covers.get(r.name) ?? null
  }))
}

/** 新建收藏夹。同名幂等，返回该夹当前状态。 */
function createFolder(db, name) {
  const n = normalizeFolderName(name)
  if (!n) return { ok: false, error: '收藏夹名称不能为空' }
  const exists = db.prepare(`SELECT 1 FROM folders WHERE name = ?`).get(n)
  if (exists) return { ok: true, name: n, created: false }
  db.prepare(`INSERT INTO folders (name, sort_order, created_at) VALUES (?, ?, ?)`).run(
    n,
    nextFolderSortOrder(db),
    Math.floor(Date.now() / 1000)
  )
  return { ok: true, name: n, created: true }
}

/** 列出某个收藏夹的条目（或全部）。夹内按收藏时间新到旧。 */
function listFavorites(db, folder) {
  const f = normalizeFolderName(folder)
  const rows = f
    ? db.prepare(`SELECT * FROM favorites WHERE folder = ? ORDER BY added_at DESC`).all(f)
    : db.prepare(`SELECT * FROM favorites ORDER BY added_at DESC`).all()
  const getPost = db.prepare('SELECT * FROM posts WHERE source = ? AND source_id = ?')
  const getTags = db.prepare('SELECT tag FROM post_tags WHERE source = ? AND source_id = ? ORDER BY tag')
  return rows.map((r) => {
    const separator = r.post_id.indexOf(':')
    const source = r.post_id.slice(0, separator)
    const source_id = r.post_id.slice(separator + 1)
    const post = getPost.get(source, source_id) || { source, source_id }
    return {
      id: r.post_id,
      folder: r.folder,
      added_at: r.added_at,
      post: { ...post, tags: getTags.all(source, source_id).map((row) => row.tag) }
    }
  })
}

/**
 * 在夹间移动条目。目标夹若还不存在则顺带建出来 ——
 * 否则条目会落进一个 folders 表里没有的「幽灵夹」，收藏页看不到它。
 */
function moveFavorite(db, { id, from, to }) {
  const dst = normalizeFolderName(to)
  if (!dst) return { ok: false, error: '目标收藏夹名称不能为空' }
  const tx = db.transaction(() => {
    db.prepare(`UPDATE favorites SET folder = ? WHERE post_id = ? AND folder = ?`).run(
      dst,
      id,
      normalizeFolderName(from) || DEFAULT_FOLDER
    )
    db.prepare(`INSERT OR IGNORE INTO folders (name, sort_order, created_at) VALUES (?, ?, ?)`).run(
      dst,
      nextFolderSortOrder(db),
      Math.floor(Date.now() / 1000)
    )
  })
  tx()
  return { ok: true }
}

/**
 * 重命名收藏夹。目标名已存在时**合并**（ADR-0027 D2）—— 报错会让用户卡住，
 * 自动加后缀会制造垃圾夹；合并才是用户说「并到那个名字下」的本意。
 *
 * 合并必须保留 `added_at` 原值：改掉会让老收藏「变新」，夹内按时间排序全乱。
 * 主键是 (post_id, folder)，所以直接 UPDATE 会与目标夹已有条目撞主键，
 * 必须用 INSERT OR REPLACE 逐条搬。
 */
function renameFolder(db, { from, to }) {
  const src = normalizeFolderName(from)
  const dst = normalizeFolderName(to)
  if (!src || !dst) return { ok: false, error: '收藏夹名称不能为空' }
  if (src === dst) return { ok: true, name: dst, merged: false }
  if (!db.prepare(`SELECT 1 FROM folders WHERE name = ?`).get(src)) {
    return { ok: false, error: '收藏夹不存在' }
  }
  const tx = db.transaction(() => {
    const targetExists = db.prepare(`SELECT 1 FROM folders WHERE name = ?`).get(dst)
    if (targetExists) {
      // 合并：把源夹条目搬进目标夹（INSERT OR REPLACE 保留 added_at），再清源夹
      db.prepare(
        `INSERT OR REPLACE INTO favorites (post_id, folder, added_at, note)
         SELECT post_id, ?, added_at, note FROM favorites WHERE folder = ?`
      ).run(dst, src)
      db.prepare(`DELETE FROM favorites WHERE folder = ?`).run(src)
      db.prepare(`DELETE FROM folders WHERE name = ?`).run(src)
    } else {
      // 单纯改名：folders 行与 favorites 的 folder 列都要改，
      // 只改一处会让条目落在一个 folders 里不存在的「幽灵夹」里（收藏页看不到）
      db.prepare(`UPDATE folders SET name = ? WHERE name = ?`).run(dst, src)
      db.prepare(`UPDATE favorites SET folder = ? WHERE folder = ?`).run(dst, src)
    }
  })
  tx()
  return { ok: true, name: dst, merged: true }
}

/**
 * 批量写收藏夹顺序（ADR-0027 D4）：整表覆盖而非增量。
 *
 * 拖拽排序的本质就是重排整个列表，整表写简单、幂等、不会累积漂移。
 * 边界：数组里多余的名字忽略（不创建）；表里有但数组里缺的保持原值（不删）。
 */
function reorderFolders(db, names) {
  if (!Array.isArray(names)) return { ok: false, error: '需要名称数组' }
  const update = db.prepare(`UPDATE folders SET sort_order = ? WHERE name = ?`)
  const tx = db.transaction(() => {
    names.forEach((raw, i) => {
      const n = normalizeFolderName(raw)
      if (n) update.run(i, n)
    })
  })
  tx()
  return { ok: true, count: names.length }
}

/**
 * 删除收藏夹（ADR-0027 D3）。**必须显式传 mode**：
 *   - 'move-to-default'：条目搬到默认收藏夹，一张不丢
 *   - 'delete-all'：连同条目一起删
 *
 * 不设默认值 —— 「我以为它删了结果没删」和「我以为它留了结果删了」都是坏结果，
 * 不如强制调用方明确表态。旧的裸删除签名（会静默清空整夹）已废弃。
 */
function deleteFolder(db, arg) {
  const folder = normalizeFolderName(typeof arg === 'string' ? arg : arg && arg.folder)
  const mode = typeof arg === 'string' ? null : arg && arg.mode
  if (!folder) return { ok: false, error: '收藏夹名称不能为空' }
  if (mode !== 'move-to-default' && mode !== 'delete-all') {
    throw new Error(`deleteFolder: mode 必须是 'move-to-default' 或 'delete-all'，收到 ${mode}`)
  }
  const tx = db.transaction(() => {
    if (mode === 'move-to-default' && folder !== DEFAULT_FOLDER) {
      db.prepare(
        `INSERT OR REPLACE INTO folders (name, sort_order, created_at)
         SELECT ?, ?, COALESCE((SELECT created_at FROM folders WHERE name = ?), ?)`
      ).run(DEFAULT_FOLDER, nextFolderSortOrder(db), DEFAULT_FOLDER, Math.floor(Date.now() / 1000))
      db.prepare(
        `INSERT OR REPLACE INTO favorites (post_id, folder, added_at, note)
         SELECT post_id, ?, added_at, note FROM favorites WHERE folder = ?`
      ).run(DEFAULT_FOLDER, folder)
    }
    db.prepare(`DELETE FROM favorites WHERE folder = ?`).run(folder)
    db.prepare(`DELETE FROM folders WHERE name = ?`).run(folder)
  })
  tx()
  return { ok: true }
}

function follow(db, { source, uploader, display, avatar }) {
  db.prepare(
    `INSERT OR REPLACE INTO follows (source, uploader, display, avatar, last_checked, added_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(source, uploader, display || uploader, avatar || null, 0, Math.floor(Date.now() / 1000))
  return { ok: true }
}

function unfollow(db, { source, uploader }) {
  db.prepare(`DELETE FROM follows WHERE source = ? AND uploader = ?`).run(source, uploader)
  return { ok: true }
}

function listFollows(db, source) {
  return source
    ? db.prepare(`SELECT * FROM follows WHERE source = ? ORDER BY added_at DESC`).all(source)
    : db.prepare(`SELECT * FROM follows ORDER BY added_at DESC`).all()
}

function recordInteraction(db, post, kind, weight) {
  db.prepare(`INSERT INTO interactions (post_id, kind, weight, at) VALUES (?, ?, ?, ?)`).run(
    postId(post),
    kind,
    weight,
    Math.floor(Date.now() / 1000)
  )
}

function listInteractions(db, limit) {
  return db.prepare(`SELECT * FROM interactions ORDER BY at DESC LIMIT ?`).all(limit || 500)
}

function clearProfile(db) {
  db.transaction(() => {
    db.prepare(`DELETE FROM interactions`).run()
    db.prepare(`DELETE FROM tag_weights`).run()
  })()
  return { ok: true }
}

function getSetting(db, key, dflt) {
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key)
  return row ? JSON.parse(row.value) : dflt
}
function setSetting(db, key, value) {
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`).run(key, JSON.stringify(value))
  return { ok: true }
}

module.exports = {
  postId, favorite, unfavorite, listFolders, listFavorites, moveFavorite, deleteFolder,
  favoriteIds, favoriteFolders, setFavoriteFolders,
  createFolder, renameFolder, reorderFolders, DEFAULT_FOLDER,
  follow, unfollow, listFollows, recordInteraction, listInteractions, clearProfile,
  getSetting, setSetting
}
