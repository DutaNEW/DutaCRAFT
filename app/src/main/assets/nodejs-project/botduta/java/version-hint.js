'use strict'

// Detect the Minecraft version requested by a Java server's kick message.
// The caller owns retry state so each requested target is attempted at most once.
const VERSION = '(?<![\\d.])\\d{1,2}\\.\\d{1,2}(?:\\.(?:\\d{1,2}|x))?(?!\\d|\\.\\d)'
const LIST = VERSION + '(?:\\s*(?:,|-|–|/|to|or|and)\\s*' + VERSION + '){0,64}'
const ASK = "(?:I['’]?m still on|please use)"
const REFUSED = new RegExp('\\b(?:outdated|incompatible) (?:client|server)\\s?[!.:,]?\\s{0,4}' + ASK + '\\s{1,4}(?:[a-z]{1,20}\\s){0,2}(' + LIST + ')', 'i')
const BARE = new RegExp('(?:^|[\\r\\n!.:]\\s{0,4})' + ASK + '\\s{1,4}(?:(?:minecraft|java|version|client)\\s){0,3}(' + LIST + ')\\s{0,4}[!.]?\\s{0,4}(?:$|[\\r\\n])', 'i')
const CHECKED = /This server is version (.{1,1000}?), you are using version (\S{1,32}?), please specify/
const LOCALIZED = new RegExp('(?:gunakan versi|server menggunakan versi)\\s*(' + VERSION + ')', 'i')

function parseVersionRefusal(message) {
  const text = String(message ?? '').slice(0, 2000)
  const checked = CHECKED.exec(text)
  if (checked) {
    const list = new RegExp(LIST, 'i').exec(checked[1])
    return list && { wanted: list[0], used: checked[2] }
  }
  const refused = REFUSED.exec(text)
  if (refused) return { wanted: refused[1] }
  const localized = LOCALIZED.exec(text)
  if (localized) return { wanted: localized[1] }
  const bare = BARE.exec(text)
  return bare && { wanted: bare[1], bare: true }
}

function createVersionResolver(options = {}) {
  const data = options.minecraftData || require('minecraft-data')
  const testedVersions = options.testedVersions || require('mineflayer/lib/version').testedVersions
  const protocolOf = version => {
    const pc = data.versionsByMinecraftVersion.pc
    const info = Object.hasOwn(pc, version) ? pc[version] : null
    return info && !/^1\.[0-7](?:\.|$)/.test(version) ? info.version : null
  }
  const supportedFor = token => {
    if (token.endsWith('.x')) {
      const family = token.slice(0, -2)
      return testedVersions.filter(version => version === family || version.startsWith(family + '.'))
    }
    const protocol = protocolOf(token)
    if (protocol == null) return []
    const same = testedVersions.filter(version => protocolOf(version) === protocol)
    if (same.length) return same.includes(token) ? [token] : same.slice(-1)
    const latest = protocolOf(testedVersions.at(-1))
    return protocol <= latest && data(token)?.version.version === protocol ? [token] : []
  }
  return { protocolOf, supportedFor }
}

function versionRefusal(message, options = {}) {
  const refusal = parseVersionRefusal(message)
  if (!refusal) return null
  const tokens = refusal.wanted.toLowerCase().match(new RegExp(VERSION, 'g')) || []
  if (!tokens.length) return null
  let resolver
  try { resolver = createVersionResolver(options) } catch (_) {
    return {
      reason: 'Server meminta versi Minecraft tertentu, tetapi daftar versi yang didukung tidak dapat diperiksa.',
      englishReason: 'The server requested a specific Minecraft version, but supported versions could not be checked.'
    }
  }
  const { protocolOf, supportedFor } = resolver
  const supported = tokens.flatMap(supportedFor).sort((a, b) => protocolOf(a) - protocolOf(b))
  const target = supported.at(-1)
  if (!target) {
    if (refusal.bare) return null
    const wanted = tokens.at(-1)
    return {
      reason: 'Server meminta Minecraft ' + wanted + ', tetapi versi itu belum didukung oleh aplikasi.',
      englishReason: 'This server wants Minecraft ' + wanted + ', but the app does not support it yet.'
    }
  }
  const used = Number.isInteger(options.protocol) ? options.protocol : refusal.used ? protocolOf(refusal.used) : null
  const covered = used != null && refusal.wanted.toLowerCase().split(/,|\/|or|and/).some(part => {
    const protocols = (part.match(new RegExp(VERSION, 'g')) || []).flatMap(supportedFor).map(protocolOf)
    return protocols.length > 0 && used >= Math.min(...protocols) && used <= Math.max(...protocols)
  })
  if (covered) {
    return {
      reason: 'Server meminta ' + target + ', tetapi bot sudah memakai protokol yang sesuai. Pilih versi lain di pengaturan bot jika masih ditolak.',
      englishReason: 'The server wants ' + target + ', but the bot already used a matching protocol. Try another version in bot settings.'
    }
  }
  return {
    ...(options.auto ? { retryVersion: target } : {}),
    reason: 'Server meminta Minecraft ' + target + '. ' + (options.auto ? 'Aplikasi akan mencoba versi ini sekali.' : 'Pilih versi ini di pengaturan bot.'),
    englishReason: 'This server wants Minecraft ' + target + '. ' + (options.auto ? 'The app will retry once.' : 'Choose this version in bot settings.')
  }
}

module.exports = { parseVersionRefusal, versionRefusal, createVersionResolver }
