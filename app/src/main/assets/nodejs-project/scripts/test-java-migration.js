'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { readItemEnchantments, attachJavaEnchantments } = require('../botduta/java/enchantments')
const { attachJavaConnectionWatch } = require('../botduta/java/connection-watch')
const { createJavaChatActions } = require('../botduta/java/chat-actions')
const { attachJavaInventoryReadiness } = require('../botduta/java/inventory-readiness')
const { attachNearbyPlayerAlerts } = require('../botduta/java/nearby-players')
const { javaKickReason } = require('../botduta/java/kick-reason')
const { parseVersionRefusal, versionRefusal } = require('../botduta/java/version-hint')

const registry = {
  enchantments: [{ name: 'sharpness' }, { name: 'unbreaking' }],
  enchantmentsByName: { sharpness: {}, unbreaking: {} }
}

test('reads modern Java enchantment components and filters invalid entries', () => {
  const item = {
    name: 'diamond_sword',
    componentMap: new Map([['enchantments', { data: [
      { name: 'minecraft:sharpness', lvl: 5 },
      { id: 1, level: 3 },
      { name: 'minecraft:unknown', lvl: 2 },
      { name: 'minecraft:sharpness', lvl: 0 }
    ] }]])
  }
  assert.deepEqual(readItemEnchantments(item, registry), [
    { name: 'sharpness', lvl: 5 }, { name: 'unbreaking', lvl: 3 }
  ])
})

test('reads stored enchantments from enchanted books', () => {
  const item = {
    name: 'enchanted_book',
    componentMap: new Map([['stored_enchantments', { data: [{ name: 'minecraft:sharpness', lvl: 2 }] }]])
  }
  assert.deepEqual(readItemEnchantments(item, registry), [{ name: 'sharpness', lvl: 2 }])
})

test('enchantment hook preserves the original digTime for legacy items', () => {
  const bot = new EventEmitter()
  const original = () => 123
  bot.digTime = original
  bot.heldItem = { name: 'stone_pickaxe', componentMap: new Map() }
  bot.inventory = { slots: [] }
  bot.getEquipmentDestSlot = () => 0
  attachJavaEnchantments(bot)
  assert.equal(bot.digTime({}), 123)
})

