/* download-dir.cjs — 下载目录的**唯一**解析入口（ADR-0026）
 *
 * 为什么要有这个文件：目录来源有两处消费者 —— 主进程的 DownloadManager，
 * 以及 6 个无头探针。探针是门禁，它与真实应用对「目录从哪来」的认知必须一致；
 * 否则一旦有人设了自定义目录，探针就会往默认目录找文件、断言全错。
 *
 * 解析顺序：settings 里的 `downloadDir` → 校验 → 通过即用；不通过则回落默认目录。
 * 校验逻辑与 DownloadManager.setDownloadDir 共用 `validateDir()`，两处判据不会分叉。
 */
const fs = require('node:fs')
const path = require('node:path')

/** settings 里存下载目录的 key */
const SETTING_KEY = 'downloadDir'

/** 默认目录：应用用户数据目录下的 downloads（与引入本能力之前完全一致） */
function defaultDownloadDir(app) {
  return path.join(app.getPath('userData'), 'downloads')
}

/**
 * 校验一个候选目录是否可用，不可用则返回可读原因。
 *
 * 为什么用「写一个零字节临时文件再删」而不是 `fs.access(W_OK)`：
 * Windows 上 `fs.access` 对 NTFS ACL 的判断经常与实际写盘不一致
 * （尤其「只读属性」与「需要管理员」两种情况），实测写一次最可靠。
 *
 * @returns {{ ok: true, dir: string } | { ok: false, error: string }}
 */
function validateDir(input) {
  if (typeof input !== 'string' || !input.trim()) {
    return { ok: false, error: '保存位置不能为空' }
  }
  const dir = input.trim()
  if (!path.isAbsolute(dir)) {
    return { ok: false, error: '保存位置必须是绝对路径' }
  }
  // 已存在但不是目录（是个普通文件）→ 不能当目录用
  try {
    const st = fs.statSync(dir)
    if (!st.isDirectory()) return { ok: false, error: '该路径已存在且不是文件夹' }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      return { ok: false, error: `无法访问该路径：${e.code || e.message}` }
    }
    // 不存在 → 尝试创建
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (e2) {
      return { ok: false, error: `无法创建该文件夹：${e2.code || e2.message}` }
    }
  }
  // 可写性探测：写一个零字节临时文件再删
  const probe = path.join(dir, `.wp-probe-${process.pid}-${Date.now()}.tmp`)
  try {
    fs.writeFileSync(probe, '')
  } catch (e) {
    return { ok: false, error: `该文件夹不可写：${e.code || e.message}` }
  }
  try {
    fs.unlinkSync(probe)
  } catch {
    /* 删不掉不影响「可写」这个结论 */
  }
  return { ok: true, dir }
}

/**
 * 解析当前生效的下载目录。**主进程与所有探针都必须走这里**，不要自己拼路径。
 *
 * @param {{get:(k:string, d?:any)=>any}} db  数据层（提供 getSetting）
 * @param {import('electron').App} app        Electron app（用于 getPath('userData')）
 * @param {(k:string,d?:any)=>any} [getSetting]  取设置的方式；默认用 data.cjs 的 getSetting
 */
function resolveDownloadDir(db, app, getSetting) {
  const fallback = defaultDownloadDir(app)
  let saved = null
  try {
    const read = getSetting || require('./ipc/data.cjs').getSetting
    saved = read(db, SETTING_KEY, null)
  } catch {
    saved = null
  }
  if (!saved) return fallback
  const v = validateDir(saved)
  // 已保存的路径后来不可用了（盘符掉了 / 被删且建不回来）→ 回落默认，
  // 绝不让「设置里存了一个坏路径」把下载功能整体搞死（spec 明确要求）。
  return v.ok ? v.dir : fallback
}

module.exports = { SETTING_KEY, defaultDownloadDir, validateDir, resolveDownloadDir }
