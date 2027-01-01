'use strict'

// Indonesian renderer for Java Edition disconnect components.
// Deliberately dependency-free: it accepts JSON chat components and never
// logs raw NBT, auth data, or packet payloads.
const TEXTS = {
  'multiplayer.disconnect.authservers_down': 'Server autentikasi Minecraft sedang bermasalah. Coba lagi nanti.',
  'multiplayer.disconnect.banned': 'Akun ini diblokir dari server.',
  'multiplayer.disconnect.banned.reason': 'Akun ini diblokir dari server. Alasan: %s',
  'multiplayer.disconnect.banned.expiration': ' Masa blokir berakhir: %s',
  'multiplayer.disconnect.banned_ip.reason': 'IP ini diblokir dari server. Alasan: %s',
  'multiplayer.disconnect.duplicate_login': 'Akun ini sedang digunakan untuk masuk dari lokasi lain.',
  'multiplayer.disconnect.flying': 'Terbang tidak diizinkan di server ini.',
  'multiplayer.disconnect.generic': 'Koneksi diputus oleh server.',
  'multiplayer.disconnect.idling': 'Terlalu lama tidak aktif.',
  'multiplayer.disconnect.incompatible': 'Versi client tidak kompatibel. Gunakan versi %s.',
  'multiplayer.disconnect.outdated_client': 'Versi client terlalu lama. Gunakan versi %s.',
  'multiplayer.disconnect.outdated_server': 'Versi server terlalu lama. Server menggunakan versi %s.',
  'multiplayer.disconnect.kicked': 'Dikeluarkan oleh administrator server.',
  'multiplayer.disconnect.name_taken': 'Nama pemain sudah digunakan.',
  'multiplayer.disconnect.not_whitelisted': 'Akun ini tidak terdaftar di whitelist server.',
  'multiplayer.disconnect.server_full': 'Server sedang penuh.',
  'multiplayer.disconnect.server_shutdown': 'Server ditutup.',
  'multiplayer.disconnect.slow_login': 'Proses login terlalu lama.',
  'multiplayer.disconnect.unverified_username': 'Nama pengguna gagal diverifikasi.',
  'disconnect.spam': 'Dikeluarkan karena mengirim pesan terlalu cepat.',
  'disconnect.timeout': 'Koneksi mengalami timeout.'
}

function render(value, depth = 0) {
  if (depth > 12 || value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.slice(0, 128).map(item => render(item, depth + 1)).join('')
  if (typeof value !== 'object') return ''
  let result = render(value.text ?? value[''], depth + 1)
  if (typeof value.translate === 'string') {
    const args = Array.isArray(value.with) ? value.with.slice(0, 16).map(item => render(item, depth + 1)) : []
    const template = TEXTS[value.translate] || value.fallback || value.translate
    let index = 0
    const translated = String(template).replace(/%(?:(\d+)\\$)?s/g, (_, n) => args[n ? Number(n) - 1 : index++] ?? '')
    result += translated
  }
  return result + render(value.extra, depth + 1)
}

function javaKickReason(reason) {
  try {
    let component = reason
    if (typeof reason === 'string') {
      const trimmed = reason.trim()
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return reason.slice(0, 1000)
      component = JSON.parse(trimmed)
    }
    // Prismarine NBT chat components may wrap their payload in {type,value}.
    if (component && typeof component === 'object' && component.value &&
        typeof component.type === 'string' && !component.text && !component.translate) {
      component = component.value
    }
    const text = render(component).trim()
    return (text || 'Server memutus koneksi.').slice(0, 1000)
  } catch (_) {
    return (typeof reason === 'string' ? reason : 'Server memutus koneksi.').slice(0, 1000)
  }
}

module.exports = { javaKickReason, renderJavaChatComponent: render }
