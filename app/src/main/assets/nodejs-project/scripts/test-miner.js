// Uji mock Auto Miner lurus ke depan (tanpa server Minecraft).
//
// Fokus: jalur depan maksimal 5 blok setinggi muka, blok pertama yang bisa
// digali diambil tanpa peduli jenisnya (cocok untuk ore generator), pickaxe
// terbaik dipakai otomatis, dan kegagalan berhenti aman pada batasnya.
'use strict'

const assert = require('assert')
const { EventEmitter } = require('events')

const statePath = require.resolve('../botduta/core/state-manager')
require.cache[statePath] = {
  id: statePath,
  filename: statePath,
  loaded: true,
  exports: {
    setFeature() {},
    getResumeState() { return { attack: false, autobuy: false, fishing: false, macro: false, miner: false, manualStop: false } }
  }
}

const configPath = require.resolve('../botduta/features/miner/config')
const mockConfig = {
  enabled: true,
  waitDelay: 10,
  digTimeoutMs: 60,
  maxFailures: 2
}
require.cache[configPath] = {
  id: configPath,
  filename: configPath,
  loaded: true,
  exports: mockConfig
}

const engine = require('../botduta/features/miner/engine')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeBlock(name, x, y, z) {
  return {
    name,
    position: {
      x, y, z,
      offset(dx, dy, dz) { return { x: x + dx, y: y + dy, z: z + dz } }
    }
  }
}

function mockVec(x, y, z) {
  return {
    x, y, z,
    clone() { return mockVec(x, y, z) },
    floored() { return mockVec(Math.floor(x), Math.floor(y), Math.floor(z)) },
    offset(dx, dy, dz) { return mockVec(x + dx, y + dy, z + dz) }
  }
}

