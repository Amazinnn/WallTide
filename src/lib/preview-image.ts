import { api } from '@/lib/ipc'

interface HostedPreview {
  users: number
  requestId: string
  objectUrl?: string
  ready: Promise<string>
}

const hostedImages = new Map<string, HostedPreview>()
export class PreviewDeferred extends Error {}

export function openHostedPreview(source: string, address: string) {
  const key = `${source}\n${address}`
  let preview = hostedImages.get(key)
  if (!preview) {
    const requestId = crypto.randomUUID()
    const entry: HostedPreview = {
      users: 0,
      requestId,
      ready: api().fetchPreview(address, source, requestId).then((response) => {
        if (response.deferred) throw new PreviewDeferred(response.error)
        if (!response.ok || !response.bytes) throw new Error(response.error || '预览取图失败')
        entry.objectUrl = URL.createObjectURL(new Blob([response.bytes], { type: response.contentType }))
        return entry.objectUrl
      }).finally(() => {
        if (!entry.objectUrl && hostedImages.get(key) === entry) hostedImages.delete(key)
        else if (!entry.users) releaseUnused(key, entry)
      })
    }
    hostedImages.set(key, entry)
    preview = entry
  }

  const entry = preview
  entry.users++
  let released = false
  return {
    ready: entry.ready,
    release() {
      if (released) return
      released = true
      entry.users--
      if (!entry.users) {
        if (!entry.objectUrl && hostedImages.get(key) === entry) api().cancelPreview?.(entry.requestId)
        releaseUnused(key, entry)
      }
    }
  }
}

function releaseUnused(key: string, entry: HostedPreview) {
  if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl)
  if (hostedImages.get(key) === entry) hostedImages.delete(key)
}

export async function decodePreview(source: string, address: string, hosted: boolean, canceled: AbortSignal) {
  const signal = AbortSignal.any([canceled, AbortSignal.timeout(18_000)])
  if (signal.aborted) return false
  const preview = hosted ? openHostedPreview(source, address) : undefined
  const image = new Image()
  image.referrerPolicy = 'no-referrer'
  const decode = async () => {
    const url = preview ? await preview.ready : address
    signal.throwIfAborted()
    image.src = url
    await image.decode()
    return image.naturalWidth > 0 && image.naturalHeight > 0
  }
  let abort: (() => void) | undefined
  try {
    const stopped = new Promise<boolean>((resolve) => {
      abort = () => resolve(false)
      signal.addEventListener('abort', abort, { once: true })
    })
    return await Promise.race([decode(), stopped])
  } catch {
    return false
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
    image.removeAttribute('src')
    preview?.release()
  }
}
