/* electron/plugins/init.cjs — 探针与主进程共用的注册表构建入口
 *
 * 旧的 adapters/index.cjs 已删除（ADR-0016）：源清单来自 plugins/ 目录扫描，
 * 不再有 require 数组、DEFAULT_PROXY 表、SOURCE_TIMEOUT 表与单源特例。
 */
const path = require('node:path')
const { PluginLoader } = require('./loader.cjs')
const { makeHost } = require('./host.cjs')
const netLib = require('../net.cjs')

/** 构建 registry。net 可注入（测试/探针用），缺省用共享的 net.cjs
 *
 * 每源的默认代理策略来自 manifest 的 `defaultProxy`（核心不再持有 DEFAULT_PROXY 表）。
 * 渲染层设置加载后会用用户选择覆盖。
 */
function initRegistry(net = netLib, { sessionFetcher = null, userDir = null } = {}) {
  const loader = new PluginLoader({
    builtinDir: path.join(__dirname, '..', '..', 'plugins'),
    userDir: userDir || null
  })
  const make = (meta) => makeHost({ net, sessionFetcher }, meta)
  const registry = loader.loadRegistry(make)
  for (const [id, a] of registry) {
    net.gate.register(id, a.minIntervalMs)
    net.setSourceProxy(id, a.defaultProxy)
  }
  loader.watch(null, make)
  return registry
}

/** 运行期构建（带热装载回调），主进程用 */
function initRegistryLive(net, { sessionFetcher = null, userDir = null, onReload = null } = {}) {
  const loader = new PluginLoader({
    builtinDir: path.join(__dirname, '..', '..', 'plugins'),
    userDir: userDir || null
  })
  const make = (meta) => makeHost({ net, sessionFetcher }, meta)
  const registry = loader.loadRegistry(make)
  for (const [id, a] of registry) {
    net.gate.register(id, a.minIntervalMs)
    net.setSourceProxy(id, a.defaultProxy)
  }
  loader.watch((r) => {
    if (r.removed) {
      registry.delete(r.id)
    } else if (r.bound) {
      registry.set(r.id, r.bound)
      net.gate.register(r.id, r.bound.minIntervalMs)
      net.setSourceProxy(r.id, r.bound.defaultProxy)
    }
    onReload?.(r)
  }, make)
  return { registry, loader }
}

module.exports = { initRegistry, initRegistryLive }
