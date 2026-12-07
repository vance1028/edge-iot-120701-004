// 设备客户端：旧端 TCP 换行 JSON，新端 HTTP POST /register。
// 与 bench/probe.mjs 的协议一一对应，自动回连由调用方在断线时重新 createClient。

import { connect } from 'node:net'
import { createInterface } from 'node:readline'

let nextId = 1
const requestId = () => nextId++ % 65536 || 65535

export function createClient(device, port, host = '127.0.0.1') {
  if (device.wire === 'http') return createHttpClient(device, port, host)
  return createTcpClient(device, port, host)
}

async function httpExchange(port, host, request) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 3000)
  try {
    const res = await fetch(`http://${host}:${port}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: ac.signal,
    })
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function createHttpClient(device, port, host) {
  const send = async (verb, extra = {}) =>
    httpExchange(port, host, { id: requestId(), verb, ...extra })
  return {
    device,
    read: () => send('read'),
    sample: (clock, values, samples) => send('sample', { clock, values, ...(samples ? { samples } : {}) }),
    config: (clock, values) => send('config', { clock, values }),
    reset: () => send('reset'),
    close: () => {},
  }
}

function createTcpClient(device, port, host) {
  let socket
  let lines
  const pending = []

  function ensureConnected() {
    if (socket && !socket.destroyed) return Promise.resolve()
    return new Promise((resolve, reject) => {
      socket = connect(port, host)
      lines = createInterface({ input: socket, crlfDelay: Infinity })
      const onError = err => {
        socket.destroy()
        const waiters = pending.splice(0)
        for (const w of waiters) w.reject(err)
        reject(err)
      }
      socket.once('error', onError)
      socket.once('connect', () => {
        socket.off('error', onError)
        socket.on('error', () => socket.destroy())
        lines.on('line', line => {
          const next = pending.shift()
          if (next) next.resolve(JSON.parse(line))
        })
        resolve()
      })
    })
  }

  async function exchange(request) {
    await ensureConnected()
    return await new Promise((resolve, reject) => {
      pending.push({ resolve, reject })
      socket.write(JSON.stringify(request) + '\n')
    })
  }

  const send = (verb, extra = {}) => exchange({ id: requestId(), verb, ...extra })
  return {
    device,
    read: () => send('read'),
    sample: (clock, values, samples) => send('sample', { clock, values, ...(samples ? { samples } : {}) }),
    config: (clock, values) => send('config', { clock, values }),
    reset: () => send('reset'),
    close: () => { if (socket) socket.destroy() },
  }
}
