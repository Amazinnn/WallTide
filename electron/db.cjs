/* db.cjs — SQLite schema + migrations (user_version) */
const path = require('node:path')
const fs = require('node:fs')

function openDb(userDataPath) {
  const Database = require('better-sqlite3')
  fs.mkdirSync(userDataPath, { recursive: true })
  const db = new Database(path.join(userDataPath, 'wallpaper.db'))
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')

  const version = db.pragma('user_version', { simple: true })
  if (version < 1) migrateV1(db)
  if (version < 2) migrateV2(db)
  if (version < 3) migrateV3(db)
  // 幂等数据迁移：每次都跑，靠 INSERT OR IGNORE 保证不重复（ADR-0027）
  backfillFolders(db)
  return db
}

function migrateV3(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS downloaded_images (
      post_id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      file TEXT NOT NULL UNIQUE,
      bytes INTEGER NOT NULL
    );
    PRAGMA user_version = 3;
  `)
}

/**
 * V2：收藏夹成为独立实体（ADR-0027）。
 *
 * 为什么必须建表：收藏夹以前是从 `favorites.folder` 列 `GROUP BY` 出来的，
 * 一个夹没有条目就没有任何行能表达它 —— 新建的空夹在下一次查询时必然消失，
 * 也无法表达「用户想要的顺序」（GROUP BY 只能按名字排序）。
 */
function migrateV2(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      name TEXT PRIMARY KEY,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `)
  db.pragma('user_version = 2')
}

/**
 * 把 `favorites` 里出现过的夹名补进 `folders`，老用户数据零丢失。
 *
 * 幂等：已存在的名字不覆盖（`INSERT OR IGNORE`），因此重复启动不会改掉
 * 用户手工排好的 `sort_order`。新补进来的夹按 MAX+1 递增，保持与迁移前
 * 一致的字典序观感（`listFolders` 原先就是 ORDER BY folder）。
 */
function backfillFolders(db) {
  const names = db.prepare(`SELECT DISTINCT folder FROM favorites`).all()
  if (!names.length) return
  const exists = db.prepare(`SELECT 1 FROM folders WHERE name = ?`)
  const maxRow = db.prepare(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM folders`).get()
  const insert = db.prepare(
    `INSERT OR IGNORE INTO folders (name, sort_order, created_at) VALUES (?, ?, ?)`
  )
  const now = Math.floor(Date.now() / 1000)
  let next = maxRow.m + 1
  const tx = db.transaction(() => {
    // 按名字排序后再插入，让老用户的夹顺序稳定可预测
    for (const { folder } of names.sort((a, b) => String(a.folder).localeCompare(String(b.folder)))) {
      if (exists.get(folder)) continue
      insert.run(folder, next++, now)
    }
  })
  tx()
}

function migrateV1(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS posts (
      source TEXT NOT NULL,
      source_id TEXT NOT NULL,
      preview_url TEXT,
      full_url TEXT,
      width INTEGER, height INTEGER,
      page_url TEXT,
      uploader TEXT,
      uploader_name TEXT,
      is_video INTEGER NOT NULL DEFAULT 0,
      preview_frame TEXT,
      created_at INTEGER,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (source, source_id)
    );
    CREATE TABLE IF NOT EXISTS post_tags (
      source TEXT NOT NULL, source_id TEXT NOT NULL, tag TEXT NOT NULL,
      PRIMARY KEY (source, source_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_post_tags_tag ON post_tags(tag);
    CREATE TABLE IF NOT EXISTS favorites (
      post_id TEXT NOT NULL,           -- "<source>:<source_id>"
      folder TEXT NOT NULL DEFAULT '默认收藏夹',
      added_at INTEGER NOT NULL,
      note TEXT,
      PRIMARY KEY (post_id, folder)
    );
    CREATE INDEX IF NOT EXISTS idx_favorites_folder ON favorites(folder);
    CREATE TABLE IF NOT EXISTS follows (
      source TEXT NOT NULL, uploader TEXT NOT NULL,
      display TEXT, avatar TEXT,
      last_checked INTEGER NOT NULL DEFAULT 0,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (source, uploader)
    );
    CREATE TABLE IF NOT EXISTS interactions (
      post_id TEXT NOT NULL,
      kind TEXT NOT NULL,             -- view | dwell | favorite | download
      weight REAL NOT NULL DEFAULT 1,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_interactions_post ON interactions(post_id);
    CREATE TABLE IF NOT EXISTS tag_weights (
      tag TEXT PRIMARY KEY,
      weight REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tag_alias (
      canonical TEXT NOT NULL,
      lang TEXT NOT NULL,             -- zh | en | ja
      alias TEXT NOT NULL,
      PRIMARY KEY (alias, lang)
    );
    CREATE INDEX IF NOT EXISTS idx_tag_alias_canonical ON tag_alias(canonical);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
  `)
  db.pragma('user_version = 1')
}

module.exports = { openDb, migrateV1, migrateV2, backfillFolders }