test('connection diagnostics omit packet payloads and clean listeners on login', async () => {
  const client = new EventEmitter()
  client.state = 'login'
  client.version = '1.21.4'
  client.socket = { bytesRead: 12, bytesWritten: 4 }
  const bot = new EventEmitter()
  bot._client = client
  let diagnostic = ''
  const watch = attachJavaConnectionWatch(bot, {
    timeoutMs: 10000,
    diagnosticMs: 1,
    onLog: value => { diagnostic = value }
  })
  assert.equal(watch.getSnapshot().state, 'login')
  assert.equal(watch.getSnapshot().version, '1.21.4')
  client.emit('packet', { password: 'DO_NOT_LOG_THIS' }, { name: 'login_success' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(diagnostic, /login_success/)
  assert.doesNotMatch(diagnostic, /DO_NOT_LOG_THIS|password/)
  bot.emit('login')
  watch.dispose()
  assert.equal(client.listenerCount('packet'), 0)
  assert.equal(bot.listenerCount('end'), 0)
})

test('Java chat actions are session-bound, one-shot, and command-only', () => {
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot._client.state = 'play'
  const sent = []
  bot.chat = (command, options) => { if (!options?.beforeSend || options.beforeSend()) sent.push(command) }
  let session
  const actions = createJavaChatActions(bot, {
    clientSessionId: 'client-session',
    isCurrent: () => true,
    canInteract: () => true,
    onSession: value => { session = value }
  })
  const message = { json: { text: 'Spawn', clickEvent: { action: 'run_command', value: '/spawn' } }, toString: () => 'Spawn' }
  const view = actions.decorate(message)
  assert.equal(view.spans.length, 1)
  assert.equal(actions.execute(session.sessionId, view.spans[0].actionId, 'wrong-client'), false)
  assert.equal(actions.execute(session.sessionId, view.spans[0].actionId, 'client-session'), true)
  assert.deepEqual(sent, ['/spawn'])
  assert.equal(actions.execute(session.sessionId, view.spans[0].actionId, 'client-session'), false)
  actions.dispose()
})

test('inventory readiness defers exactly once until authoritative window items arrive', async () => {
  const client = new EventEmitter()
  const bot = { _client: client }
  const readiness = attachJavaInventoryReadiness(bot)
  let calls = 0
  assert.equal(readiness.defer(() => calls++), true)
  client.emit('window_items', { windowId: 0, items: [] })
  await new Promise(resolve => queueMicrotask(resolve))
  assert.equal(readiness.isReady(), true)
  assert.equal(calls, 1)
  assert.equal(readiness.defer(() => calls++), false)
  assert.equal(calls, 1)
  readiness.dispose()
})

test('nearby-player alerts stay disabled until explicitly enabled', () => {
  const bot = new EventEmitter()
  bot.username = 'DutaBot'
  bot.entity = { id: 1, position: { x: 0, y: 64, z: 0 } }
  bot.entities = {
    2: { id: 2, type: 'player', username: 'OtherPlayer', position: { x: 3, y: 64, z: 0 } }
  }
  bot.players = { OtherPlayer: { uuid: 'player-uuid', entity: bot.entities[2] } }
  let alerts = 0
  const intervals = []
  const timers = {
    now: () => 100000,
    setInterval: fn => { intervals.push(fn); return intervals.length },
    clearInterval: () => {}
  }
  const watcher = attachNearbyPlayerAlerts(bot, { enabled: false, radius: 8 }, () => alerts++, timers)
  bot.emit('spawn')
  assert.equal(alerts, 0)
  watcher.update({ enabled: true, radius: 8 })
  assert.equal(alerts, 1)
  watcher.update({ enabled: false, radius: 8 })
  assert.equal(alerts, 1)
  watcher.dispose()
})



test('Java version hint parses only explicit version refusal messages', () => {
  assert.deepEqual(parseVersionRefusal("Outdated client! I'm still on 1.21.4"), { wanted: '1.21.4' })
  assert.deepEqual(parseVersionRefusal('This server is version 1.20.4, you are using version 1.21.4, please specify the version'), {
    wanted: '1.20.4', used: '1.21.4'
  })
  assert.equal(parseVersionRefusal('Connection closed after 123 seconds'), null)
  assert.equal(parseVersionRefusal('Please use a newer Java runtime'), null)
  assert.deepEqual(parseVersionRefusal('Versi client terlalu lama. Gunakan versi 26.4.'), { wanted: '26.4' })
})

test('Java version hint selects a supported protocol and permits only one auto retry', () => {
  const protocols = { '1.21.4': 769, '1.21.5': 770 }
  const minecraftData = version => protocols[version]
    ? { version: { version: protocols[version] } }
    : null
  minecraftData.versionsByMinecraftVersion = {
    pc: {
      '1.21.4': { version: 769 },
      '1.21.5': { version: 770 }
    }
  }
  const hint = versionRefusal("Outdated client! I'm still on 1.21.5", {
    auto: true, testedVersions: ['1.21.5'], minecraftData
  })
  assert.equal(hint.retryVersion, '1.21.5')
  assert.match(hint.reason, /mencoba versi ini sekali/)
  const manual = versionRefusal("Outdated client! I'm still on 1.21.5", {
    auto: false, testedVersions: ['1.21.5'], minecraftData
  })
  assert.equal(manual.retryVersion, undefined)
  assert.match(manual.reason, /Pilih versi ini/)
})

test('Java kick reason renders Indonesian vanilla translation components', () => {
  assert.equal(javaKickReason({ translate: 'multiplayer.disconnect.outdated_client', with: ['26.4'] }),
    'Versi client terlalu lama. Gunakan versi 26.4.')
  assert.equal(javaKickReason({ translate: 'multiplayer.disconnect.not_whitelisted' }),
    'Akun ini tidak terdaftar di whitelist server.')
})

test('Java kick reason safely handles plain and malformed text', () => {
  assert.equal(javaKickReason('Disconnected by server'), 'Disconnected by server')
  assert.equal(javaKickReason('{not valid json'), '{not valid json')
})


test('redesigned Android UI scripts parse and expose safe Java chat controls', () => {
  const htmlPath = path.resolve(__dirname, '../../index.html')
  const html = fs.readFileSync(htmlPath, 'utf8')
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  assert.ok(scripts.length > 0, 'index.html should contain the app scripts')
  scripts.forEach((match, index) => new vm.Script(match[1], { filename: 'index.html:inline-' + index }))
  assert.match(html, /id="javaChatMessages"/)
  assert.match(html, /javaConnection/)
  assert.match(html, /javaVersionHint/)
  assert.match(html, /versionHintHtml/)
  assert.match(html, /function refreshJavaChat\(\)/)
  assert.match(html, /function executeJavaChatAction\(/)
  assert.match(html, /api\('\/chat\/action'/)
  assert.match(html, /if\(consoleView==='chat'\)refreshJavaChat\(\)/)
})
