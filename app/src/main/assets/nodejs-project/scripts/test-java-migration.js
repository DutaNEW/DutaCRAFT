'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readItemEnchantments, attachJavaEnchantments } = require('../botduta/java/enchantments')
const { attachJavaConnectionWatch } = require('../botduta/java/connection-watch')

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
  client.emit('packet', { password: 'DO_NOT_LOG_THIS' }, { name: 'login_success' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(diagnostic, /login_success/)
  assert.doesNotMatch(diagnostic, /DO_NOT_LOG_THIS|password/)
  bot.emit('login')
  watch.dispose()
  assert.equal(client.listenerCount('packet'), 0)
  assert.equal(bot.listenerCount('end'), 0)
})
