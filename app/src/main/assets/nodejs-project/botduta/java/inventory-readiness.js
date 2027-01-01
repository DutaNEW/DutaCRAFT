// A new socket's spawn may precede the authoritative player inventory.
// Empty is valid evidence too; task safety still decides whether a tool exists.
function attachJavaInventoryReadiness(bot) {
  let ready = false, disposed = false, pending = null
  const onItems = packet => {
    if (disposed || ready || packet?.windowId !== 0 || !Array.isArray(packet.items)) return
    // Let Mineflayer's packet handlers populate slots before invoking a worker.
    queueMicrotask(() => {
      if (disposed || ready) return
      ready = true
      bot._client.removeListener('window_items', onItems)
      const callback = pending
      pending = null
      callback?.()
    })
  }
  const dispose = () => {
    disposed = true
    pending = null
    bot._client.removeListener('window_items', onItems)
  }
  bot._client.on('window_items', onItems)
  return {
    isReady: () => ready && !disposed,
    defer(callback) {
      if (ready) return false
      if (!disposed) pending = callback
      return true
    },
    dispose
  }
}

module.exports = { attachJavaInventoryReadiness }
