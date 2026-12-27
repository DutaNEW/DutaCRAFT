const config = require('./config')
const { delay } = require('../../utils/delay')
const stateManager = require('../../core/state-manager')

// ---------------------------------------------------------------------------
// Auto Miner lurus ke depan
//
// Bot diam di tempat dan menggali lurus mengikuti arah hadapnya, maksimal
// 5 blok (slot 1-5 di depan muka bot, 1 blok di atas kaki). Blok pertama yang bisa
// digali langsung ditambang tanpa peduli jenisnya — cobblestone generator,
// ore generator SkyBlock/OneBlock, atau tunnel lurus semuanya bisa.
//
// Yang dilewati hanya yang memang tidak bisa digali siapa pun: udara, air,
// lava, dan bedrock. Pickaxe terbaik dari inventory dipakai otomatis;
// digTimeoutMs hanya pengaman bila satu penggalian menggantung. Setelah
// maxFailures gagal berurutan, Auto Miner berhenti aman.
// ---------------------------------------------------------------------------

const SKIP_BLOCKS = new Set([
  'air', 'cave_air', 'void_air',
  'water', 'flowing_water', 'lava', 'flowing_lava',
  'bedrock'
])
const MAX_FRONT_BLOCKS = 5
const PICKAXE_PRIORITY = [
  'netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe',
  'stone_pickaxe', 'golden_pickaxe', 'wooden_pickaxe'
]
const pickaxeRank = new Map(PICKAXE_PRIORITY.map((name, index) => [name, index]))

function isUsable(bot) {
  return Boolean(bot && bot._client && !bot._client.ended && bot.entity && bot.entity.position)
}

function waitDelayMs() {
  const value = Number(config.waitDelay)
  return Number.isFinite(value) && value >= 0 ? value : 500
}

function digTimeoutMs() {
  const value = Number(config.digTimeoutMs)
  if (Number.isFinite(value) && value >= 0) return value
  return 15000
}

function maxFailures() {
  const value = Number(config.maxFailures)
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 5
}

function lanePosition(bot, dx, dy, dz) {
  // Pakai kloning posisi bot sendiri (Vec3 asli Mineflayer) supaya blockAt
  // selalu menerima vektor yang dikenal dunia, tanpa bergantung require lain.
  const p = bot.entity.position
  if (p && typeof p.clone === 'function' && typeof p.offset === 'function') {
    try { return p.clone().floored().offset(dx, dy, dz) } catch (_) {}
  }
  return { x: Math.floor(p.x) + dx, y: Math.floor(p.y) + dy, z: Math.floor(p.z) + dz }
}

function frontStep(bot) {
  // Minecraft yaw: 0 = +Z (selatan), PI = -Z, PI/2 = -X, -PI/2 = +X.
  const yaw = Number(bot && bot.entity ? bot.entity.yaw : 0) || 0
  const dx = -Math.sin(yaw)
  const dz = Math.cos(yaw)
  if (Math.abs(dx) >= Math.abs(dz)) return { x: Math.sign(dx) || 1, z: 0 }
  return { x: 0, z: Math.sign(dz) || 1 }
}

function frontLane(bot, dy = 1) {
  if (!isUsable(bot) || typeof bot.blockAt !== 'function') return []
  const step = frontStep(bot)
  const lane = []
  for (let slot = 1; slot <= MAX_FRONT_BLOCKS; slot++) {
    const pos = lanePosition(bot, step.x * slot, dy, step.z * slot)
    let block = null
    try { block = bot.blockAt(pos) } catch (_) {}
    lane.push({ slot, position: pos, block })
  }
  return lane
}

function describeLane(bot) {
  const names = lane => lane.map(entry => `${entry.slot}:${entry.block ? entry.block.name : 'null'}`).join(' ')
  const step = frontStep(bot)
  return `arah x${step.x} z${step.z} | muka: ${names(frontLane(bot, 1))} | kaki: ${names(frontLane(bot, 0))}`
}

function isDiggableTarget(block) {
  if (!block || !block.name) return false
  if (SKIP_BLOCKS.has(block.name)) return false
  if (block.diggable === false) return false
  return true
}

function findTargetBlock(bot) {
  for (const entry of frontLane(bot)) {
    if (isDiggableTarget(entry.block)) return { block: entry.block, slot: entry.slot }
  }
  return null
}

