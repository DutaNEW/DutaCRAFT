'use strict'
/*
 * DutaCRAFT Android Runtime 0.4.2
 * ------------------------------
 * Jembatan antara aplikasi Android (WebView UI di assets/index.html) dan
 * engine bot yang ada di folder botduta/.
 *
 * Berbeda dengan versi 0.3.x (probe), file ini TIDAK membuat koneksi
 * Mineflayer sendiri-sendiri. Ia memasang seluruh engine asli:
 *   - AutoLogin/Auth            (features/autologin)
 *   - Auto Attack               (features/attack)
 *   - Auto Fishing              (features/fishing)
 *   - Macro Quantum Storage     (features/macro)
 *   - Auto Buy + Auto Storage   (features/autobuy + storage)
 *   - Smart Reconnect + Resume  (core/resume-manager, core/state-manager)
 *   - Important Chat            (features/chat)
 * lalu mengeksposnya lewat HTTP API lokal 127.0.0.1:3210 untuk UI:
 *   profil bot (add/edit/hapus), konfigurasi global, toggle fitur per bot,
 *   console + log streaming, dan quick chat.
 *
 * Penyimpanan (semua di folder privat aplikasi Android / filesDir):
 *   botduta-bots.json      profil bot (termasuk password server)
 *   botduta-settings.json  seluruh konfigurasi global dari menu Config
 *   botduta-console.log    salinan log console (maks. diputar manual)
 *   botduta/data/state/    state resume per username (oleh state-manager)
 *
 * Folder data dipilih dari argv[2] (dikirim Kotlin = filesDir), lalu
 * env BOTDUTA_DATA_DIR / HOME, terakhir folder project ini sendiri
 * (mode desktop untuk pengujian).
 */

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const net = require('net')
const https = require('https')
const dns = require('dns').promises
const util = require('util')

const APP_VERSION = '0.4.3'
const API_PORT = 3210

function pickDataDir() {
  const fromArgv = process.argv[2]
  if (fromArgv && (fromArgv.startsWith('/') || fromArgv.startsWith('./') || fromArgv.startsWith('../'))) return path.resolve(fromArgv)
  if (process.env.BOTDUTA_DATA_DIR) return path.resolve(process.env.BOTDUTA_DATA_DIR)
  if (process.env.HOME) return process.env.HOME
  return __dirname
}
const dataDir = pickDataDir()
const botsFile = path.join(dataDir, 'botduta-bots.json')
const settingsFile = path.join(dataDir, 'botduta-settings.json')
const consoleLogFile = path.join(dataDir, 'botduta-console.log')
const botdutaDir = path.join(__dirname, 'botduta')

// Java-only helpers ported from MC-APK; Bedrock modules are intentionally excluded.
const { attachJavaConnectionWatch } = require('./botduta/java/connection-watch')
const { attachJavaEnchantments } = require('./botduta/java/enchantments')
const { createJavaChatActions } = require('./botduta/java/chat-actions')
const { attachJavaInventoryReadiness } = require('./botduta/java/inventory-readiness')
const { attachNearbyPlayerAlerts } = require('./botduta/java/nearby-players')
const { javaKickReason } = require('./botduta/java/kick-reason')
const { versionRefusal: javaVersionRefusal } = require('./botduta/java/version-hint')

try { fs.mkdirSync(dataDir, { recursive: true }) } catch (_) {}

// Token autentikasi API lokal (per instalasi, hanya di folder privat
// aplikasi). Kotlin (MainActivity/BotRuntimeService) membuat file yang sama
// lebih dulu agar token bisa disuntikkan ke WebView; Node membuatnya sendiri
// bila dijalankan langsung (mode desktop/pengujian).
function loadOrCreateApiToken() {
  const tokenFile = path.join(dataDir, 'api-token.txt')
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim()
    if (existing.length >= 32) return existing
  } catch (_) {}
  const created = crypto.randomBytes(32).toString('hex')
  try { fs.writeFileSync(tokenFile, created + '\n', { mode: 0o600 }) } catch (e) { console.error('[API] Gagal menulis token:', e.message) }
  return created
}
const API_TOKEN = loadOrCreateApiToken()
function isApiAuthorized(req) {
  const header = String(req.headers.authorization || '')
  const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : String(req.headers['x-botduta-token'] || '')
  if (!presented || presented.length !== API_TOKEN.length) return false
  try { return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(API_TOKEN)) } catch (_) { return false }
}

// ---------------------------------------------------------------------------
// Dependensi runtime (dibundel CI dari package.json root project ini)
// ---------------------------------------------------------------------------
let mineflayer = null
let minecraftProtocol = null
let vec3 = null
const dependencyErrors = {}
try { mineflayer = require('mineflayer') } catch (e) { dependencyErrors.mineflayer = e.message }
try { minecraftProtocol = require('minecraft-protocol') } catch (e) { dependencyErrors['minecraft-protocol'] = e.message }
try { vec3 = require('vec3') } catch (e) { dependencyErrors.vec3 = e.message }

// ---------------------------------------------------------------------------
// Penangkapan console -> buffer log untuk halaman Console di aplikasi.
// Semua engine botduta memakai console.log/warn/error, jadi cukup timpa
// console global SEBELUM engine dijalankan.
// ---------------------------------------------------------------------------
const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console)
}
const logBuffer = []
const logCollectors = new Set()
let logSeq = 0
let logEmitCounter = 0

