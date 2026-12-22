const host = globalThis.chrome.webview
let nextId = 0
const pending = new Map()
host.addEventListener('message', ({ data }) => {
  const call = pending.get(data.id)
  if (!call) return
  pending.delete(data.id)
  if (data.error) call.reject(new Error(data.error))
  else call.resolve(data.result)
})

// ponytail: this bridge enables the shell probe; Electron-only methods fail explicitly.
const subscribe = () => () => {}
window.api = new Proxy({}, {
  get(_target, method) {
    if (typeof method !== 'string') return undefined
    if (method.startsWith('on')) return subscribe
    return (...args) => new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      host.postMessage({ id, method, args })
    })
  }
})
