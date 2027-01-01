// This app's connected bots (one process runs them all). The name is read when asked: a login may change its spelling.
const ownBots = new Set()
/** True when [name] is one of the app's own connected bots. */
function isOwnBot(name) {
  const wanted = String(name ?? '').toLowerCase()
  return wanted !== '' && [...ownBots].some(bot => String(bot.username ?? '').toLowerCase() === wanted)
}

// Passive loaded-player observer; deliberately independent of physics and tasks.
function attachNearbyPlayerAlerts(bot, options, onAlert, timers = {}) {
  const now = timers.now || Date.now
  const schedule = timers.setInterval || setInterval, cancel = timers.clearInterval || clearInterval
  const inside = new Set(), notifiedAt = new Map()
  let settings, interval, ready = false, disposed = false
  const validPosition = p => p && ['x', 'y', 'z'].every(k => Number.isFinite(p[k]))
  function scan() {
    if (disposed || !ready || !settings.enabled || options.isCurrent?.() === false ||
        bot.isAlive === false || !validPosition(bot.entity?.position)) return
    const present = new Set(), time = now()
    for (const entity of Object.values(bot.entities || {})) {
      const name = entity?.username, player = bot.players?.[name]
      if (entity?.type !== 'player' || typeof name !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(name) ||
          entity.id === bot.entity.id || name.toLowerCase() === String(bot.username).toLowerCase() ||
          player?.entity !== entity || !validPosition(entity.position)) continue
      const key = player.uuid || entity.uuid || name.toLowerCase()
      present.add(key)
      const p = bot.entity.position, e = entity.position
      const distance = Math.hypot(p.x - e.x, p.y - e.y, p.z - e.z)
      if (!Number.isFinite(distance)) continue
      if (distance > settings.radius + 2) inside.delete(key)
      else if (distance <= settings.radius && !inside.has(key)) {
        inside.add(key)
        if (!notifiedAt.has(key) || time - notifiedAt.get(key) >= 30000) {
          notifiedAt.set(key, time)
          onAlert({ playerName: name, distance })
        }
      }
    }
    for (const key of inside) if (!present.has(key)) inside.delete(key)
    for (const [key, timeAt] of notifiedAt) if (!present.has(key) && time - timeAt >= 30000) notifiedAt.delete(key)
  }
  function update(value) {
    if (disposed) return
    const valid = Number.isInteger(value?.radius) && value.radius >= 4 && value.radius <= 64
    settings = { enabled: value?.enabled === true && valid, radius: valid ? value.radius : 16 }
    if (interval !== undefined) { cancel(interval); interval = undefined }
    if (settings.enabled) { interval = schedule(scan, 1000); interval?.unref?.(); scan() }
    else { inside.clear(); notifiedAt.clear() }
  }
  function reset() { ready = false; inside.clear(); notifiedAt.clear() }
  function spawn() { ready = true; scan() }
  function dispose() {
    if (disposed) return
    disposed = true; reset(); ownBots.delete(bot)
    if (interval !== undefined) { cancel(interval); interval = undefined }
    bot.removeListener('spawn', spawn); bot.removeListener('respawn', reset); bot.removeListener('end', dispose)
  }
  ownBots.add(bot)
  bot.on('spawn', spawn); bot.on('respawn', reset); bot.once('end', dispose)
  update(options)
  return { update, dispose }
}

function bindNearbyPlayerAlerts(bot, identity, send) {
  // Native activates only after processing world readiness. Starting disabled
  // prevents spawn/bridge ordering from losing the first approach notification.
  return attachNearbyPlayerAlerts(bot, { enabled: false, radius: 16, isCurrent: identity.isCurrent }, alert => {
    if (identity.isCurrent?.() === false || !Number.isInteger(identity.slotId) || identity.slotId <= 0 ||
        typeof identity.sessionId !== 'string' || !identity.sessionId) return
    send(JSON.stringify({ type: 'nearby-player', data: {
      botUsername: identity.botUsername, slotId: identity.slotId, sessionId: identity.sessionId, ...alert,
    } }))
  })
}

module.exports = { attachNearbyPlayerAlerts, bindNearbyPlayerAlerts, isOwnBot }
