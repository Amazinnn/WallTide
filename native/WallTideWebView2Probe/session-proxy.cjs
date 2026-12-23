const net = require('node:net')
const tls = require('node:tls')

function createSessionProxy() {
  let configuredUrl
  let endpoint
  let server
  let listening
  const clients = new Set()

  function disconnect() {
    for (const socket of clients) socket.destroy()
  }

  function setUrl(url) {
    if (!url || url === configuredUrl) return
    configuredUrl = url
    endpoint = null
    disconnect()
  }

  function connect(client) {
    if (!endpoint || endpoint.port === server.address().port) {
      client.destroy()
      return
    }
    const { host, port, secure } = endpoint
    const servername = net.isIP(host) ? undefined : host
    const upstream = secure
      ? tls.connect({ host, port, servername })
      : net.connect({ host, port })
    clients.add(client)
    client.once('error', () => upstream.destroy())
    upstream.once('error', () => client.destroy())
    client.once('close', () => {
      clients.delete(client)
      upstream.destroy()
    })
    upstream.once('close', () => client.destroy())
    // Forward the browser's proxy connection without inspecting site traffic.
    client.pipe(upstream).pipe(client)
  }

  async function address() {
    if (!configuredUrl) return null
    if (!endpoint) {
      let proxy
      try {
        const value = String(configuredUrl).trim()
        proxy = new URL(value.includes('://') ? value : 'http://' + value)
      } catch {
        throw Error('会话代理地址无效')
      }
      const scheme = proxy.protocol.slice(0, -1)
      if (!['http', 'https', 'socks4', 'socks5'].includes(scheme) || !proxy.hostname ||
          proxy.username || proxy.password || (proxy.pathname !== '' && proxy.pathname !== '/') ||
          proxy.search || proxy.hash || proxy.port === '0') throw Error('会话代理地址无效')
      endpoint = {
        host: proxy.hostname.replace(/^\[|\]$/g, ''),
        port: Number(proxy.port) || (scheme === 'https' ? 443 : scheme === 'http' ? 80 : 1080),
        secure: scheme === 'https',
        scheme: scheme === 'https' ? 'http' : scheme
      }
    }
    const { scheme, port: upstreamPort } = endpoint
    if (!server) {
      server = net.createServer(connect)
      server.unref()
      listening = new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve(server.address().port))
      })
    }
    const port = await listening
    if (port === upstreamPort) throw Error('会话代理不能使用会话转发器的端口')
    return `${scheme}://127.0.0.1:${port}`
  }

  function close() {
    disconnect()
    server?.close()
  }

  return { setUrl, address, close }
}

module.exports = { createSessionProxy }