function mockBot() {
  const bot = new EventEmitter()
  bot.username = 'MasMinyok'
  bot._client = { ended: false }
  bot.entity = { position: mockVec(0.5, 64, 0.5), yaw: 0 }
  bot.minerRunning = false
  bot.heldItem = null
  bot.digCalls = 0
  bot.stopDigCalls = 0
  bot._emptySlots = 9
  bot._blocks = new Map()

  const wooden = { name: 'wooden_pickaxe', slot: 5, count: 1, maxDurability: 59, durabilityUsed: 0 }
  const iron = { name: 'iron_pickaxe', slot: 6, count: 1, maxDurability: 250, durabilityUsed: 100 }
  const diamond = { name: 'diamond_pickaxe', slot: 7, count: 1, maxDurability: 1561, durabilityUsed: 0 }
  bot._items = [wooden, iron, diamond]
  bot._wooden = wooden
  bot._iron = iron
  bot._diamond = diamond

  bot.inventory = {
    items: () => bot._items.slice(),
    emptySlotCount: () => bot._emptySlots
  }
  bot.equip = async item => { bot.heldItem = item }
  bot.lookAt = async point => { bot._lookedAt = point }
  bot.canDigBlock = () => true
  bot.stopDig = async () => { bot.stopDigCalls++ }
  bot.blockAt = pos => {
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
    return bot._blocks.get(key) || makeBlock('air', Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  }
  bot.setBlock = (name, x, y, z) => bot._blocks.set(`${x},${y},${z}`, makeBlock(name, x, y, z))
  bot.dig = async block => {
    bot.digCalls++
    const p = block.position
    bot._blocks.set(`${p.x},${p.y},${p.z}`, makeBlock('air', p.x, p.y, p.z))
    if (bot._respawnMs) {
      const name = block.name
      setTimeout(() => bot.setBlock(name, p.x, p.y, p.z), bot._respawnMs)
    }
  }
  return bot
}

async function main() {
  // -- M1: jalur depan, lewati udara/cairan/bedrock, ambil ore di slot 4 -----
  const b1 = mockBot()
  b1.setBlock('air', 0, 65, 1)
  b1.setBlock('water', 0, 65, 2)
  b1.setBlock('bedrock', 0, 65, 3)
  b1.setBlock('diamond_ore', 0, 65, 4)
  b1.setBlock('cobblestone', 0, 65, 5)
  assert.deepStrictEqual(engine.frontStep(b1), { x: 0, z: 1 })
  b1.entity.yaw = Math.PI
  assert.deepStrictEqual(engine.frontStep(b1), { x: 0, z: -1 })
  b1.entity.yaw = 0
  const found = engine.findTargetBlock(b1)
  assert.strictEqual(found.slot, 4)
  assert.strictEqual(found.block.name, 'diamond_ore')
  assert.strictEqual(engine.isDiggableTarget(makeBlock('lava', 0, 65, 1)), false)
  assert.strictEqual(engine.isDiggableTarget(makeBlock('iron_ore', 0, 65, 1)), true)
  assert.ok(engine.describeLane(b1).includes('4:diamond_ore'), engine.describeLane(b1))
  console.log('PASS M1 jalur depan 1-5, bebas jenis blok, skip udara/cairan/bedrock')

  // -- M2: pickaxe terbaik terpilih dan terpasang ----------------------------
  assert.strictEqual(engine.findPickaxe(b1), b1._diamond)
  const r2 = await engine.mineOnce(b1)
  assert.strictEqual(r2.outcome, 'mined')
  assert.strictEqual(r2.blockName, 'diamond_ore')
  assert.strictEqual(b1.heldItem, b1._diamond)
  assert.ok(b1._lookedAt && b1._lookedAt.z > 3)
  console.log('PASS M2 pickaxe diamond dipakai, ore di slot 4 berhasil digali')

  // -- M3: jalur kosong -> waiting, bukan error ------------------------------
  const b3 = mockBot()
  assert.strictEqual((await engine.mineOnce(b3)).outcome, 'waiting')
  console.log('PASS M3 tidak ada blok di depan berarti waiting')

  // -- M4: tanpa pickaxe -> berhenti dengan kode jelas -----------------------
  const b4 = mockBot()
  b4._items = []
  b4.setBlock('cobblestone', 0, 65, 1)
  await assert.rejects(engine.mineOnce(b4), err => err.code === 'MINER_NO_PICKAXE')
  console.log('PASS M4 tanpa pickaxe berhenti aman')

  // -- M5: inventory penuh -> berhenti, tidak menggali -----------------------
  const b5 = mockBot()
  b5._emptySlots = 0
  b5.setBlock('cobblestone', 0, 65, 1)
  await assert.rejects(engine.mineOnce(b5), err => err.code === 'MINER_INVENTORY_FULL')
  assert.strictEqual(b5.digCalls, 0)
  console.log('PASS M5 inventory penuh tidak menggali')

  // -- M6: loop terus-menerus saat generator mengisi ulang -------------------
  const b6 = mockBot()
  b6._respawnMs = 15
  b6.setBlock('cobblestone', 0, 65, 1)
  const started = engine.startMiner(b6)
  await wait(220)
  assert.ok(b6.digCalls >= 3, `digCalls=${b6.digCalls}`)
  engine.stopMiner(b6)
  await Promise.race([
    started,
    wait(400).then(() => { throw new Error('startMiner tidak berhenti setelah stopMiner') })
  ])
  assert.strictEqual(b6.minerRunning, false)
  console.log('PASS M6 loop generator berjalan dan stop responsif')

  // -- M7: gagal berurutan berhenti pada batas --------------------------------
  const b7 = mockBot()
  b7.setBlock('stone', 0, 65, 1)
  b7.dig = async () => { b7.digCalls++; throw new Error('block changed') }
  await engine.startMiner(b7)
  assert.strictEqual(b7.minerRunning, false)
  assert.ok(b7.digCalls >= 2, `digCalls=${b7.digCalls}`)
  console.log('PASS M7 gagal gali berulang berhenti pada batas')

  // -- M8: gali menggantung -> timeout dan stopDig ---------------------------
  const b8 = mockBot()
  b8.setBlock('obsidian', 0, 65, 1)
  b8.dig = () => { b8.digCalls++; return new Promise(() => {}) }
  await assert.rejects(engine.mineOnce(b8), err => err.code === 'MINER_DIG_TIMEOUT')
  assert.ok(b8.stopDigCalls >= 1)
  console.log('PASS M8 gali menggantung kena timeout')

  console.log('\nALL PASS')
}

main().catch(err => {
  console.error('FAIL', err)
  process.exit(1)
})
