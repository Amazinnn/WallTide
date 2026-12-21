const MAX_PREVIEW_BYTES = 24 * 1024 * 1024
const PREVIEW_TIMEOUT_MS = 18_000
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/bmp'])

async function fetchPreview(registry, net, { source, url } = {}, canceled) {
  try {
    const adapter = registry.get(source)
    if (!adapter?.previewHosts?.length || typeof url !== 'string') throw new Error('来源未启用图床取图')

    const timeout = AbortSignal.timeout(PREVIEW_TIMEOUT_MS)
    const signal = canceled ? AbortSignal.any([timeout, canceled]) : timeout
    let target = new URL(url)
    for (let redirects = 0; ; redirects++) {
      if (target.protocol !== 'https:' || target.port || target.username || target.password ||
          !adapter.previewHosts.includes(target.hostname)) {
        throw new Error('预览地址不在来源声明的图床内')
      }

      const response = await net.requestStream(target.href, { source, referer: adapter.refererOrigin, signal })
      if (REDIRECTS.has(response.statusCode)) {
        response.destroy()
        if (redirects >= 3 || !response.headers.location) throw new Error('无效的预览重定向')
        target = new URL(response.headers.location, target)
        continue
      }

      const contentType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      if (response.statusCode !== 200 || !IMAGE_TYPES.has(contentType) || Number(response.headers['content-length']) > MAX_PREVIEW_BYTES) {
        response.destroy()
        throw new Error('预览响应无效或体积超限')
      }

      const chunks = []
      let size = 0
      for await (const chunk of response) {
        size += chunk.length
        if (size > MAX_PREVIEW_BYTES) throw new Error('预览体积超限')
        chunks.push(chunk)
      }
      if (!size) throw new Error('预览图片为空')
      const bytes = Buffer.concat(chunks, size)
      return { ok: true, bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + size), contentType }
    }
  } catch (error) {
    if (error.code === 'SOURCE_QUEUE_TIMEOUT') return { ok: false, deferred: true, error: error.message }
    return { ok: false, error: error.message || String(error) }
  }
}

module.exports = { fetchPreview }