function durabilityRemaining(item) {
  const max = Number(item && item.maxDurability)
  const used = Number(item && item.durabilityUsed)
  if (!Number.isFinite(max) || !Number.isFinite(used)) return 0
  return Math.max(0, max - used)
}

function findPickaxe(bot) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  const pickaxes = bot.inventory.items()
    .filter(item => item && pickaxeRank.has(item.name))
    .sort((a, b) => {
      const rankDiff = pickaxeRank.get(a.name) - pickaxeRank.get(b.name)
      if (rankDiff !== 0) return rankDiff
      return durabilityRemaining(b) - durabilityRemaining(a)
    })
  return pickaxes.length ? pickaxes[0] : null
}

function isInventoryFull(bot) {
  if (!bot || !bot.inventory) return false
  if (typeof bot.inventory.emptySlotCount === 'function') {
    try { return bot.inventory.emptySlotCount() <= 0 } catch (_) {}
  }
  if (Array.isArray(bot.inventory.slots)) {
    return bot.inventory.slots.slice(0, 36).every(slot => slot != null)
  }
  if (typeof bot.inventory.items === 'function') return bot.inventory.items().length >= 36
  return false
}

function blockCenter(block) {
  const p = block.position
  if (p && typeof p.offset === 'function') return p.offset(0.5, 0.5, 0.5)
  return { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 }
}

async function stopDigQuietly(bot) {
  try {
    if (bot && typeof bot.stopDig === 'function') await bot.stopDig()
  } catch (_) {}
}

function registerStopWaiter(bot, resolve) {
  if (!bot._minerStopWaiters) bot._minerStopWaiters = new Set()
  bot._minerStopWaiters.add(resolve)
  return () => bot._minerStopWaiters.delete(resolve)
}

function wakeMiner(bot) {
  if (!bot || !bot._minerStopWaiters) return
  for (const resolve of [...bot._minerStopWaiters]) {
    try { resolve() } catch (_) {}
  }
  bot._minerStopWaiters.clear()
}

async function equipPickaxe(bot, pickaxe) {
  const held = bot.heldItem
  if (held && held.name === pickaxe.name && held.slot === pickaxe.slot) return
  await bot.equip(pickaxe, 'hand')
}

async function mineOnce(bot) {
  if (typeof bot.dig !== 'function') throw new Error('Mineflayer bot.dig() tidak tersedia.')

  const pickaxe = findPickaxe(bot)
  if (!pickaxe) {
    const err = new Error('Pickaxe tidak ditemukan di inventory.')
    err.code = 'MINER_NO_PICKAXE'
    throw err
  }

  const found = findTargetBlock(bot)
  if (!found) return { outcome: 'waiting' }
  const { block, slot } = found

  if (isInventoryFull(bot)) {
    const err = new Error('Inventory penuh.')
    err.code = 'MINER_INVENTORY_FULL'
    throw err
  }

  await equipPickaxe(bot, pickaxe)
  if (!isUsable(bot)) {
    const err = new Error('Bot terputus sebelum menggali.')
    err.code = 'MINER_STOPPED'
    throw err
  }

  if (typeof bot.lookAt === 'function') await bot.lookAt(blockCenter(block), true)

  if (typeof bot.canDigBlock === 'function') {
    let reachable = true
    try { reachable = await bot.canDigBlock(block) } catch (_) { reachable = true }
    if (reachable === false) {
      const err = new Error(`Blok ${block.name} di slot ${slot} tidak terjangkau atau terhalang.`)
      err.code = 'MINER_UNREACHABLE'
      throw err
    }
  }

  let digPromise
  try {
    digPromise = Promise.resolve(bot.dig(block))
  } catch (err) {
    digPromise = Promise.reject(err)
  }
  let digError = null
  const digBranch = digPromise.then(
    () => 'mined',
    err => { digError = err; return 'error' }
  )

  const branches = [digBranch]
  let timeoutId = null
  const timeout = digTimeoutMs()
  if (timeout > 0) {
    branches.push(new Promise(resolve => {
      timeoutId = setTimeout(() => resolve('timeout'), timeout)
    }))
  }

  let resolveStop
  const stopBranch = new Promise(resolve => { resolveStop = resolve })
  branches.push(stopBranch.then(() => 'stopped'))
  const unregisterStop = registerStopWaiter(bot, resolveStop)

  let result
  try {
    result = await Promise.race(branches)
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
    unregisterStop()
  }

  if (result === 'stopped') {
    await stopDigQuietly(bot)
    return { outcome: 'stopped', blockName: block.name, slot }
  }

  if (result === 'timeout') {
    await stopDigQuietly(bot)
    const err = new Error(`Penggalian ${block.name} (slot ${slot}) tidak selesai dalam ${timeout} ms.`)
    err.code = 'MINER_DIG_TIMEOUT'
    throw err
  }

  if (result === 'error') throw digError || new Error(`Gagal menggali ${block.name}.`)

  return { outcome: 'mined', blockName: block.name, slot }
}

