// Ported from DutaNEW/MC-APK: base/assets/nodejs-project/java-connection-watch.js
// Java-only connection admission diagnostics. Never reads or stores auth/chat payloads.
function attachJavaConnectionWatch(bot, callbacks = {}) {
  const client = bot._client
  const current = () => callbacks.isCurrent?.() !== false
  const timeoutMs = callbacks.timeoutMs ?? 60000
  let disposed = false, deadline, diagnostic
  let dialogUntil, waitingForDialog = false
  let phase = 'starting', connected = false
  const packets = new Map()
  const listeners = []
  const states = new Set(['handshaking', 'status', 'login', 'configuration', 'play'])
  const on = (emitter, event, handler) => {
    if (!emitter?.on) return
    emitter.on(event, handler)
    listeners.push([emitter, event, handler])
  }
  const state = () => states.has(client?.state) ? client.state : 'unknown'
  const version = () => {
    const value = String(client?.version || bot.version || '')
    return /^\\d{1,2}\\.\\d{1,2}(?:\\.\\d{1,2})?$/.test(value) ? value : 'auto'
  }
  const snapshot = () => ({
    phase, state: state(), version: version(), tcpConnected: connected,
    receivedBytes: Number(client?.socket?.bytesRead) || 0,
    sentBytes: Number(client?.socket?.bytesWritten) || 0,
    packets: Object.fromEntries(packets),
    disposed,
  })
  const summary = () => JSON.stringify(snapshot())
  const log = () => {
    if (disposed || !current()) return
    const detail = summary()
    callbacks.onLog?.(detail)
  }
  function dispose() {
    if (disposed) return
    disposed = true
    clearTimeout(deadline)
    clearTimeout(diagnostic)
    for (const [emitter, event, handler] of listeners) emitter.removeListener(event, handler)
    listeners.length = 0
    packets.clear()
  }
  function arm(delay) {
    clearTimeout(deadline)
    deadline = setTimeout(() => {
      if (disposed) return
      if (!current()) { dispose(); return }
      const detail = summary()
      log()
      dispose()
      const error = new Error(`Java login timed out: ${detail}`)
      error.code = 'JAVA_LOGIN_TIMEOUT'
      callbacks.onTimeout?.(error)
    }, delay)
    deadline.unref?.()
  }
  function resumeServerDialog() {
    if (disposed || !current() || !waitingForDialog) return
    waitingForDialog = false
    phase = state()
    arm(timeoutMs)
  }
  on(client, 'packet', (_packet, metadata) => {
    if (disposed || !current()) return
    const name = metadata?.name
    if (typeof name === 'string' && /^[a-z_]{1,64}$/.test(name) && (packets.has(name) || packets.size < 48)) {
      packets.set(name, (packets.get(name) || 0) + 1)
    }
  })
  on(client, 'connect', () => {
    if (disposed || !current()) return
    connected = true
    phase = client.wait_connect ? 'version_discovery' : 'login'
    arm(timeoutMs)
  })
  on(client, 'connect_allowed', () => {
    if (disposed || !current()) return
    phase = 'login'
  })
  on(client, 'state', next => {
    if (disposed || !current() || !states.has(next)) return
    if (next !== 'configuration') resumeServerDialog()
    phase = next === 'play' ? 'awaiting_world' : next
  })
  on(bot, 'login', dispose)
  on(bot, 'end', dispose)
  on(bot, 'error', dispose)
  arm(timeoutMs)
  diagnostic = setTimeout(log, callbacks.diagnosticMs ?? 5000)
  diagnostic.unref?.()
  return {
    dispose,
    getSnapshot: snapshot,
    awaitServerDialog() {
      if (disposed || !current() || state() !== 'configuration') return
      dialogUntil ??= Date.now() + 300000
      waitingForDialog = true
      phase = 'server_dialog'
      arm(Math.max(0, dialogUntil - Date.now()))
    },
    resumeServerDialog,
    awaitMicrosoftAuth(expiresIn) {
      if (disposed || !current()) return
      const seconds = Number(expiresIn)
      phase = 'microsoft_device_code'
      arm((Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 900) : 900) * 1000 + 15000)
    },
  }
}
module.exports = { attachJavaConnectionWatch }
