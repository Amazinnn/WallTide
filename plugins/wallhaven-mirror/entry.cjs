/* wallhaven-mirror.cjs — 国内镜像，复用 wallhaven 协议（baseURL 换镜像） */
const wallhaven = require('../wallhaven/entry.cjs')

module.exports = {
  ...wallhaven,
  id: 'wallhaven-mirror',
  name: 'Wallhaven 镜像',
  refererOrigin: 'https://wallhaven.clbug.com/',
  baseUrl: 'https://wallhaven.clbug.com/api/v1',
  // 与官方同一协议：full_url 即原图
  assetKind: 'original',
  buildQuery(q) {
    return wallhaven.buildQuery.call({ ...wallhaven, baseUrl: 'https://wallhaven.clbug.com/api/v1' }, q)
  }
}