async function startMiner(bot) {
  if (!config.enabled) return console.log('[MINER] Fitur dinonaktifkan di features/miner/config.js.')
  if (!isUsable(bot)) return
  if (bot.minerRunning) return console.log(`[${bot.username}] Auto Miner sudah berjalan.`)

  bot.minerRunning = true
  stateManager.setFeature(bot.username, 'miner', true)
  console.log(`[${bot.username}] Auto Miner dimulai. Arah: depan (maks ${MAX_FRONT_BLOCKS} blok), blok apa pun yang bisa digali.`)

  let mined = 0
  let waitingLogged = false
  try {
    let failedDig = 0
    while (bot.minerRunning && isUsable(bot)) {
      try {
        const result = await mineOnce(bot)
        if (result.outcome === 'stopped' || !bot.minerRunning) break
        if (result.outcome === 'waiting') {
          if (!waitingLogged) {
            console.log(`[${bot.username}] Auto Miner menunggu blok di depan. ${describeLane(bot)}`)
            waitingLogged = true
          }
          await delay(waitDelayMs())
          continue
        }
        // Diagnostik menunggu hanya sekali per sesi (pertama kali jalur
        // kosong); setelah blok pertama tergali tidak dicetak ulang agar
        // log tidak spam tiap generator mengisi ulang blok.

        failedDig = 0
        mined++
        if (mined === 1) {
          console.log(`[${bot.username}] Auto Miner | blok pertama tergali: ${result.blockName} (slot ${result.slot}).`)
        }
        if (mined % 100 === 0) {
          console.log(`[${bot.username}] Auto Miner | total ${mined} blok (terakhir: ${result.blockName}).`)
        }
        await delay(waitDelayMs())
      } catch (err) {
        if (!bot.minerRunning || !isUsable(bot)) break
        if (err.code === 'MINER_STOPPED') break
        if (err.code === 'MINER_NO_PICKAXE') {
          console.error(`[${bot.username}] Pickaxe tidak ditemukan atau habis. Auto Miner dihentikan; masukkan pickaxe lalu jalankan miner kembali.`)
          bot.minerRunning = false
          break
        }
        if (err.code === 'MINER_INVENTORY_FULL') {
          console.error(`[${bot.username}] Inventory penuh. Auto Miner dihentikan; kosongkan inventory lalu jalankan miner kembali.`)
          bot.minerRunning = false
          break
        }

        failedDig++
        const limit = maxFailures()
        console.error(`[${bot.username}] Gali gagal (${failedDig}${limit ? '/' + limit : ''}): ${err.message}`)
        if (limit > 0 && failedDig >= limit) {
          console.error(`[${bot.username}] Batas gagal gali tercapai. Auto Miner dihentikan; periksa posisi, arah hadap, dan pickaxe lalu jalankan kembali.`)
          bot.minerRunning = false
          break
        }
        await delay(waitDelayMs())
      }
    }
  } finally {
    bot.minerRunning = false
    console.log(`[${bot.username}] Auto Miner berhenti. Total ${mined} blok.`)
  }
}

function stopMiner(bot) {
  if (!bot) return
  bot.minerRunning = false
  try { stateManager.setFeature(bot.username, 'miner', false) } catch (_) {}
  wakeMiner(bot)
  stopDigQuietly(bot)
}

module.exports = {
  startMiner,
  stopMiner,
  mineOnce,
  findTargetBlock,
  findPickaxe,
  frontLane,
  frontStep,
  isDiggableTarget,
  isInventoryFull,
  describeLane
}