// Timestamp tampilan log mengikuti zona waktu HP (waktu lokal device),
// bukan UTC seperti toISOString(). Format tetap ISO-like
// (YYYY-MM-DDTHH:mm:ss+hh:mm) supaya pemotong jam di UI dan "Salin
// catatan" (slice 11-19) tidak berubah. Offset diperoleh dari
// getTimezoneOffset() sistem, jadi mengikuti setting zona waktu HP
// tanpa perlu database zona waktu ICU di Node Mobile. Timestamp mesin
// (heartbeat/processStartedAt) sengaja tetap ISO UTC.
function logTimestamp() {
  const d = new Date()
  const pad = (n, l = 2) => String(n).padStart(l, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absOff = Math.abs(offsetMin)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`
}

function emitLog(level, args) {
  const message = util.format(...args)
  const entry = { seq: ++logSeq, time: logTimestamp(), level, kind: 'log', message }
  logBuffer.push(entry)
  if (logBuffer.length > 1500) logBuffer.splice(0, logBuffer.length - 1500)
  for (const collector of logCollectors) {
    try { collector.push(message) } catch (_) {}
  }
  const clock = entry.time.slice(11, 19)
  if (level === 'error') originalConsole.error(`[${clock}] ${message}`)
  else if (level === 'warn') originalConsole.warn(`[${clock}] ${message}`)
  else originalConsole.log(`[${clock}] ${message}`)

  appendLogFile(entry)
}

function appendLogFile(entry) {
  // Salinan persisten (best effort). Diputar bila >2MB agar tidak tumbuh terus.
  try {
    fs.appendFileSync(consoleLogFile, `${entry.time} [${entry.level.toUpperCase()}] ${entry.message}\n`)
    if (++logEmitCounter % 200 === 0) {
      const stat = fs.statSync(consoleLogFile)
      if (stat.size > 2 * 1024 * 1024) fs.writeFileSync(consoleLogFile, '')
    }
  } catch (_) {}
}

function pushChatEntry(username, text) {
  if (!text) return
  const entry = { seq: ++logSeq, time: logTimestamp(), level: 'chat', kind: 'chat', bot: username, message: `[${username}] ${text}` }
  logBuffer.push(entry)
  if (logBuffer.length > 1500) logBuffer.splice(0, logBuffer.length - 1500)
  appendLogFile(entry)
}
console.log = (...args) => emitLog('info', args)
console.info = (...args) => emitLog('info', args)
console.warn = (...args) => emitLog('warn', args)
console.error = (...args) => emitLog('error', args)
console.debug = (...args) => emitLog('debug', args)

process.on('uncaughtException', err => {
  try { console.error('[RUNTIME] uncaughtException:', err && err.stack || err) } catch (_) {}
})
process.on('unhandledRejection', err => {
  try { console.error('[RUNTIME] unhandledRejection:', err && err.stack || err) } catch (_) {}
})

// ---------------------------------------------------------------------------
// Konfigurasi global (menu Config). Default mengikuti BotDUTA v2.13.0 persis.
// ---------------------------------------------------------------------------
function defaultSettings() {
  return {
    app: {
      minecraftVersion: false, // false = deteksi otomatis dari server
      auth: 'offline',
      webhookUrl: '',
      importantChatKeywords: []
    },
    features: {
      autoReconnect: true,
      autoLogin: true,
      importantChat: false,
      discordWebhook: false,
      macro: true,
      autoFishing: true,
      autoMiner: true,
      autoAttack: true,
      autoBuy: true
    },
    attack: {
      enabled: true,
      range: 3.2,
      scanInterval: 250,
      attackCooldown: 650,
      lookAtTarget: true,
      weaponPriority: [
        'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
        'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe', 'trident'
      ],
      hostileMobs: [
        'zombie', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'wither_skeleton',
        'creeper', 'spider', 'cave_spider', 'witch', 'slime', 'magma_cube',
        'enderman', 'silverfish', 'endermite', 'phantom', 'blaze', 'ghast',
        'guardian', 'elder_guardian', 'shulker', 'vindicator', 'evoker', 'pillager',
        'ravager', 'vex', 'hoglin', 'zoglin', 'piglin_brute', 'warden', 'breeze'
      ]
    },
    autobuy: {
      enabled: true,
      interval: 10 * 60 * 1000,
      minimumShard: 1500,
      shardCommand: '/shard',
      shopCommand: '/shardshop',
      itemSlot: 17,
      responseTimeout: 8000,
      windowTimeout: 10000,
      afterCommandDelay: 500,
      afterPurchaseDelay: 1200,
      verificationDelay: 700,
      maxPurchasesPerCycle: 100
    },
    storage: {
      enabled: true,
      itemName: 'spawner',
      keepItemCount: 1,
      searchRadius: 4,
      maxContainersToCheck: 32
    },
    fishing: {
      enabled: true,
      rodName: 'fishing_rod',
      retryDelay: 5000,
      actionDelay: 1000,
      castTimeoutMs: 60000,
      maxCastFailures: 5
    },
    miner: {
      enabled: true,
      waitDelay: 500,
      digTimeoutMs: 15000,
      maxFailures: 5
    },
    macro: {
      enabled: true,
      storageBlock: 'red_glazed_terracotta',
      clickSlot: 17,
      command: '/sell all',
      delayOpen: 1000,
      delayAction: 1000,
      delayRetry: 1000,
      cursorDistance: 4
    },
    reconnect: {
      initialDelay: 5000,
      maxDelay: 60000,
      multiplier: 2,
      stableConnectionMs: 30000
    },
    // Daftar pola di bawah disalin dari FALLBACK_* di
    // botduta/features/autologin/engine.js (sumber utama) — jaga selalu sama.
    autologin: {
      promptDetectionTimeout: 30000,
      responseTimeout: 30000,
      moveDelay: 4000,
      loadDelay: 10000,
      randomMoveDelay: 1500,
      minCommandDelayMs: 2000,
      registerCommand: '/register {password}',
      loginCommand: '/login {password}',
      registerPromptPatterns: [
        '\\bnot registered\\b',
        '\\bunregistered\\b',
        '\\b(register|registration)\\b.{0,80}\\b(/register|password|account)\\b',
        '\\b(please|must|need to|you need to)\\b.{0,50}\\b(register|registration)\\b',
        '\\b/register\\b',
        '\\bbelum terdaftar\\b',
        '\\bregister\\b',
        'silakan.{0,40}daftar',
        'belum.{0,20}daftar',
        'daftar terlebih dahulu',
        'daftar dulu',
        'buat.{0,20}akun',
        '\\bpendaftaran\\b'
      ],
      loginPromptPatterns: [
        'you need to use\\s*/login',
        '\\b(login|log in|sign in)\\b.{0,80}\\b(/login|password|account)\\b',
        '\\b(please|must|need to|you need to)\\b.{0,50}\\b(login|log in|sign in)\\b',
        '\\b/login\\b',
        '\\blogin\\b',
        'silakan.{0,40}(login|masuk)',
        'masuk dengan.{0,30}password',
        '(login|masuk) terlebih dahulu',
        'ketik.{0,30}/login',
        'gunakan.{0,30}/login',
        'sudah punya akun.{0,60}login'
      ],
      successPatterns: [
        'if you do not want to login next time',
        'successfully registered',
        'registration successful',
        'registered successfully',
        'you are now registered',
        'account created',
        'successfully logged in',
        'login successful',
        'successfully authenticated',
        'welcome back',
        'berhasil mendaftar',
        'pendaftaran berhasil',
        'berhasil masuk',
        'login berhasil',
        'logged in successfully',
        'authentication successful',
        'you are now logged in',
        'already logged in',
        'already logged',
        'sudah login',
        'berhasil login',
        'login sukses',
        'sukses login',
        'selamat datang kembali',
        'autentikasi berhasil',
        'anda sudah login',
        'kamu sudah login',
        'password benar',
        'kata sandi benar',
        'berhasil terdaftar'
      ]
    },
    webhook: {
      enabled: false,
      defaultColor: 3447003
    }
  }
}

function asBool(value, fallback) { return typeof value === 'boolean' ? value : fallback }
function asNum(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}
function asStr(value, fallback) { return typeof value === 'string' ? value : fallback }
function asStrArray(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  return value.map(v => String(v)).filter(v => v.length > 0)
}

function sanitizeSettings(raw) {
  const d = defaultSettings()
  const s = raw && typeof raw === 'object' ? raw : {}
  const app = s.app || {}
  const f = s.features || {}
  const atk = s.attack || {}
  const buy = s.autobuy || {}
  const sto = s.storage || {}
  const fish = s.fishing || {}
  const mnr = s.miner || {}
  const mac = s.macro || {}
  const rec = s.reconnect || {}
  const auth = s.autologin || {}
  const wh = s.webhook || {}
  // Pola auth adalah detektor tambahan: gabungkan default + tersimpan agar
  // pola baru tetap bekerja pada instalasi lama, dan array kosong di file
  // lama tidak mematikan deteksi login. Timeout <= 0 dianggap tidak valid
  // (form bisa menyimpan 0 untuk kolom kosong) -> pakai default.
  const unionPatterns = (...lists) => [...new Set(lists.flatMap(l => asStrArray(l, [])))]
  const posTimeout = (v, fb, min, max) => (Number(v) > 0 ? asNum(v, fb, min, max) : fb)

  let mcVersion = app.minecraftVersion
  if (mcVersion === 'auto' || mcVersion === '' || mcVersion == null) mcVersion = false
  else if (mcVersion !== false) mcVersion = String(mcVersion)

  return {
    app: {
      minecraftVersion: mcVersion,
      auth: app.auth === 'microsoft' ? 'microsoft' : 'offline',
      webhookUrl: '',
      importantChatKeywords: []
    },
    features: {
      autoReconnect: asBool(f.autoReconnect, d.features.autoReconnect),
      autoLogin: asBool(f.autoLogin, d.features.autoLogin),
      importantChat: false,
      discordWebhook: false,
      macro: asBool(f.macro, d.features.macro),
      autoFishing: asBool(f.autoFishing, d.features.autoFishing),
      autoMiner: asBool(f.autoMiner, d.features.autoMiner),
      autoAttack: asBool(f.autoAttack, d.features.autoAttack),
      autoBuy: asBool(f.autoBuy, d.features.autoBuy)
    },
    attack: {
      enabled: asBool(atk.enabled, d.attack.enabled),
      range: asNum(atk.range, d.attack.range, 0.5, 32),
      scanInterval: asNum(atk.scanInterval, d.attack.scanInterval, 25, 10000),
      attackCooldown: asNum(atk.attackCooldown, d.attack.attackCooldown, 0, 10000),
      lookAtTarget: asBool(atk.lookAtTarget, d.attack.lookAtTarget),
      weaponPriority: asStrArray(atk.weaponPriority, d.attack.weaponPriority),
      hostileMobs: asStrArray(atk.hostileMobs, d.attack.hostileMobs)
    },
    autobuy: {
      enabled: asBool(buy.enabled, d.autobuy.enabled),
      interval: asNum(buy.interval, d.autobuy.interval, 5000, 86400000),
      minimumShard: asNum(buy.minimumShard, d.autobuy.minimumShard, 0, 1000000000),
      shardCommand: asStr(buy.shardCommand, d.autobuy.shardCommand),
      shopCommand: asStr(buy.shopCommand, d.autobuy.shopCommand),
      itemSlot: Math.round(asNum(buy.itemSlot, d.autobuy.itemSlot, 0, 500)),
      responseTimeout: asNum(buy.responseTimeout, d.autobuy.responseTimeout, 500, 120000),
      windowTimeout: asNum(buy.windowTimeout, d.autobuy.windowTimeout, 500, 120000),
      afterCommandDelay: asNum(buy.afterCommandDelay, d.autobuy.afterCommandDelay, 0, 60000),
      afterPurchaseDelay: asNum(buy.afterPurchaseDelay, d.autobuy.afterPurchaseDelay, 0, 60000),
      verificationDelay: asNum(buy.verificationDelay, d.autobuy.verificationDelay, 0, 60000),
      maxPurchasesPerCycle: Math.round(asNum(buy.maxPurchasesPerCycle, d.autobuy.maxPurchasesPerCycle, 1, 10000))
    },
    storage: {
      enabled: asBool(sto.enabled, d.storage.enabled),
      itemName: asStr(sto.itemName, d.storage.itemName),
      keepItemCount: Math.round(asNum(sto.keepItemCount, d.storage.keepItemCount, 0, 1000)),
      searchRadius: asNum(sto.searchRadius, d.storage.searchRadius, 1, 64),
      maxContainersToCheck: Math.round(asNum(sto.maxContainersToCheck, d.storage.maxContainersToCheck, 1, 256))
    },
    fishing: {
      enabled: asBool(fish.enabled, d.fishing.enabled),
      rodName: asStr(fish.rodName, d.fishing.rodName),
      retryDelay: asNum(fish.retryDelay, d.fishing.retryDelay, 100, 300000),
      actionDelay: asNum(fish.actionDelay, d.fishing.actionDelay, 0, 60000),
      castTimeoutMs: Math.round(asNum(fish.castTimeoutMs, d.fishing.castTimeoutMs, 0, 300000)),
      maxCastFailures: Math.round(asNum(fish.maxCastFailures, d.fishing.maxCastFailures, 0, 100))
    },
    miner: {
      enabled: asBool(mnr.enabled, d.miner.enabled),
      waitDelay: asNum(mnr.waitDelay, d.miner.waitDelay, 0, 60000),
      digTimeoutMs: Math.round(asNum(mnr.digTimeoutMs, d.miner.digTimeoutMs, 0, 300000)),
      maxFailures: Math.round(asNum(mnr.maxFailures, d.miner.maxFailures, 0, 100))
    },
    macro: {
      enabled: asBool(mac.enabled, d.macro.enabled),
      storageBlock: asStr(mac.storageBlock, d.macro.storageBlock),
      clickSlot: Math.round(asNum(mac.clickSlot, d.macro.clickSlot, 0, 500)),
      command: asStr(mac.command, d.macro.command),
      delayOpen: asNum(mac.delayOpen, d.macro.delayOpen, 0, 60000),
      delayAction: asNum(mac.delayAction, d.macro.delayAction, 0, 60000),
      delayRetry: asNum(mac.delayRetry, d.macro.delayRetry, 0, 60000),
      cursorDistance: asNum(mac.cursorDistance, d.macro.cursorDistance, 1, 32)
    },
    reconnect: {
      initialDelay: asNum(rec.initialDelay, d.reconnect.initialDelay, 100, 3600000),
      maxDelay: asNum(rec.maxDelay, d.reconnect.maxDelay, 100, 86400000),
      multiplier: asNum(rec.multiplier, d.reconnect.multiplier, 1, 10),
      stableConnectionMs: asNum(rec.stableConnectionMs, d.reconnect.stableConnectionMs, 0, 86400000)
    },
    autologin: {
      promptDetectionTimeout: posTimeout(auth.promptDetectionTimeout, d.autologin.promptDetectionTimeout, 30000, 300000),
      responseTimeout: posTimeout(auth.responseTimeout, d.autologin.responseTimeout, 30000, 600000),
      moveDelay: asNum(auth.moveDelay, d.autologin.moveDelay, 0, 120000),
      loadDelay: asNum(auth.loadDelay, d.autologin.loadDelay, 0, 300000),
      randomMoveDelay: asNum(auth.randomMoveDelay, d.autologin.randomMoveDelay, 0, 120000),
      minCommandDelayMs: asNum(auth.minCommandDelayMs, d.autologin.minCommandDelayMs, 2000, 60000),
      registerCommand: asStr(auth.registerCommand, d.autologin.registerCommand),
      loginCommand: asStr(auth.loginCommand, d.autologin.loginCommand),
      registerPromptPatterns: unionPatterns(d.autologin.registerPromptPatterns, auth.registerPromptPatterns),
      loginPromptPatterns: unionPatterns(d.autologin.loginPromptPatterns, auth.loginPromptPatterns),
      successPatterns: unionPatterns(d.autologin.successPatterns, auth.successPatterns)
    },
    webhook: {
      enabled: false,
      defaultColor: Math.round(asNum(wh.defaultColor, d.webhook.defaultColor, 0, 16777215))
    }
  }
}

function loadSettings() {
  try {
    if (fs.existsSync(settingsFile)) return sanitizeSettings(JSON.parse(fs.readFileSync(settingsFile, 'utf8')))
  } catch (e) {
    console.error('[SETTINGS] Gagal membaca konfigurasi tersimpan, memakai default:', e.message)
  }
  return sanitizeSettings(null)
}
function saveSettingsFile() {
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), { mode: 0o600 })
}

let settings = loadSettings()

// Engine botduta membaca file-file config/*.js. Setiap kali konfigurasi
// berubah dari aplikasi, file tersebut digenerate ulang dari settings
// lalu modul botduta di-reload (require cache dibersihkan).
function writeBotdutaConfig(relativePath, value) {
  const file = path.join(botdutaDir, relativePath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '// Digenerate otomatis oleh DutaCRAFT Android dari menu Config.\nmodule.exports = ' + JSON.stringify(value, null, 2) + '\n')
}
function applySettingsToBotdutaFiles() {
  if (!fs.existsSync(botdutaDir)) return
  try {
    writeBotdutaConfig('config/app.config.js', settings.app)
    writeBotdutaConfig('config/features.config.js', settings.features)
    writeBotdutaConfig('features/chat/config.js', { enabled: settings.features.importantChat })
    writeBotdutaConfig('features/webhook/config.js', settings.webhook)
    writeBotdutaConfig('features/attack/config.js', settings.attack)
    writeBotdutaConfig('features/autobuy/config.js', settings.autobuy)
    writeBotdutaConfig('features/autobuy/storage.config.js', settings.storage)
    writeBotdutaConfig('features/fishing/config.js', settings.fishing)
    writeBotdutaConfig('features/miner/config.js', settings.miner)
    writeBotdutaConfig('features/macro/config.js', settings.macro)
    writeBotdutaConfig('features/reconnect/config.js', settings.reconnect)
    writeBotdutaConfig('features/autologin/config.js', settings.autologin)
  } catch (e) {
    console.error('[SETTINGS] Gagal menulis file config botduta:', e.message)
  }
}

let engines = null
function clearBotdutaRequireCache() {
  const prefix = botdutaDir + path.sep
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(prefix)) delete require.cache[key]
  }
}
const lazyLoadedEngines = new Set()
function loadEngines() {
  clearBotdutaRequireCache()
  lazyLoadedEngines.clear()
  engines = {
    attack: require('./botduta/features/attack'),
    fishing: require('./botduta/features/fishing'),
    miner: require('./botduta/features/miner'),
    autologin: require('./botduta/features/autologin'),
    stateManager: require('./botduta/core/state-manager'),
    resumeManager: require('./botduta/core/resume-manager'),
    cleaner: require('./botduta/utils/cleaner')
  }
  // Fitur tersembunyi dari UI rilis (Macro, AutoBuy/Storage) dimuat malas
  // pada akses pertama supaya heap dan waktu start runtime hemat di HP RAM
  // kecil. Getter pertama memuat modulnya lalu mengganti dirinya dengan
  // nilai biasa; jalur panas (status/stop) memeriksa lazyLoadedEngines
  // supaya tidak memicu pemuatan yang tidak perlu.
  const lazy = (name, loader) => {
    Object.defineProperty(engines, name, {
      enumerable: true,
      configurable: true,
      get() {
        const value = loader()
        lazyLoadedEngines.add(name)
        Object.defineProperty(engines, name, { value, enumerable: true, writable: true, configurable: true })
        return value
      }
    })
  }
  lazy('macro', () => require('./botduta/features/macro'))
  lazy('autobuy', () => require('./botduta/features/autobuy'))
  return engines
}

// ---------------------------------------------------------------------------
// Profil bot
// ---------------------------------------------------------------------------
// Normalisasi perintah pindah server: bila pengguna hanya mengisi nama
// server (mis. "survival"), jadikan perintah standar "/server survival".
// Nilai yang sudah berupa perintah (diawali "/") tidak diubah.
function normalizeTargetServer(value) {
  const v = String(value || '').trim()
  if (!v) return ''
  if (v.startsWith('/')) return v
  if (/^server\s+/i.test(v)) return '/' + v
  if (!/\s/.test(v)) return '/server ' + v
  return v
}

function sanitizeProfile(raw, existing) {
  const e = existing || {}
  const pick = (value, fallback) => (typeof value === 'string' && value.length > 0 ? value : fallback)
  let auth = pick(raw.auth, e.auth || settings.app.auth || 'offline')
  if (auth !== 'microsoft') auth = 'offline'
  let mcVersion = raw.minecraftVersion !== undefined ? raw.minecraftVersion : e.minecraftVersion
  if (mcVersion === 'auto' || mcVersion === '' || mcVersion == null) mcVersion = false
  else if (mcVersion !== false) mcVersion = String(mcVersion)
  return {
    id: e.id || ('bot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)),
    username: String(raw.username || e.username || '').trim(),
    host: String(raw.host || e.host || '').trim(),
    port: Math.round(asNum(raw.port !== undefined ? raw.port : e.port, 25565, 1, 65535)),
    autoSrv: raw.autoSrv !== undefined ? raw.autoSrv !== false : (e.autoSrv !== false),
    targetServer: normalizeTargetServer(raw.targetServer !== undefined ? raw.targetServer : (e.targetServer || '')),
    // '**********' adalah penanda topeng dari UI (password tersimpan,
    // tidak ditampilkan) — perlakukan sebagai "kosongkan = pertahankan lama".
    password: raw.password && raw.password !== '**********' ? String(raw.password) : (e.password || ''),
    registerPassword: raw.registerPassword && raw.registerPassword !== '**********' ? String(raw.registerPassword) : (e.registerPassword || ''),
    registerCommand: String(raw.registerCommand !== undefined ? raw.registerCommand : (e.registerCommand || '')).trim(),
    loginCommand: String(raw.loginCommand !== undefined ? raw.loginCommand : (e.loginCommand || '')).trim(),
    auth,
    minecraftVersion: mcVersion
  }
}

// Password profil dienkripsi saat disimpan (AES-256-GCM, kunci acak per
// instalasi di file privat terpisah). Di memori profil tetap plaintext agar
// AutoLogin bisa berjalan. Ini melindungi file botduta-bots.json bila
// bocor/terbaca orang lain; terhadap root perangkat kuncinya ikut terbaca,
// jadi bukan pengganti perlindungan sistem Android.
const DATA_KEY_FILE = path.join(dataDir, 'botduta-data.key')
let __dataKey = null
function loadDataKey() {
  if (__dataKey) return __dataKey
  try {
    const key = Buffer.from(fs.readFileSync(DATA_KEY_FILE, 'utf8').trim(), 'base64')
    if (key.length === 32) { __dataKey = key; return __dataKey }
  } catch (_) {}
  const key = crypto.randomBytes(32)
  __dataKey = key
  try { fs.writeFileSync(DATA_KEY_FILE, key.toString('base64') + '\n', { mode: 0o600 }) } catch (e) { console.error('[STORE] Gagal menulis kunci data:', e.message) }
  return __dataKey
}
function encryptSecret(plain) {
  const value = String(plain ?? '')
  if (!value || value.startsWith('enc:v1:')) return value
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', loadDataKey(), iv)
  const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return 'enc:v1:' + iv.toString('base64') + ':' + tag.toString('base64') + ':' + enc.toString('base64')
}
function decryptSecret(stored) {
  const value = String(stored ?? '')
  if (!value || !value.startsWith('enc:v1:')) return value
  try {
    const parts = value.split(':')
    if (parts.length !== 5) return ''
    const decipher = crypto.createDecipheriv('aes-256-gcm', loadDataKey(), Buffer.from(parts[2], 'base64'))
    decipher.setAuthTag(Buffer.from(parts[3], 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64')), decipher.final()]).toString('utf8')
  } catch (_) {
    console.error('[STORE] Gagal mendekripsi password tersimpan (kunci data berbeda?)')
    return ''
  }
}

let bots = []
let needsCryptoMigration = false
try {
  if (fs.existsSync(botsFile)) {
    const parsed = JSON.parse(fs.readFileSync(botsFile, 'utf8'))
    if (Array.isArray(parsed)) bots = parsed.map(p => {
      if ((p.password && !String(p.password).startsWith('enc:v1:')) || (p.registerPassword && !String(p.registerPassword).startsWith('enc:v1:'))) needsCryptoMigration = true
      const q = { ...p, password: decryptSecret(p.password || ''), registerPassword: decryptSecret(p.registerPassword || '') }
      return sanitizeProfile(q, q)
    })
  }
} catch (e) {
  console.error('[STORE] Gagal memuat profil bot:', e.message)
}
function saveBots() {
  const stored = bots.map(p => ({
    ...p,
    password: encryptSecret(p.password || ''),
    registerPassword: encryptSecret(p.registerPassword || '')
  }))
  fs.writeFileSync(botsFile, JSON.stringify(stored, null, 2), { mode: 0o600 })
}
// Migrasi startup pertama vc56: profil lama yang masih plaintext langsung
// ditulis ulang terenkripsi, tanpa menunggu profil disimpan lagi.
if (needsCryptoMigration) { try { saveBots() } catch (_) {} }

// ---------------------------------------------------------------------------
// Diagnostics runtime (format dipertahankan dari 0.3.10 agar CI smoke test
// tetap dapat memverifikasi Node 24 + Minecraft 26.3 + pin dependensi)
// ---------------------------------------------------------------------------
const PROCESS_STARTED_AT = new Date().toISOString()
function readJsonFileSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (_) { return null }
}
function writeRuntimeHeartbeat() {
  try {
    let online = 0
    for (const entry of live.values()) if (isBotOnline(entry.bot)) online++
    let desired = 0
    for (const profile of bots) {
      try { if (engines.stateManager.getDesiredRunning(profile.username)) desired++ } catch (_) {}
    }
    const payload = { updatedAt: new Date().toISOString(), processStartedAt: PROCESS_STARTED_AT, botsOnline: online, desiredRunning: desired }
    fs.writeFileSync(path.join(dataDir, 'runtime-heartbeat.json'), JSON.stringify(payload, null, 2))
  } catch (_) {}
}
function restoreDesiredBotsOnStartup() {
  try {
    if (!settings.features.autoReconnect) return
    const targets = bots.filter(profile => {
      try {
        const saved = engines.stateManager.getResumeState(profile.username)
        return Boolean(saved.desiredRunning && !saved.manualStop)
      } catch (_) { return false }
    })
    if (!targets.length) return
    console.log(`[DutaCRAFT] Auto-restore: ${targets.length} bot berniat jalan dari sesi sebelumnya.`)
    targets.forEach((profile, i) => {
      setTimeout(() => {
        try { connectProfile(profile) } catch (e) { console.error(`[${profile.username}] Auto-restore gagal:`, e?.message || e) }
      }, 1000 + i * 1500)
    })
  } catch (e) {
    console.error('[DutaCRAFT] Auto-restore gagal:', e?.message || e)
  }
}
// Detektor jeda beku (v0.4.4): di sebagian HP (mis. Transsion/XOS), proses
// aplikasi dibekukan sistem saat Home/layar mati meskipun service foreground,
// WakeLock, dan izin baterai sudah benar. Timer JS ikut berhenti, jadi jeda
// antar-tick yang jauh lebih besar dari interval adalah bukti proses sempat
// beku. Saat thaw, socket bot hampir selalu sudah basi (keepalive terputus
// selama beku; tulisan pertama sesudahnya gagal `write ECONNABORTED`). Akhiri
// sesi itu sekarang supaya jalur reconnect lama berjalan detik itu juga,
// alih-alih menunggu write berikutnya gagal. Bila socket ternyata masih
// sehat dan freeze singkat, reconnect dari awal tetap murah (login offline).
let freezeLastTickAt = Date.now()
function checkFreezeGap() {
  const now = Date.now()
  const gapMs = now - freezeLastTickAt
  freezeLastTickAt = now
  if (gapMs < 15000) return
  const gapSec = Math.round(gapMs / 1000)
  let acted = 0
  for (const entry of live.values()) {
    try {
      if (!entry || entry.manualStop || !entry.bot) continue
      const bot = entry.bot
      const client = bot._client
      const socket = client && client.socket
      const socketAlive = Boolean(socket && !socket.destroyed && socket.writable && !client.ended)
      console.warn(`[DutaCRAFT] Proses sempat beku ~${gapSec} dtk; sesi bot diperbarui sekarang (socket ${socketAlive ? 'terlihat hidup tapi basi' : 'sudah mati'}) agar reconnect segar.`)
      try { bot.end() } catch (_) { try { bot.quit('Sesi diperbarui setelah proses beku') } catch (_) {} }
      acted++
    } catch (_) {}
  }
  if (!acted) console.warn(`[DutaCRAFT] Jeda proses ~${gapSec} dtk terdeteksi (sistem membekukan aplikasi).`)
  try { writeRuntimeHeartbeat() } catch (_) {}
}
setInterval(checkFreezeGap, 1000)

function runtimeDiagnostics() {
  const out = {
    node: process.version,
    nodeMobile: process.versions.mobile || null,
    nodeModulesAbi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    mineflayerLoaded: Boolean(mineflayer && typeof mineflayer.createBot === 'function'),
    protocolLoaded: Boolean(minecraftProtocol && typeof minecraftProtocol.ping === 'function'),
    appVersion: APP_VERSION,
    dependencyErrors
  }
  try {
    const data = require('minecraft-data')('26.3')
    out.minecraftData26_3 = data ? {
      minecraftVersion: data.version?.minecraftVersion || null,
      protocolVersion: data.version?.version ?? null,
      majorVersion: data.version?.majorVersion || null
    } : null
  } catch (e) { out.minecraftData26_3 = { error: e.message } }
  try { out.mineflayerVersion = require('mineflayer/package.json').version; out.mineflayerPath = require.resolve('mineflayer') } catch (e) { out.mineflayerVersionError = e.message }
  try { out.protocolVersionPackage = require('minecraft-protocol/package.json').version; out.protocolPath = require.resolve('minecraft-protocol') } catch (e) { out.protocolVersionError = e.message }
  try { out.dataPackageVersion = require('minecraft-data/package.json').version; out.dataPath = require.resolve('minecraft-data') } catch (e) { out.dataPackageVersionError = e.message }
  try { out.runtimeManifest = require('./runtime-manifest.json'); out.runtimeManifestLoaded = true } catch (e) { out.runtimeManifestLoaded = false; out.runtimeManifestError = e.message }
  try {
    const lockBytes = fs.readFileSync(path.join(__dirname, 'package-lock.json'))
    out.lockfileSha256 = crypto.createHash('sha256').update(lockBytes).digest('hex')
    const lock = JSON.parse(lockBytes.toString('utf8'))
    out.lockfileVerified = Boolean(out.runtimeManifest && out.lockfileSha256 === out.runtimeManifest.lockfileSha256)
    const expected = out.runtimeManifest?.pins || {}
    const paths = { mineflayer: 'node_modules/mineflayer', 'minecraft-protocol': 'node_modules/minecraft-protocol', 'prismarine-chunk': 'node_modules/prismarine-chunk', 'prismarine-physics': 'node_modules/prismarine-physics' }
    const runtimePins = JSON.parse(fs.readFileSync(path.join(__dirname, 'runtime-pins.json'), 'utf8'))
    out.pinsVerified = Object.entries(paths).every(([name, key]) => {
      const pin = expected[name] || '__missing__'
      return String(lock.packages?.[key]?.resolved || '').includes(pin) && String(runtimePins[name] || '').includes(pin) && fs.existsSync(path.join(__dirname, key, 'package.json'))
    }) && runtimePins.minecraftDataSourceCommit === expected['minecraft-data']
  } catch (e) { out.lockfileVerified = false; out.pinsVerified = false; out.runtimeFilesError = e.message }
  try { out.runtimeBuildInfo = require('./runtime-build-info.json') } catch (e) { out.runtimeBuildInfoError = e.message }
  out.nodeMobileBuild = process.versions.mobile || null
  out.appRuntimeVersion = out.runtimeManifest?.appVersion || null
  const protocolVersion = Number(out.minecraftData26_3?.protocolVersion)
  out.runtimeReady = process.version === 'v24.22.1' && String(out.nodeMobileBuild || '') === '24.22.1-0' && out.runtimeManifestLoaded && out.lockfileVerified === true && out.pinsVerified === true && Boolean(out.runtimeBuildInfo) && out.mineflayerLoaded && out.protocolLoaded && protocolVersion === 777 && out.minecraftData26_3?.minecraftVersion === '26.3'
  out.runtimeProblems = []
  if (process.version !== 'v24.22.1' || String(out.nodeMobileBuild || '') !== '24.22.1-0') out.runtimeProblems.push('Node.js Mobile 24.22.1-0 belum aktif: ' + process.version + ' / ' + String(out.nodeMobileBuild))
  if (!out.runtimeManifestLoaded) out.runtimeProblems.push('Manifest runtime tidak tersedia')
  if (out.lockfileVerified !== true) out.runtimeProblems.push('Fingerprint package-lock tidak cocok dengan manifest runtime')
  if (out.pinsVerified !== true) out.runtimeProblems.push('Commit dependensi tidak cocok atau runtime-pins.json tidak tersedia')
  if (!out.runtimeBuildInfo) out.runtimeProblems.push('Identitas binary runtime tidak tersedia')
  if (!out.mineflayerLoaded) out.runtimeProblems.push('Mineflayer tidak berhasil dimuat')
  if (!out.protocolLoaded) out.runtimeProblems.push('minecraft-protocol tidak berhasil dimuat')
  if (!out.minecraftData26_3 || protocolVersion !== 777 || out.minecraftData26_3?.minecraftVersion !== '26.3') out.runtimeProblems.push('Data Minecraft 26.3/protokol 777 tidak tersedia')
  out.backgroundStatus = readJsonFileSafe(path.join(dataDir, 'background-status.json'))
  out.runtimeHeartbeat = readJsonFileSafe(path.join(dataDir, 'runtime-heartbeat.json'))
  return out
}
function runtimeGateAllowsConnect() {
  return runtimeDiagnostics().runtimeReady || process.env.BOTDUTA_ALLOW_UNVERIFIED_RUNTIME === '1'
}

// ---------------------------------------------------------------------------
// Util jaringan (dipertahankan dari 0.3.x): DNS SRV, TCP test, ping versi.
// ---------------------------------------------------------------------------
function errorDetails(e, host, port) {
  return {
    message: e && e.message ? e.message : String(e),
    code: (e && e.code) || null,
    syscall: (e && e.syscall) || null,
    address: (e && e.address) || host || null,
    port: (e && e.port) || Number(port) || null
  }
}
async function lookupAddresses(host) {
  const out = { ipv4: [], ipv6: [] }
  try { out.ipv4 = await dns.resolve4(host) } catch (e) { out.ipv4Error = e.code || e.message }
  try { out.ipv6 = await dns.resolve6(host) } catch (e) { out.ipv6Error = e.code || e.message }
  if (!out.ipv4.length && !out.ipv6.length) {
    try {
      const rows = await dns.lookup(host, { all: true, verbatim: true })
      for (const r of rows) {
        if (r.family === 4 && !out.ipv4.includes(r.address)) out.ipv4.push(r.address)
        if (r.family === 6 && !out.ipv6.includes(r.address)) out.ipv6.push(r.address)
      }
    } catch (e) { out.lookupError = e.code || e.message }
  }
  return out
}
// Pencarian SRV yang tahan Android. Di HP, dns.resolveSrv (c-ares) tidak
// punya daftar server DNS karena Android tidak menyediakan
// /etc/resolv.conf, sehingga pencarian itu selalu gagal dan aplikasi
// diam-diam jatuh ke port 25565. Karena itu di Android dicoba dulu
// resolver publik eksplisit, lalu DNS bawaan Node. Hasilnya selalu
// dipakai eksplisit oleh pemanggil (startBot/diagnostik), jadi
// minecraft-protocol tidak perlu mengulang pencarian SRV sendiri.
const publicSrvResolver = new dns.Resolver()
try { publicSrvResolver.setServers(['1.1.1.1', '8.8.8.8']) } catch (_) {}
// Cadangan terakhir pencarian SRV: DNS-over-HTTPS (DoH). Dipakai hanya bila
// resolver UDP biasa gagal semua (mis. jaringan memblokir DNS keluar ke
// 1.1.1.1/8.8.8.8), karena DoH berjalan di atas HTTPS 443 yang jauh lebih
// jarang diblokir. Kegagalan DoH tidak fatal: dohTry mengembalikan [] agar
// pemanggil tetap jatuh ke mode DIRECT persis seperti sebelumnya.
function dohSrvQuery(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Accept: 'application/dns-json' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error('DoH HTTP ' + res.statusCode)); return }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk; if (body.length > 65536) req.destroy(new Error('Respons DoH terlalu besar')) })
      res.on('end', () => {
        try {
          const json = JSON.parse(body)
          const answers = Array.isArray(json.Answer) ? json.Answer : []
          resolve(answers.filter((a) => a && a.type === 33 && typeof a.data === 'string').map((a) => {
            const parts = a.data.trim().split(/\s+/)
            return { priority: Number(parts[0]) || 0, weight: Number(parts[1]) || 0, port: Number(parts[2]) || 0, name: String(parts[3] || '').replace(/\.$/, '') }
          }).filter((r) => r.name && r.port > 0 && r.port <= 65535))
        } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.setTimeout(5000, () => req.destroy(new Error('Timeout DoH')))
  })
}
async function lookupSrvViaDoh(hostname) {
  const encoded = encodeURIComponent(hostname)
  const urls = [
    'https://one.one.one.one/dns-query?name=' + encoded + '&type=SRV',
    'https://dns.google/resolve?name=' + encoded + '&type=SRV'
  ]
  let lastError = null
  for (const url of urls) {
    try { return await dohSrvQuery(url) } catch (e) { lastError = e }
  }
  throw lastError || new Error('DoH gagal')
}
async function lookupSrvRecords(hostname) {
  const systemTry = () => dns.resolveSrv(hostname)
  const publicTry = () => publicSrvResolver.resolveSrv(hostname)
  const dohTry = async () => { try { return await lookupSrvViaDoh(hostname) } catch (_) { return [] } }
  const tries = process.platform === 'android' ? [publicTry, systemTry, dohTry] : [systemTry, publicTry, dohTry]
  let lastError = null
  for (const attempt of tries) {
    try {
      const records = await attempt()
      if (records && records.length) return records
      lastError = null
    } catch (e) {
      // Kegagalan resolver pertama bukan vonis akhir: resolver sistem di
      // Android memang selalu gagal, jadi percobaan berikutnya tetap jalan.
      lastError = e
    }
  }
  if (lastError) throw lastError
  return []
}
async function resolveMinecraftAddress(host, port, autoSrv = true) {
  const cleanHost = String(host || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!cleanHost) throw new Error('Alamat server kosong')
  let endpoint = { host: cleanHost, port: Number(port) || 25565, source: 'DIRECT', srvRecord: null, priority: null, weight: null }
  if (autoSrv) {
    try {
      const records = await lookupSrvRecords('_minecraft._tcp.' + cleanHost)
      const valid = records.filter(r => r && r.name && Number(r.port) > 0 && Number(r.port) <= 65535)
      if (valid.length) {
        const minPriority = Math.min(...valid.map(r => Number(r.priority) || 0))
        const candidates = valid.filter(r => (Number(r.priority) || 0) === minPriority)
        const totalWeight = candidates.reduce((n, r) => n + Math.max(0, Number(r.weight) || 0), 0)
        let pick = Math.random() * Math.max(1, totalWeight)
        let r = candidates[candidates.length - 1]
        for (const candidate of candidates) { pick -= Math.max(0, Number(candidate.weight) || 0); if (pick < 0) { r = candidate; break } }
        endpoint = { host: String(r.name).replace(/\.$/, ''), port: Number(r.port), source: 'SRV', srvRecord: '_minecraft._tcp.' + cleanHost, priority: r.priority, weight: r.weight }
      }
    } catch (e) {
      if (!['ENODATA', 'ENOTFOUND', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED', 'ENOTIMP'].includes(e.code)) endpoint.srvWarning = e.code + ': ' + e.message
    }
  }
  endpoint.addresses = await lookupAddresses(endpoint.host)
  if (!endpoint.addresses.ipv4.length && !endpoint.addresses.ipv6.length) {
    throw new Error('DNS target tidak memiliki alamat A/AAAA: ' + endpoint.host + ' (' + (endpoint.addresses.lookupError || endpoint.addresses.ipv4Error || endpoint.addresses.ipv6Error || 'alamat tidak ditemukan') + ')')
  }
  return endpoint
}
async function detectMinecraftVersion(host, port, autoSrv = true) {
  if (!minecraftProtocol || typeof minecraftProtocol.ping !== 'function') throw new Error('minecraft-protocol tidak tersedia')
  const options = { host: String(host).trim(), closeTimeout: 9000, noPongTimeout: 3000 }
  if (!autoSrv || Number(port) !== 25565) options.port = Number(port) || 25565
  const result = await minecraftProtocol.ping(options)
  const version = result && result.version ? result.version : {}
  const name = String(version.name || result.version || '').trim() || null
  const protocol = Number.isFinite(Number(version.protocol)) ? Number(version.protocol) : null
  if (!name && !protocol) throw new Error('Server ping tidak mengembalikan informasi versi Minecraft')
  return { name, protocol, latencyMs: Number(result.latency) || null, playersOnline: result.players?.online ?? null, playersMax: result.players?.max ?? null, motd: result.description || null, source: 'SERVER_LIST_PING' }
}
function tcpTest(host, port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const s = net.createConnection({ host, port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      s.destroy()
      const e = new Error('TCP timeout setelah ' + timeoutMs + ' ms ke ' + host + ':' + port)
      e.code = 'ETIMEDOUT'; e.address = host; e.port = port
      reject(e)
    }, timeoutMs)
    s.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const latencyMs = Date.now() - start
      s.destroy()
      resolve({ latencyMs, host, port })
    })
    s.once('error', e => { if (settled) return; settled = true; clearTimeout(timer); reject(e) })
  })
}
function internetTest() {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const r = https.get('https://www.google.com/generate_204', res => {
      res.resume()
      resolve({ latencyMs: Date.now() - start, message: 'HTTPS dapat diakses (HTTP ' + res.statusCode + ')' })
    })
    r.setTimeout(8000, () => r.destroy(new Error('Timeout')))
    r.on('error', reject)
  })
}

const cleanText = text => engines && engines.cleaner ? engines.cleaner.cleanText(text || '') : String(text || '').replace(/§[0-9a-fklmnor]/gi, '').trim()

// ---------------------------------------------------------------------------
// Sesi bot aktif
// ---------------------------------------------------------------------------
const live = new Map() // profileId -> entry
const ACTIVE_STATUSES = ['RESOLVING', 'CONNECTING', 'LOGGED_IN', 'AUTHENTICATING', 'CONNECTED', 'RECONNECTING']
function isEntryActive(entry) { return Boolean(entry && ACTIVE_STATUSES.includes(entry.status)) }
function isBotOnline(bot) { return Boolean(bot && bot._client && !bot._client.ended && bot.entity) }

function featureStatusOf(profile) {
  const entry = live.get(profile.id)
  const bot = entry && entry.bot
  if (bot) {
    return {
      attack: Boolean(bot.autoAttackRunning),
      autobuy: engines && lazyLoadedEngines.has('autobuy') ? engines.autobuy.getAutoBuyStatus(bot) : Boolean(bot.autoBuyRunning),
      fishing: Boolean(bot.fishingRunning),
      macro: Boolean(bot.macroRunning),
      miner: Boolean(bot.minerRunning)
    }
  }
  // Offline: tampilkan preset yang akan dipulihkan (resume state).
  try {
    const saved = engines.stateManager.getResumeState(profile.username)
    return { attack: Boolean(saved.attack), autobuy: Boolean(saved.autobuy), fishing: Boolean(saved.fishing), macro: Boolean(saved.macro), miner: Boolean(saved.miner) }
  } catch (_) {
    return { attack: false, autobuy: false, fishing: false, macro: false, miner: false }
  }
}

function serializeBot(profile) {
  const entry = live.get(profile.id)
  const bot = entry && entry.bot
  const { password, registerPassword, ...safe } = profile
  return {
    ...safe,
    hasPassword: Boolean(password),
    hasRegisterPassword: Boolean(registerPassword),
    status: entry ? entry.status : 'READY',
    lastMessage: entry ? entry.message : '',
    message: entry ? entry.message : '',
    resolved: entry?.resolved || null,
    tcp: entry?.tcp || null,
    serverInfo: entry?.serverInfo || null,
    online: Boolean(bot && bot.entity && bot._client && !bot._client.ended),
    features: featureStatusOf(profile),
    health: bot && Number.isFinite(bot.health) ? bot.health : null,
    food: bot && Number.isFinite(bot.food) ? bot.food : null,
    position: bot && bot.entity && bot.entity.position ? { x: Math.round(bot.entity.position.x), y: Math.round(bot.entity.position.y), z: Math.round(bot.entity.position.z) } : null,
    heldItem: bot && bot.heldItem ? (bot.heldItem.name || null) : null,
    reconnectAttempt: entry?.reconnectAttempt || 0
  }
}

function stopAllFeatureEngines(bot) {
  if (!bot || !engines) return
  try { engines.attack.stopAttack(bot) } catch (_) {}
  try { if (lazyLoadedEngines.has('autobuy')) engines.autobuy.stopAutoBuy(bot) } catch (_) {}
  try { engines.fishing.stopFishing(bot) } catch (_) {}
  try { engines.miner.stopMiner(bot) } catch (_) {}
  try { if (lazyLoadedEngines.has('macro')) engines.macro.stopMacro(bot) } catch (_) {}
}

function stopBotManually(entry, { keepEntry = true } = {}) {
  const profile = bots.find(b => b.id === entry.id)
  entry.manualStop = true
  if (entry.reconnectTimer) { clearTimeout(entry.reconnectTimer); entry.reconnectTimer = null }
  if (entry.stableTimer) { clearTimeout(entry.stableTimer); entry.stableTimer = null }
  const bot = entry.bot
  if (bot) {
    // End event bot lama tidak boleh diproses belakangan sebagai disconnect
    // bot baru yang mungkin sudah mulai.
    entry._endHandledFor = bot
    stopAllFeatureEngines(bot)
    try { bot.quit('Stopped manually from DutaCRAFT Android') } catch (_) { try { bot.end() } catch (_) {} }
  }
  if (profile) {
    try { engines.stateManager.markManualStop(profile.username) } catch (_) {}
  }
  try { writeRuntimeHeartbeat() } catch (_) {}
  entry.bot = null
  entry.status = 'DISCONNECTED'
  entry.message = 'Dihentikan manual. Auto reconnect dinonaktifkan (tekan Connect untuk menjalankan lagi).'
  if (profile) console.log(`[${profile.username}] Bot dihentikan manual. Auto reconnect dinonaktifkan.`)
  if (!keepEntry) live.delete(entry.id)
  return entry
}

async function runConnection(entry, profile) {
  // Selalu ambil profil terbaru (bisa diedit saat reconnect terjadwal).
  const current = bots.find(b => b.id === profile.id)
  if (!current) { live.delete(entry.id); return }
  profile = current
  entry.bot = null
  entry.authResult = null
  entry.tcp = entry.tcp || null

  if (!mineflayer || typeof mineflayer.createBot !== 'function') {
    entry.status = 'ERROR'
    entry.message = 'Mineflayer tidak berhasil dimuat: ' + (dependencyErrors.mineflayer || 'tidak tersedia')
    console.error(`[${profile.username}] ${entry.message}`)
    return
  }
  if (!runtimeGateAllowsConnect()) {
    const diag = runtimeDiagnostics()
    entry.status = 'ERROR'
    entry.message = 'Runtime BotDUTA belum siap untuk Minecraft 26.3. Detail: ' + (diag.runtimeProblems || []).join(' · ')
    console.error(`[${profile.username}] ${entry.message}`)
    console.error('[RUNTIME] runtimeReady=false. Untuk pengujian lokal saja set env BOTDUTA_ALLOW_UNVERIFIED_RUNTIME=1')
    return
  }

  try {
    entry.status = 'RESOLVING'
    entry.message = 'Memeriksa alamat server ' + profile.host
    const resolved = await resolveMinecraftAddress(profile.host, profile.port, profile.autoSrv !== false)
    if (entry.manualStop || live.get(profile.id) !== entry) return
    entry.resolved = resolved

    entry.status = 'CONNECTING'
    entry.message = 'Memvalidasi TCP ' + resolved.host + ':' + resolved.port + ' (' + resolved.source + ')'
    try {
      const tcp = await tcpTest(resolved.host, resolved.port)
      entry.tcp = { ok: true, ...tcp }
    } catch (e) {
      const d = errorDetails(e, resolved.host, resolved.port)
      entry.tcp = { ok: false, ...d }
      throw new Error('TCP GAGAL ' + resolved.host + ':' + resolved.port + ' · ' + d.message + (d.code ? ' [' + d.code + ']' : ''))
    }
    if (entry.manualStop || live.get(profile.id) !== entry) return

    entry.message = 'TCP OK; mendeteksi versi server…'
    try {
      entry.serverInfo = await detectMinecraftVersion(resolved.host, resolved.port, false)
      entry.message = 'Versi server terdeteksi ' + (entry.serverInfo.name || 'tidak diketahui') + ' (protokol ' + (entry.serverInfo.protocol ?? '?') + '); memulai Mineflayer'
    } catch (pingError) {
      entry.serverInfo = { error: pingError.message }
      entry.message = 'Ping versi tidak tersedia; Mineflayer akan mencoba deteksi otomatis'
    }
    if (entry.manualStop || live.get(profile.id) !== entry) return

    // Versi per bot: string spesifik menang. false/'auto'/kosong = ikuti
    // pengaturan global Config (yang juga bisa false = deteksi otomatis).
    const retryVersion = entry.javaVersionRetryTarget || null
    const version = retryVersion || ((profile.minecraftVersion === undefined || profile.minecraftVersion === '' || profile.minecraftVersion === 'auto' || profile.minecraftVersion === false)
      ? settings.app.minecraftVersion
      : profile.minecraftVersion)
    if (retryVersion) entry.javaVersionRetryTarget = null
    const options = {
      host: resolved.host,
      username: profile.username,
      auth: profile.auth || settings.app.auth || 'offline',
      version: version === '' ? false : version,
      hideErrors: false,
      logErrors: false, // stack error ditangani handler error di bawah agar tidak dobel
      skipValidation: true
    }
    // Host/port selalu endpoint hasil resolveMinecraftAddress di atas.
    // Pencarian SRV bawaan minecraft-protocol tidak dipakai lagi karena
    // di Android pencarian itu ikut gagal (c-ares tanpa server DNS).
    options.port = resolved.port

    const bot = mineflayer.createBot(options)
    entry.bot = bot
    const isCurrentBot = () => entry.bot === bot
    bot._botDutaOptions = profile

    // Track Java login admission without inspecting credentials or chat contents.
    entry.javaConnectionWatch = attachJavaConnectionWatch(bot, {
      isCurrent: isCurrentBot,
      diagnosticMs: 5000,
      timeoutMs: 60000,
      onLog: detail => console.log(`[${profile.username}] Java connection diagnostics: ${detail}`),
      onTimeout: error => {
        if (!isCurrentBot()) return
        console.warn(`[${profile.username}] ${error.message}`)
      }
    })
    // Support modern Java item enchantment components used by 26.x protocols.
    attachJavaEnchantments(bot)
    entry.javaInventoryReadiness = attachJavaInventoryReadiness(bot)
    bot.once('end', () => entry.javaInventoryReadiness?.dispose())
    entry.javaNearbyAlerts = attachNearbyPlayerAlerts(bot, {
      enabled: false, radius: 16, isCurrent: isCurrentBot
    }, alert => {
      console.info(`[${profile.username}] Pemain terdeteksi dekat: ${alert.playerName} (${Math.round(alert.distance * 10) / 10} blok)`)
    })

    // Buffer pesan sebelum spawn dipasang helper engine autologin (prompt
    // server sering tiba saat join, sebelum event 'spawn' Mineflayer).
    try {
      require('./botduta/features/autologin/engine').attachEarlyTextBuffer(bot)
    } catch (_) {
      bot._botDutaSpawned = false
      bot._botDutaEarlyTexts = []
      bot.on('messagestr', message => {
        if (bot._botDutaSpawned) return
        const value = String(message == null ? '' : message).trim()
        if (value) bot._botDutaEarlyTexts.push({ text: value, source: 'chat-awal' })
      })
    }
    entry.chatHistory = entry.chatHistory || []
    const javaChatClientSessionId = crypto.randomUUID()
    entry.javaChatActions = createJavaChatActions(bot, {
      clientSessionId: javaChatClientSessionId,
      isCurrent: isCurrentBot,
      canInteract: () => isBotOnline(bot),
      onSession: session => { if (isCurrentBot()) entry.javaChatSession = session }
    })
    entry.javaChatLatest = null
    bot.on('message', message => {
      if (!isCurrentBot()) return
      try { entry.javaChatLatest = entry.javaChatActions.decorate(message) } catch (_) { entry.javaChatLatest = null }
    })
    if (!(entry.reconnectAttempt > 0)) {
      console.log(`[BOT] Starting ${profile.username} @ ${options.host}${options.port ? ':' + options.port : ''} auth=${options.auth} version=${options.version === false ? 'auto' : options.version}`)
    }

    bot.on('connect', () => {
      if (!isCurrentBot()) return
      entry.status = 'CONNECTING'
      entry.message = 'TCP tersambung; menunggu handshake/login Minecraft'
    })
    bot.on('login', async () => {
      if (!isCurrentBot()) return
      entry.status = 'LOGGED_IN'
      entry.message = 'Login protokol Minecraft berhasil'
      entry.javaVersionHint = null
      entry.javaVersionRetryAttempted = null
      console.log(`[${profile.username}] Login berhasil.`)
    })
    bot.once('spawn', async () => {
      if (!isCurrentBot()) return
      bot._botDutaSpawned = true
      console.log(`[${profile.username}] Spawn. Posisi mengikuti server.`)
      if (settings.features.autoLogin) {
        entry.status = 'AUTHENTICATING'
        entry.message = 'Masuk dunia; memeriksa autentikasi server (AutoLogin)'
      }
      try {
        if (settings.features.autoLogin) {
          const authResult = await engines.autologin.runJoinSequence(bot, {
            username: profile.username,
            host: profile.host,
            password: profile.password || '',
            registerPassword: profile.registerPassword || '',
            registerCommand: profile.registerCommand || '',
            loginCommand: profile.loginCommand || '',
            targetServer: profile.targetServer || ''
          })
          entry.authResult = authResult
          if (live.get(profile.id) !== entry || entry.bot !== bot) return
          entry.status = 'CONNECTED'
          const authLabels = { logging_in: 'login', registering: 'register', already_authenticated: 'sudah login', not_required: 'tanpa prompt auth' }
          entry.message = authResult && authResult.success === false
            ? 'Terhubung, tetapi autentikasi belum terkonfirmasi: ' + (authResult.reason || 'lihat Console')
            : `Bot masuk dunia Minecraft (auth: ${authLabels[authResult && authResult.method] || (authResult && authResult.method) || '-'})`
        } else {
          if (profile.targetServer) {
            try { bot.chat(profile.targetServer) } catch (_) {}
          }
          entry.status = 'CONNECTED'
          entry.message = 'Bot masuk dunia Minecraft (AutoLogin nonaktif)'
        }
      } catch (e) {
        console.error(`[${profile.username}] AutoLogin gagal:`, e.message)
        if (isCurrentBot() && live.get(profile.id) === entry) {
          entry.status = 'CONNECTED'
          entry.message = 'Bot masuk dunia; AutoLogin gagal: ' + e.message
        }
      }
      if (!isBotOnline(bot)) return
      // Wait briefly for the authoritative Java inventory packet before resuming inventory tasks.
      if (entry.javaInventoryReadiness && !entry.javaInventoryReadiness.isReady()) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 5000)
          const deferred = entry.javaInventoryReadiness.defer(() => { clearTimeout(timer); resolve() })
          if (!deferred) { clearTimeout(timer); resolve() }
        })
      }
      if (!isBotOnline(bot)) return
      // Pulihkan fitur yang sebelumnya aktif (attack/autobuy/fishing/macro)
      try { await engines.resumeManager.resumeFeatures(bot) } catch (e) { console.error(`[${profile.username}] Recovery gagal:`, e.message) }
      // Koneksi stabil -> reset hitungan reconnect.
      if (entry.stableTimer) clearTimeout(entry.stableTimer)
      entry.stableTimer = setTimeout(() => { entry.reconnectAttempt = 0 }, Math.max(0, settings.reconnect.stableConnectionMs))
    })
    bot.on('messagestr', async message => {
      if (!isCurrentBot()) return
      const text = cleanText(String(message))
      const rich = entry.javaChatLatest && entry.javaChatLatest.text === text ? entry.javaChatLatest : null
      entry.javaChatLatest = null
      entry.chatHistory.push({
        time: logTimestamp(), text,
        ...(rich ? { spans: rich.spans, clientSessionId: rich.clientSessionId, sessionId: rich.sessionId } : {})
      })
      if (entry.chatHistory.length > 200) entry.chatHistory.splice(0, entry.chatHistory.length - 200)
      entry.lastChat = text
      pushChatEntry(profile.username, text)
    })
    bot.on('health', () => { if (!isCurrentBot()) return; entry.health = bot.health; entry.food = bot.food })
    bot.on('death', () => {
      if (!isCurrentBot()) return
      const now = Date.now()
      if (now - (bot._botDutaLastDeathLogAt || 0) < 10000) return
      bot._botDutaLastDeathLogAt = now
      console.log(`[${profile.username}] Bot mati, menunggu respawn server.`)
    })
    bot.on('error', err => {
      if (!isCurrentBot()) return
      const errorMessage = err?.message || String(err)
      const now = Date.now()
      // Event error yang sama bisa terbit dua kali dari client/bot; jangan log dobel.
      if (bot._botDutaLastErrorMessage === errorMessage && now - (bot._botDutaLastErrorAt || 0) < 2000) return
      bot._botDutaLastErrorMessage = errorMessage
      bot._botDutaLastErrorAt = now
      entry.status = 'ERROR'
      entry.message = 'ERROR: ' + errorMessage
      console.error(`[${profile.username}] ERROR:`, errorMessage)
    })
    bot.on('kicked', reason => {
      if (!isCurrentBot()) return
      entry.status = 'KICKED'
      const reasonText = javaKickReason(reason).slice(0, 2000)
      const hint = javaVersionRefusal(reasonText, {
        auto: options.version === false,
        protocol: Number.isInteger(bot._client?.protocolVersion) ? bot._client.protocolVersion : null
      })
      if (hint) {
        const canRetry = Boolean(hint.retryVersion && entry.javaVersionRetryAttempted !== hint.retryVersion)
        if (canRetry) {
          entry.javaVersionRetryAttempted = hint.retryVersion
          entry.javaVersionRetryTarget = hint.retryVersion
        }
        entry.javaVersionHint = {
          reason: canRetry || !hint.retryVersion ? hint.reason : hint.reason.replace('Aplikasi akan mencoba versi ini sekali.', 'Percobaan otomatis untuk versi ini sudah digunakan. Pilih versi secara manual.'),
          targetVersion: hint.retryVersion || null,
          autoRetry: canRetry,
          at: Date.now()
        }
        entry.message = entry.javaVersionHint.reason
      } else {
        entry.javaVersionHint = null
        entry.message = 'Dikeluarkan server: ' + reasonText.slice(0, 500)
      }
      console.warn(`[${profile.username}] KICKED:`, entry.message)
    })
    bot.on('end', reason => handleBotEnd(entry, profile, bot, reason))
  } catch (e) {
    entry.status = 'ERROR'
    entry.message = e.message || 'Gagal memulai Mineflayer'
    entry.details = errorDetails(e, entry.resolved?.host, profile.host)
    console.error(`[${profile.username}] Gagal memulai koneksi:`, entry.message)
    // Kegagalan pra-koneksi juga dijadwalkan reconnect (sama seperti putus di tengah).
    scheduleReconnect(entry, profile, entry.message)
  }
}

function handleBotEnd(entry, profile, bot, reason) {
  if (entry._endHandledFor === bot) return
  entry._endHandledFor = bot
  if (entry.bot !== bot) {
    // Bot lama berakhir setelah digantikan bot baru/manual stop. Jangan
    // timpa entry, status, atau jadwal reconnect bot yang sedang berjalan.
    stopAllFeatureEngines(bot)
    return
  }
  if (entry.stableTimer) { clearTimeout(entry.stableTimer); entry.stableTimer = null }
  const wasManual = entry.manualStop
  const prevStatus = entry.status
  console.warn(`[${profile.username}] Disconnected:`, reason || 'unknown')

  // Snapshot/resume persis seperti features/bot/index.js versi desktop:
  // simpan fitur aktif sebelum dihentikan, lalu pulihkan snapshot-nya
  // agar setelah reconnect fitur bisa dilanjutkan resume-manager.
  let recoverySnapshot = null
  try {
    if (!wasManual) recoverySnapshot = engines.stateManager.getResumeState(profile.username)
    if (!wasManual) engines.stateManager.snapshotBot(bot)
  } catch (_) {}
  stopAllFeatureEngines(bot)
  try {
    if (recoverySnapshot) engines.stateManager.restoreFeatures(profile.username, recoverySnapshot)
  } catch (_) {}

  entry.bot = null
  entry.health = null
  entry.food = null

  if (wasManual) {
    entry.status = 'DISCONNECTED'
    entry.message = 'Dihentikan manual. Auto reconnect dinonaktifkan.'
    return
  }
  entry.status = (prevStatus === 'KICKED' || prevStatus === 'ERROR') ? prevStatus : 'DISCONNECTED'
  entry.message = String(reason || entry.message || 'Koneksi berakhir').slice(0, 500)
  scheduleReconnect(entry, profile, entry.message)
}

function scheduleReconnect(entry, profile, reason) {
  if (entry.manualStop) return
  if (entry.reconnectTimer) return
  let savedManualStop = false
  try { savedManualStop = engines.stateManager.getResumeState(profile.username).manualStop } catch (_) {}
  if (!settings.features.autoReconnect || savedManualStop) {
    entry.status = entry.status === 'ERROR' || entry.status === 'KICKED' ? entry.status : 'DISCONNECTED'
    return
  }
  const attempt = (entry.reconnectAttempt || 0) + 1
  entry.reconnectAttempt = attempt
  const rec = settings.reconnect
  const delay = Math.min(rec.initialDelay * Math.pow(rec.multiplier, attempt - 1), rec.maxDelay)
  entry.status = 'RECONNECTING'
  entry.message = `Koneksi berakhir (${reason || 'unknown'}). Mencoba lagi dalam ${Math.round(delay / 100) / 10} detik (percobaan ${attempt})…`
  console.log(`[RECONNECT] ${profile.username}: percobaan ${attempt} dalam ${delay} ms.`)
  entry.reconnectTimer = setTimeout(() => {
    entry.reconnectTimer = null
    if (entry.manualStop) return
    runConnection(entry, profile).catch(err => console.error(`[${profile.username}] Reconnect gagal:`, err?.message || err))
  }, delay)
}

function connectProfile(profile) {
  let entry = live.get(profile.id)
  const socketAlive = Boolean(entry?.bot?._client && !entry.bot._client.ended)
  if (entry && (isEntryActive(entry) || isBotOnline(entry.bot) || socketAlive)) {
    return { entry, already: true }
  }
  if (!entry) {
    entry = { id: profile.id, status: 'RESOLVING', message: 'Menyiapkan koneksi…', bot: null, manualStop: false, reconnectAttempt: 0, chatHistory: [], startedAt: Date.now() }
    live.set(profile.id, entry)
  }
  entry.manualStop = false
  if (entry.reconnectTimer) { clearTimeout(entry.reconnectTimer); entry.reconnectTimer = null }
  entry.reconnectAttempt = 0
  try { engines.stateManager.clearManualStop(profile.username) } catch (_) {}
  try { engines.stateManager.setDesiredRunning(profile.username, true) } catch (_) {}
  try { writeRuntimeHeartbeat() } catch (_) {}
  runConnection(entry, profile).catch(err => {
    entry.status = 'ERROR'
    entry.message = err?.message || 'Gagal memulai koneksi'
    console.error(`[${profile.username}]`, entry.message)
  })
  return { entry, already: false }
}

// ---------------------------------------------------------------------------
// Peta fitur: nama -> engine, sakelar global, dan cara baca status.
// ---------------------------------------------------------------------------
const FEATURE_MAP = {
  attack: {
    label: 'Auto Attack',
    globalKey: 'autoAttack',
    start: bot => engines.attack.startAttack(bot),
    stop: bot => engines.attack.stopAttack(bot),
    status: bot => engines.attack.getAttackStatus(bot)
  },
  autobuy: {
    label: 'Auto Buy',
    globalKey: 'autoBuy',
    start: bot => engines.autobuy.startAutoBuy(bot),
    stop: bot => engines.autobuy.stopAutoBuy(bot),
    status: bot => engines.autobuy.getAutoBuyStatus(bot)
  },
  fishing: {
    label: 'Auto Fishing',
    globalKey: 'autoFishing',
    start: bot => engines.fishing.startFishing(bot),
    stop: bot => engines.fishing.stopFishing(bot),
    status: bot => Boolean(bot.fishingRunning)
  },
  miner: {
    label: 'Auto Miner',
    globalKey: 'autoMiner',
    start: bot => engines.miner.startMiner(bot),
    stop: bot => engines.miner.stopMiner(bot),
    status: bot => Boolean(bot.minerRunning)
  },
  macro: {
    label: 'Macro',
    globalKey: 'macro',
    start: bot => engines.macro.startMacro(bot),
    stop: bot => engines.macro.stopMacro(bot),
    status: bot => Boolean(bot.macroRunning)
  }
}

function setBotFeature(profile, featureName, enabled) {
  const def = FEATURE_MAP[featureName]
  if (!def) throw new Error('Fitur tidak dikenal: ' + featureName)
  if (enabled && !settings.features[def.globalKey]) {
    const err = new Error(def.label + ' dinonaktifkan di Config (sakelar fitur global). Aktifkan dulu di halaman Config.')
    err.statusCode = 409
    throw err
  }
  const entry = live.get(profile.id)
  const bot = entry && entry.bot
  if (bot && isBotOnline(bot)) {
    if (enabled) def.start(bot); else def.stop(bot)
    return { ok: true, online: true, feature: featureName, enabled, running: def.status(bot), features: featureStatusOf(profile) }
  }
  // Bot offline: simpan sebagai preset resume. Engine state-manager akan
  // memulihkannya otomatis setelah spawn + AutoLogin selesai.
  engines.stateManager.setFeature(profile.username, featureName, enabled)
  return {
    ok: true,
    online: false,
    saved: true,
    feature: featureName,
    enabled,
    running: false,
    features: featureStatusOf(profile),
    message: enabled
      ? `${def.label} disimpan sebagai preset ${profile.username}. Jalankan Connect; fitur akan dimulai otomatis setelah bot spawn.`
      : `${def.label} dimatikan untuk ${profile.username}.`
  }
}

// ---------------------------------------------------------------------------
// Console: executor perintah yang sama persis dengan console desktop,
// plus start/restart/status untuk kemudahan dari aplikasi.
// ---------------------------------------------------------------------------
const CONSOLE_HELP = [
  'Perintah console BotDUTA:',
  '  start <bot|all>            Hubungkan bot (profil) sekarang',
  '  stop <bot|all>             Hentikan bot manual (auto reconnect mati)',
  '  restart <bot|all>          Hentikan lalu hubungkan lagi',
  '  list                       Daftar bot + status + fitur',
  '  say <bot|all> <pesan>      Kirim chat/perintah ke bot',
  '  drop <bot|all>             Drop semua isi inventory',
  '  mc <bot|all>               Mulai Macro Quantum Storage',
  '  mcstop <bot|all>           Hentikan Macro',
  '  fish <bot|all>             Mulai Auto Fishing',
  '  fishstop <bot|all>         Hentikan Auto Fishing',
  '  miner <bot|all>            Mulai Auto Miner',
  '  minerstop <bot|all>        Hentikan Auto Miner',
  '  attack <bot|all>           Mulai Auto Attack',
  '  attackstop <bot|all>       Hentikan Auto Attack',
  '  attack status              Status Auto Attack semua bot',
  '  autobuy <bot|all>          Mulai Auto Buy (+ Auto Storage)',
  '  autobuystop <bot|all>      Hentikan Auto Buy',
  '  autobuy status             Status Auto Buy semua bot',
  '  help                       Tampilkan bantuan ini'
]

function findProfileByName(name) {
  if (!name) return null
  return bots.find(b => b.username === name) || bots.find(b => b.username.toLowerCase() === String(name).toLowerCase()) || null
}
function profileOfBot(bot) {
  if (!bot) return null
  for (const entry of live.values()) if (entry.bot === bot) return bots.find(b => b.id === entry.id) || null
  return bots.find(b => b.username === bot.username) || null
}
function labelOfBot(bot) {
  return bot?.username || profileOfBot(bot)?.username || 'bot'
}

function liveBotsForTarget(target) {
  if (!target) return []
  if (String(target).toLowerCase() === 'all') {
    return [...live.values()].map(e => e.bot).filter(Boolean)
  }
  const profile = findProfileByName(target)
  if (!profile) return []
  const entry = live.get(profile.id)
  return entry && entry.bot ? [entry.bot] : []
}

async function executeConsoleCommand(rawInput) {
  const input = String(rawInput || '').trim()
  if (!input) return { ok: false, command: '', output: [], error: 'Perintah kosong' }
  console.log(`[CONSOLE] > ${input}`)
  const output = []
  logCollectors.add(output)
  try {
    const args = input.split(/\s+/)
    const command = args.shift().toLowerCase()
    const target = args.shift()

    const printHelp = () => { for (const line of CONSOLE_HELP) console.log(line) }

    if (command === 'help') {
      printHelp()
    } else if (command === 'list' || command === 'bots' || command === 'status') {
      console.log(`========== DAFTAR BOT (${bots.length} profil) ==========`)
      if (!bots.length) console.log('(belum ada profil bot — tambah lewat menu Bots)')
      for (const profile of bots) {
        const s = serializeBot(profile)
        const f = s.features
        console.log(`${profile.username}: ${s.status} @ ${profile.host}:${profile.port} | attack=${f.attack ? 'ON' : 'off'} autobuy=${f.autobuy ? 'ON' : 'off'} fishing=${f.fishing ? 'ON' : 'off'} miner=${f.miner ? 'ON' : 'off'} macro=${f.macro ? 'ON' : 'off'}${s.position ? ` | posisi ${s.position.x},${s.position.y},${s.position.z}` : ''}${s.health !== null ? ` | HP ${s.health}` : ''}`)
        if (s.message) console.log(`  terakhir: ${s.message}`)
      }
    } else if (command === 'clear') {
      console.log('Gunakan tombol Bersihkan di halaman Console untuk mengosongkan tampilan log.')
    } else if (command === 'start') {
      if (!target) console.log('Penggunaan: start <bot|all>')
      else if (target.toLowerCase() === 'all') {
        if (!bots.length) console.log('Belum ada profil bot.')
        for (const profile of bots) {
          const { already } = connectProfile(profile)
          console.log(already ? `[${profile.username}] sudah terhubung/sedang connect.` : `[${profile.username}] memulai koneksi…`)
        }
      } else {
        const profile = findProfileByName(target)
        if (!profile) console.log('Profil bot tidak ditemukan: ' + target)
        else {
          const { already } = connectProfile(profile)
          console.log(already ? `[${profile.username}] sudah terhubung/sedang connect.` : `[${profile.username}] memulai koneksi…`)
        }
      }
    } else if (command === 'restart') {
      if (!target) console.log('Penggunaan: restart <bot|all>')
      else {
        const profiles = target.toLowerCase() === 'all' ? bots : [findProfileByName(target)].filter(Boolean)
        if (!profiles.length) console.log('Bot tidak ditemukan.')
        for (const profile of profiles) {
          const entry = live.get(profile.id)
          if (entry) stopBotManually(entry, { keepEntry: true })
          setTimeout(() => connectProfile(profile), 800)
          console.log(`[${profile.username}] restart…`)
        }
      }
    } else if (command === 'stop') {
      if (!target) console.log('Penggunaan: stop <bot|all>')
      else if (target.toLowerCase() === 'all') {
        if (!live.size && !bots.length) console.log('Tidak ada bot aktif.')
        for (const entry of [...live.values()]) stopBotManually(entry, { keepEntry: true })
      } else {
        const profile = findProfileByName(target)
        if (!profile) console.log('Bot tidak ditemukan: ' + target)
        else {
          const entry = live.get(profile.id)
          if (entry) stopBotManually(entry, { keepEntry: true })
          else {
            try { engines.stateManager.markManualStop(profile.username) } catch (_) {}
            console.log(`[${profile.username}] Bot sedang offline; manual stop disimpan (resume dinonaktifkan).`)
          }
        }
      }
    } else if (command === 'attack' && target && target.toLowerCase() === 'status') {
      for (const bot of liveBotsForTarget('all')) console.log(`[${labelOfBot(bot)}] Auto Attack: ${engines.attack.getAttackStatus(bot) ? 'BERJALAN' : 'BERHENTI'}`)
      if (!live.size) console.log('Belum ada bot yang terhubung.')
    } else if (command === 'autobuy' && target && target.toLowerCase() === 'status') {
      for (const bot of liveBotsForTarget('all')) console.log(`[${labelOfBot(bot)}] Auto Buy: ${engines.autobuy.getAutoBuyStatus(bot) ? 'BERJALAN' : 'BERHENTI'}`)
      if (!live.size) console.log('Belum ada bot yang terhubung.')
    } else if (!target) {
      console.log(`Penggunaan: ${command} <bot|all> — ketik help`)
    } else {
      const selected = liveBotsForTarget(target)
      if (!selected.length) {
        const profile = findProfileByName(target)
        console.log(profile
          ? `Bot ${profile.username} tidak sedang online. Hubungkan dulu dengan start ${profile.username}`
          : 'Bot tidak ditemukan atau belum login.')
      } else if (command === 'say' || command === 'chat') {
        const message = args.join(' ')
        if (!message) console.log('Pesan kosong.')
        else {
          for (const bot of selected) if (bot._client && !bot._client.ended) bot.chat(message)
          console.log(`Pesan dikirim ke ${selected.length} bot.`)
        }
      } else if (command === 'drop') {
        for (const bot of selected) {
          if (bot._client.ended) continue
          for (const item of [...bot.inventory.items()]) {
            try {
              await bot.toss(item.type, null, item.count)
              console.log(`[${labelOfBot(bot)}] Drop ${item.name} x${item.count}`)
            } catch (err) {
              console.error(`[${labelOfBot(bot)}] Gagal drop ${item.name}: ${err.message}`)
            }
          }
        }
      } else if (command === 'mc' || command === 'mcstop' || command === 'fish' || command === 'fishstop' ||
                 command === 'attack' || command === 'attackstop' || command === 'autobuy' || command === 'autobuystop' ||
                 command === 'miner' || command === 'minerstop') {
        const featureByCommand = {
          mc: ['macro', true], mcstop: ['macro', false],
          fish: ['fishing', true], fishstop: ['fishing', false],
          miner: ['miner', true], minerstop: ['miner', false],
          attack: ['attack', true], attackstop: ['attack', false],
          autobuy: ['autobuy', true], autobuystop: ['autobuy', false]
        }
        const [featureName, enabled] = featureByCommand[command]
        const def = FEATURE_MAP[featureName]
        if (enabled && !settings.features[def.globalKey]) {
          console.log(`${def.label} dinonaktifkan di Config aplikasi (sakelar fitur global).`)
        } else {
          for (const bot of selected) {
            const profile = profileOfBot(bot)
            if (profile) setBotFeature(profile, featureName, enabled)
          }
        }
      } else {
        console.log('Command tidak dikenal. Ketik help.')
      }
    }
  } catch (err) {
    console.error('[CONSOLE] ' + err.message)
  } finally {
    logCollectors.delete(output)
  }
  return { ok: true, command: input, output }
}

// ---------------------------------------------------------------------------
// HTTP API lokal
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  // Header CORS disetel handler utama hanya untuk origin yang diizinkan
  // (halaman aplikasi sendiri), bukan '*' untuk semua situs.
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(JSON.stringify(obj))
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let s = ''
    req.on('data', c => {
      s += c
      if (s.length > 131072) reject(new Error('Request terlalu besar'))
    })
    req.on('end', () => {
      try { resolve(s ? JSON.parse(s) : {}) } catch (_) { reject(new Error('JSON tidak valid')) }
    })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  // Origin yang diizinkan hanya halaman aplikasi sendiri (WebView file://
  // terkirim sebagai 'null'/'file://') atau klien tanpa Origin (CI/scripts
  // lokal, yang tetap wajib token). Situs web lain ditolak sebelum route.
  const origin = String(req.headers.origin || '')
  const originAllowed = !origin || origin === 'null' || origin === 'file://'
  if (originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  }
  if (req.method === 'OPTIONS') {
    if (!originAllowed) return sendJson(res, 403, { ok: false, error: 'Origin tidak diizinkan' })
    res.writeHead(204); return res.end()
  }
  if (!originAllowed) return sendJson(res, 403, { ok: false, error: 'Origin tidak diizinkan' })
  if (!isApiAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Tidak ter-autentikasi' })

  let url
  try { url = new URL(req.url, 'http://127.0.0.1') } catch (_) { return sendJson(res, 400, { ok: false, error: 'URL tidak valid' }) }
  const pathname = url.pathname

  try {
    if (req.method === 'GET' && pathname === '/health') {
      const diag = runtimeDiagnostics()
      return sendJson(res, 200, {
        ok: true,
        app: 'DutaCRAFT Android',
        appVersion: APP_VERSION,
        ...diag,
        versionPingLoaded: Boolean(minecraftProtocol && typeof minecraftProtocol.ping === 'function'),
        vec3Loaded: Boolean(vec3 && (typeof vec3 === 'function' || typeof vec3.Vec3 === 'function')),
        stage: 'full-features',
        // macro/autobuy sengaja tidak diakses di sini: keduanya lazy-load
        // dan diagnostik tidak boleh memicu pemuatan engine tersembunyi.
        featuresLoaded: Boolean(engines && engines.attack && engines.fishing && engines.autologin && engines.miner),
        botsTotal: bots.length,
        botsOnline: bots.filter(p => serializeBot(p).online).length,
        minecraftConnected: live.size > 0
      })
    }
    if (req.method === 'GET' && pathname === '/runtime-diagnostics') return sendJson(res, 200, { ok: true, ...runtimeDiagnostics() })

    // ---- Profil bot ----
    if (req.method === 'GET' && pathname === '/bots') {
      return sendJson(res, 200, { ok: true, bots: bots.map(serializeBot) })
    }
    if (req.method === 'POST' && pathname === '/bots') {
      const b = await readJsonBody(req)
      const existing = b.id ? bots.find(x => x.id === b.id) : null
      const item = sanitizeProfile(b, existing)
      if (!item.username || !item.host) return sendJson(res, 400, { ok: false, error: 'Username dan alamat server wajib diisi' })
      if (existing) Object.assign(existing, item)
      else bots.push(item)
      saveBots()
      console.log(`[BOT] Profil tersimpan: ${item.username} @ ${item.host}:${item.port}`)
      return sendJson(res, 200, { ok: true, id: item.id })
    }
    const botDetailMatch = pathname.match(/^\/bots\/([^/]+)$/)
    if (req.method === 'GET' && botDetailMatch) {
      const id = decodeURIComponent(botDetailMatch[1])
      const profile = bots.find(x => x.id === id)
      if (!profile) return sendJson(res, 404, { ok: false, error: 'Profil bot tidak ditemukan' })
      const entry = live.get(id)
      return sendJson(res, 200, { ok: true, bot: serializeBot(profile), chatHistory: entry?.chatHistory || [], lastChat: entry?.lastChat || '', javaChatSession: entry?.javaChatSession || null, javaConnection: entry?.javaConnectionWatch?.getSnapshot?.() || null, javaVersionHint: entry?.javaVersionHint || null, nearbyPlayerAlerts: entry?.javaNearbyAlerts ? entry.javaNearbySettings || { enabled: false, radius: 16 } : null })
    }
    if (req.method === 'DELETE' && botDetailMatch) {
      const id = decodeURIComponent(botDetailMatch[1])
      const entry = live.get(id)
      if (entry) stopBotManually(entry, { keepEntry: false })
      const before = bots.length
      bots = bots.filter(b => b.id !== id)
      saveBots()
      if (bots.length !== before) console.log('[BOT] Profil dihapus.')
      return sendJson(res, 200, { ok: true })
    }

    // ---- Connect / disconnect ----
    const connectMatch = pathname.match(/^\/(?:connect|start)\/([^/]+)$/)
    if (req.method === 'POST' && connectMatch) {
      const id = decodeURIComponent(connectMatch[1])
      const profile = bots.find(x => x.id === id)
      if (!profile) return sendJson(res, 404, { ok: false, error: 'Profil bot tidak ditemukan' })
      const { entry, already } = connectProfile(profile)
      return sendJson(res, already ? 409 : 200, {
        ok: !already,
        already,
        status: entry.status,
        message: already ? 'Bot sudah terhubung atau sedang mencoba koneksi' : 'Permintaan koneksi dikirim untuk ' + profile.username
      })
    }
    const disconnectMatch = pathname.match(/^\/(?:disconnect|stop)\/([^/]+)$/)
    if (req.method === 'POST' && disconnectMatch) {
      const id = decodeURIComponent(disconnectMatch[1])
      const entry = live.get(id)
      if (!entry) return sendJson(res, 404, { ok: false, error: 'Bot tidak sedang aktif' })
      stopBotManually(entry, { keepEntry: false })
      return sendJson(res, 200, { ok: true, message: 'Koneksi dihentikan. Auto reconnect dinonaktifkan.' })
    }
    if (req.method === 'POST' && pathname === '/connect-all') {
      const results = bots.map(profile => {
        const { already } = connectProfile(profile)
        return { id: profile.id, username: profile.username, already }
      })
      return sendJson(res, 200, { ok: true, results })
    }
    if (req.method === 'POST' && pathname === '/disconnect-all') {
      let stopped = 0
      for (const entry of [...live.values()]) { stopBotManually(entry, { keepEntry: false }); stopped++ }
      return sendJson(res, 200, { ok: true, stopped })
    }

    // ---- Pengaturan global ----
    if (req.method === 'GET' && pathname === '/settings') {
      return sendJson(res, 200, { ok: true, settings })
    }
    if (req.method === 'POST' && pathname === '/settings') {
      const b = await readJsonBody(req)
      const incoming = b.settings && typeof b.settings === 'object' ? b.settings : b
      settings = sanitizeSettings({ ...settings, ...incoming })
      saveSettingsFile()
      applySettingsToBotdutaFiles()
      loadEngines()
      console.log('[SETTINGS] Konfigurasi global disimpan dan engine dimuat ulang. Berlaku untuk koneksi/fitur berikutnya; restart bot berjalan bila perlu.')
      return sendJson(res, 200, { ok: true, settings, message: 'Konfigurasi tersimpan. Sebagian perubahan langsung aktif; perubahan config engine berlaku untuk start fitur/koneksi berikutnya.' })
    }
    if (req.method === 'POST' && pathname === '/settings/reset') {
      settings = sanitizeSettings(null)
      saveSettingsFile()
      applySettingsToBotdutaFiles()
      loadEngines()
      console.log('[SETTINGS] Konfigurasi dikembalikan ke default BotDUTA v2.13.0.')
      return sendJson(res, 200, { ok: true, settings })
    }

    // ---- Toggle fitur per bot ----
    const featureMatch = pathname.match(/^\/(?:bots\/([^/]+)\/)?features(?:\/([^/]+))?$/)
    if (req.method === 'POST' && featureMatch && (featureMatch[1] || featureMatch[2] || pathname === '/features')) {
      const b = await readJsonBody(req)
      const id = featureMatch[1] ? decodeURIComponent(featureMatch[1]) : (b.id || b.botId)
      const featureName = (featureMatch[2] ? decodeURIComponent(featureMatch[2]) : (b.feature || b.name) || '').toLowerCase()
      const enabled = b.enabled !== false
      const profile = bots.find(x => x.id === id) || findProfileByName(b.username)
      if (!profile) return sendJson(res, 404, { ok: false, error: 'Profil bot tidak ditemukan' })
      if (!FEATURE_MAP[featureName]) return sendJson(res, 400, { ok: false, error: 'Fitur tidak dikenal. Pilihan: ' + Object.keys(FEATURE_MAP).join(', ') })
      try {
        const result = setBotFeature(profile, featureName, enabled)
        console.log(`[${profile.username}] ${FEATURE_MAP[featureName].label} ${enabled ? 'diaktifkan' : 'dimatikan'} (${result.online ? 'live' : 'preset offline'}).`)
        return sendJson(res, 200, { ok: true, ...result })
      } catch (e) {
        return sendJson(res, e.statusCode || 400, { ok: false, error: e.message })
      }
    }

    // Configure passive Java nearby-player alerts per bot.
    const nearbyMatch = pathname.match(/^\/bots\/([^/]+)\/nearby-alerts$/)
    if (req.method === 'POST' && nearbyMatch) {
      const id = decodeURIComponent(nearbyMatch[1])
      const entry = live.get(id)
      if (!entry?.javaNearbyAlerts) return sendJson(res, 409, { ok: false, error: 'Bot tidak sedang online' })
      const b = await readJsonBody(req)
      const radius = Number(b.radius ?? 16)
      if (!Number.isInteger(radius) || radius < 4 || radius > 64) return sendJson(res, 400, { ok: false, error: 'Radius harus 4 sampai 64 blok' })
      entry.javaNearbySettings = { enabled: b.enabled === true, radius }
      entry.javaNearbyAlerts.update(entry.javaNearbySettings)
      return sendJson(res, 200, { ok: true, nearbyPlayerAlerts: entry.javaNearbySettings })
    }

    // ---- Quick chat ke satu bot ----
    if (req.method === 'POST' && pathname === '/chat') {
      const b = await readJsonBody(req)
      const message = String(b.message || '')
      if (!message.trim()) return sendJson(res, 400, { ok: false, error: 'Pesan kosong' })
      const profile = (b.id && bots.find(x => x.id === b.id)) || findProfileByName(b.username)
      if (!profile) return sendJson(res, 404, { ok: false, error: 'Profil bot tidak ditemukan' })
      const entry = live.get(profile.id)
      const bot = entry && entry.bot
      if (!bot || !isBotOnline(bot)) return sendJson(res, 409, { ok: false, error: `Bot ${profile.username} tidak sedang online` })
      bot.chat(message)
      console.log(`[CHAT] ${profile.username}: ${message}`)
      return sendJson(res, 200, { ok: true })
    }

    // Execute only server-issued, session-bound Java chat click actions.
    if (req.method === 'POST' && pathname === '/chat/action') {
      const b = await readJsonBody(req)
      const profile = (b.id && bots.find(x => x.id === b.id)) || findProfileByName(b.username)
      if (!profile) return sendJson(res, 404, { ok: false, error: 'Profil bot tidak ditemukan' })
      const entry = live.get(profile.id)
      const actions = entry?.javaChatActions
      if (!actions) return sendJson(res, 409, { ok: false, error: 'Sesi chat Java tidak tersedia' })
      const ok = actions.execute(b.sessionId, b.actionId, b.clientSessionId)
      return sendJson(res, ok ? 200 : 409, { ok, error: ok ? null : 'Aksi chat kedaluwarsa atau tidak diizinkan' })
    }

    // ---- Console ----
    if (req.method === 'GET' && pathname === '/console/logs') {
      const since = Number(url.searchParams.get('since') || 0)
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') || 500)))
      const logs = logBuffer.filter(e => e.seq > since).slice(-limit)
      const nextSeq = logs.length ? logs[logs.length - 1].seq : (logBuffer.length ? logBuffer[logBuffer.length - 1].seq : since)
      return sendJson(res, 200, { ok: true, logs, nextSeq })
    }
    if (req.method === 'POST' && pathname === '/console/command') {
      const b = await readJsonBody(req)
      const result = await executeConsoleCommand(b.command || b.input || '')
      return sendJson(res, result.ok ? 200 : 400, { ok: result.ok, output: result.output, error: result.error || null })
    }
    if (req.method === 'GET' && pathname === '/console/help') {
      return sendJson(res, 200, { ok: true, help: CONSOLE_HELP.join('\n') })
    }

    // ---- Diagnostik jaringan ----
    if (req.method === 'POST' && pathname === '/detect-minecraft') {
      const b = await readJsonBody(req)
      if (!b.host || !Number.isInteger(Number(b.port || 25565)) || Number(b.port || 25565) < 1 || Number(b.port || 25565) > 65535) {
        return sendJson(res, 400, { ok: false, error: 'Host atau port tidak valid' })
      }
      try {
        const resolved = await resolveMinecraftAddress(String(b.host), Number(b.port || 25565), b.autoSrv !== false)
        const serverInfo = await detectMinecraftVersion(resolved.host, resolved.port, false)
        return sendJson(res, 200, { ok: true, resolved, server: serverInfo, autoVersion: true, engine: 'Mineflayer' })
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: 'Deteksi versi gagal: ' + (e.message || e), details: errorDetails(e, b.host, b.port) })
      }
    }
    if (req.method === 'GET' && pathname === '/test-internet') {
      try {
        const d = await internetTest()
        return sendJson(res, 200, { ok: true, ...d })
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && pathname === '/test-minecraft') {
      const b = await readJsonBody(req)
      if (!b.host || !Number.isInteger(Number(b.port || 25565)) || Number(b.port || 25565) < 1 || Number(b.port || 25565) > 65535) {
        return sendJson(res, 400, { ok: false, error: 'Host atau port tidak valid' })
      }
      const resolved = await resolveMinecraftAddress(String(b.host), Number(b.port || 25565), b.autoSrv !== false)
      let tcp
      try { tcp = { ok: true, ...(await tcpTest(resolved.host, resolved.port)) } } catch (e) { tcp = { ok: false, ...errorDetails(e, resolved.host, resolved.port) } }
      let defaultPort = null
      if (resolved.source === 'SRV' && resolved.port !== 25565) {
        try { defaultPort = { ok: true, ...(await tcpTest(resolved.host, 25565, 4000)) } } catch (e) { defaultPort = { ok: false, ...errorDetails(e, resolved.host, 25565) } }
      }
      const anomaly = resolved.source === 'SRV' && resolved.port !== 25565 && defaultPort?.ok === false ? 'DEFAULT_PORT_CLOSED_SRV_PORT_SELECTED' : null
      return sendJson(res, tcp.ok ? 200 : 502, { ok: tcp.ok, error: tcp.ok ? null : 'TCP GAGAL ' + resolved.host + ':' + resolved.port + ' · ' + tcp.message + (tcp.code ? ' [' + tcp.code + ']' : ''), resolved, tcp, defaultPort, anomaly })
    }

    return sendJson(res, 404, { ok: false, error: 'Not found: ' + req.method + ' ' + pathname })
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: e.message || 'Internal error' })
  }
})

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
applySettingsToBotdutaFiles()
try {
  loadEngines()
} catch (e) {
  console.error('[BOTDUTA] Gagal memuat engine botduta/:', e.message)
  engines = {
    stateManager: { getResumeState: () => ({ manualStop: false, desiredRunning: false }), setFeature: () => {}, clearManualStop: () => {}, markManualStop: () => {}, snapshotBot: () => {}, restoreFeatures: () => {}, setDesiredRunning: () => {}, getDesiredRunning: () => false },
    autobuy: { getAutoBuyStatus: () => false },
    attack: { getAttackStatus: () => false },
    miner: { startMiner: () => {}, stopMiner: () => {} },
    cleaner: { cleanText: t => String(t || '') }
  }
}

console.log('================================')
console.log(`         DutaCRAFT ANDROID v${APP_VERSION}`)
console.log('         Engine: BotDUTA v2.13.0 (full features)')
console.log('================================')
console.log(`Memuat ${bots.length} profil bot dari ${botsFile}`)
console.log(`Konfigurasi global: ${settingsFile}`)
console.log(`Data folder: ${dataDir}`)

server.listen(API_PORT, '127.0.0.1', () => {
  writeRuntimeHeartbeat()
  setInterval(writeRuntimeHeartbeat, 15000)
  restoreDesiredBotsOnStartup()
  console.log(`[DutaCRAFT Android] API ready at 127.0.0.1:${API_PORT}; Node ${process.version}; Mineflayer ${mineflayer ? 'loaded' : 'MISSING'}; fitur: AutoLogin, Attack, Fishing, Miner, Macro, AutoBuy+Storage, Reconnect/Resume`)
  if (Object.keys(dependencyErrors).length) console.log('[DutaCRAFT Android] Dependency errors:', JSON.stringify(dependencyErrors))
})
