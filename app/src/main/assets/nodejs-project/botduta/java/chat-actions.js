'use strict'
const { randomUUID } = require('crypto')
// Some servers embed plugin hex colors or uppercase legacy codes in JSON text.
// Also strip a lone §x: the incumbent formatter may already have removed its digits.
const colorPattern = '§(?:x(?:§[0-9a-f]){6}|#[0-9a-f]{6}|[0-9a-fk-orx])|&#[0-9a-f]{6}'
const clean = text => text.replace(new RegExp(colorPattern, 'gi'), '').replace(/\0/g, '')

function clickAction(node) {
  const json = node.json || node
  const modern = Object.hasOwn(json, 'click_event')
  const event = modern ? json.click_event : json.clickEvent
  if (event === undefined) return undefined // Inherit only when the child has no event.
  if (!event || typeof event !== 'object') return null
  const type = event.action
  let value = modern ? (type === 'open_url' ? event.url : event.command) : event.value
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return null
  if (type === 'run_command' || type === 'suggest_command') {
    if (!value.trim()) return null
    if (modern && type === 'run_command' && !value.startsWith('/')) value = '/' + value
    if (!value.trim() || value.length > 256 || (type === 'run_command' && !value.startsWith('/'))) return null
    return { type, value }
  }
  if (type === 'open_url' && value.length <= 2048) {
    try {
      const url = new URL(value)
      if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) return { type, value }
    } catch (_) {}
  }
  return null
}

// Render a length-preserving action mask through the incumbent formatter, including
// translations. Private characters absent from every component replace UTF-16 units
// only in clones; they do not consume the formatter's 4096-unit text budget.
function actionRanges(message, text) {
  const occupied = new Set(text.split('')), ownActions = new Map()
  let count = 0
  function inspect(node, depth) {
    if (!node || typeof node !== 'object' || depth > 8 || ++count > 256) throw Error('Chat traversal limit')
    for (const char of node.toString().split('')) occupied.add(char)
    ownActions.set(node, clickAction(node))
    for (const child of [...(node.extra || []), ...(node.with || [])]) inspect(child, depth + 1)
  }
  inspect(message, 0)
  if (![...ownActions.values()].some(Boolean)) return []
  const markers = new Map(), actionMarkers = new Map(); let nextMarker = 0xe000
  function marker(action) {
    if (actionMarkers.has(action)) return actionMarkers.get(action)
    while (nextMarker <= 0xf8ff && occupied.has(String.fromCharCode(nextMarker))) nextMarker++
    if (nextMarker > 0xf8ff) throw Error('No safe action marker')
    const char = String.fromCharCode(nextMarker++)
    markers.set(char, action); actionMarkers.set(action, char); return char
  }
  function inheritedAction(node, parent) {
    const own = ownActions.get(node), action = own === undefined ? parent : own
    return node.isComponentArray && node.extra?.length ? inheritedAction(node.extra[0], action) : action
  }
  function clone(node, inherited) {
    const action = inheritedAction(node, inherited), char = marker(action)
    const copy = Object.assign(Object.create(Object.getPrototypeOf(node)), node)
    if (node.extra) copy.extra = node.extra.map(child => clone(child, action))
    if (node.with) copy.with = node.with.map(child => clone(child, action))
    copy.toString = function (lang, formatterDepth) {
      const rendered = node.toString.call(copy, lang, formatterDepth)
      if (rendered.length !== node.toString(lang, formatterDepth).length) throw Error('Chat text mismatch')
      // Keep formatting tokens until the parent formatter has applied its text
      // limit. Cleaning children first would pull clipped actions into the mask.
      return rendered.replace(new RegExp(colorPattern + '|[\\s\\S]', 'gi'), unit =>
        unit.length > 1 || markers.has(unit) ? unit : char)
    }
    return copy
  }
  const mask = clean(clone(message, null).toString()), ranges = []
  if (mask.length !== text.length) throw Error('Chat text mismatch')
  for (let i = 0; i < mask.length; i++) {
    const action = markers.get(mask[i])
    if (!action) continue
    const previous = ranges[ranges.length - 1]
    if (previous && previous.end === i && previous.action === action) previous.end++
    else ranges.push({ start: i, end: i + 1, action })
  }
  if (ranges.length > 64) throw Error('Chat action limit')
  return ranges
}

function createJavaChatActions(bot, { clientSessionId, onSession, isCurrent, canInteract }) {
  const registrations = new Map()
  let sessionId = '', disposed = false
  const publish = () => onSession({ clientSessionId, sessionId,
    manualReady: !disposed && !!clientSessionId && !!sessionId && isCurrent() && bot._client?.state === 'play' })
  const reset = () => {
    if (disposed) return
    registrations.clear(); sessionId = randomUUID()
    if (isCurrent()) publish()
  }
  const end = () => {
    if (disposed) return
    registrations.clear(); sessionId = ''; if (isCurrent()) publish()
    dispose()
  }
  function decorate(message) {
    const text = clean(message.toString()), view = { text, clientSessionId, sessionId, spans: [] }
    if (disposed || !clientSessionId || !isCurrent()) return view
    let ranges
    try { ranges = actionRanges(message, text) } catch (_) { return view }
    const actionIds = new Map()
    for (const range of ranges) {
      let actionId = actionIds.get(range.action)
      if (!actionId) { actionId = randomUUID(); actionIds.set(range.action, actionId); registrations.set(actionId, range.action) }
      while (registrations.size > 1024) registrations.delete(registrations.keys().next().value)
      view.spans.push({ start: range.start, end: range.end, actionId,
        type: range.action.type, value: range.action.type === 'run_command' ? '' : range.action.value })
    }
    return view
  }
  function execute(requestSession, actionId, requestClient) {
    if (disposed || !isCurrent() || !canInteract() || bot._client?.state !== 'play' ||
        !clientSessionId || requestClient !== clientSessionId || !sessionId || requestSession !== sessionId) return false
    const action = registrations.get(actionId)
    if (!action || action.type !== 'run_command') return false
    // Consume before sending: uncertain sends must never replay a trade/teleport.
    registrations.delete(actionId)
    const beforeSend = () => !disposed && isCurrent() && canInteract() && bot._client?.state === 'play' && requestSession === sessionId
    try { bot.chat(action.value, { beforeSend }); return true } catch (_) { return false }
  }
  function sendManual(message, requestSession, requestClient) {
    const beforeSend = () => !disposed && isCurrent() && canInteract() && bot._client?.state === 'play' &&
      !!clientSessionId && requestClient === clientSessionId && !!sessionId && requestSession === sessionId
    if (typeof message !== 'string' || !message.trim() || !beforeSend()) return false
    try { bot.chat(message, { beforeSend }); return true } catch (_) { return false }
  }
  function dispose() {
    if (disposed) return
    disposed = true; registrations.clear()
    bot.removeListener('respawn', reset); bot.removeListener('end', end)
    bot._client?.removeListener('start_configuration', reset)
    bot._client?.removeListener('state', publish)
  }
  bot.on('respawn', reset); bot.on('end', end); bot._client?.on('start_configuration', reset)
  bot._client?.on('state', publish)
  reset()
  return { decorate, execute, sendManual, dispose }
}

module.exports = { createJavaChatActions }
