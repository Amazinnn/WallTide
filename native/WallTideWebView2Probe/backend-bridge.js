const webview = globalThis.chrome.webview
const pending = new Map()
const subscriptions = new Map()
let nextId = 0
let disconnected = false

function invoke(channel, payload) {
  return new Promise((resolve, reject) => {
    if (disconnected) {
      reject(new Error('后台进程已退出'))
      return
    }
    const id = ++nextId
    const bytes = payload?.bytes
    const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
      : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null
    const message = { id, channel, payload: view ? { ...payload, bytes: { walltideBytes: view.toBase64() } } : payload }
    pending.set(id, { resolve, reject })
    try { webview.postMessage(message) }
    catch (error) { pending.delete(id); reject(error) }
  })
}

function deliver(message) {
  if (message.event) {
    if (message.event === 'backend:exit') {
      disconnected = true
      for (const call of pending.values()) call.reject(new Error('后台进程已退出'))
      pending.clear()
      for (const handler of subscriptions.get('app:error') ?? []) handler(null, '后台进程已退出')
    }
    for (const handler of subscriptions.get(message.event) ?? []) handler(null, message.payload)
    return
  }
  const call = pending.get(message.id)
  if (!call) return
  pending.delete(message.id)
  if (message.error) call.reject(new Error(message.error))
  else call.resolve(message.result)
}

webview.addEventListener('message', ({ data: message }) => {
  for (const key of ['result', 'payload']) {
    const payload = message[key]
    const encoded = payload?.bytes ?? payload
    if (typeof encoded?.walltideBytes !== 'string') continue
    const bytes = Uint8Array.fromBase64(encoded.walltideBytes).buffer
    message[key] = encoded === payload ? bytes : { ...payload, bytes }
  }
  deliver(message)
})

webview.addEventListener('sharedbufferreceived', (event) => {
  const { message, field, wrapped } = event.additionalData
  const buffer = event.getBuffer()
  try {
    const bytes = buffer.slice(0)
    message[field] = wrapped ? { ...message[field], bytes } : bytes
    deliver(message)
  } finally {
    webview.releaseBuffer(buffer)
  }
})

window.addEventListener('keydown', (event) => {
  if (!event.ctrlKey) return
  const step = event.key === '+' || event.key === '=' || event.key === 'Add' ? 1
    : event.key === '-' || event.key === 'Subtract' ? -1 : event.key === '0' ? 0 : null
  if (step === null) return
  event.preventDefault()
  event.stopImmediatePropagation()
  invoke('win:zoom', step).catch(console.error)
}, true)

window.walltideWebViewTransport = {
  contextBridge: { exposeInMainWorld: (key, value) => { window[key] = value } },
  ipcRenderer: {
    invoke,
    send: (channel, payload) => { invoke(channel, payload).catch(console.error) },
    on(channel, handler) {
      if (!subscriptions.has(channel)) subscriptions.set(channel, new Set())
      subscriptions.get(channel).add(handler)
    },
    removeListener: (channel, handler) => subscriptions.get(channel)?.delete(handler)
  }
}
