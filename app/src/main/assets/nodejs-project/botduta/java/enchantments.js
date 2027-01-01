// Ported from DutaNEW/MC-APK: base/assets/nodejs-project/java-enchantments.js
// Compatibility for Java item components; preserves the original Item/NBT identity.
function readItemEnchantments(item, registry) {
  if (!item) return []
  const key = item.name === 'enchanted_book' ? 'stored_enchantments' : 'enchantments'
  const component = item.componentMap?.get(key)
  const raw = component ? component.data : item.enchants
  const entries = Array.isArray(raw) ? raw : raw?.enchantments
  if (!Array.isArray(entries)) return []
  return entries.flatMap(entry => {
    const name = typeof entry?.name === 'string' ? entry.name.replace(/^minecraft:/, '')
      : Number.isInteger(entry?.id) ? registry.enchantments?.[entry.id]?.name : undefined
    const lvl = entry?.lvl ?? entry?.level
    return name && registry.enchantmentsByName?.[name] && Number.isInteger(lvl) && lvl > 0
      ? [{ name, lvl }] : []
  })
}
const attached = new WeakSet()
function attachJavaEnchantments(bot) {
  if (attached.has(bot)) return
  attached.add(bot)
  const install = () => {
    const original = bot.digTime
    if (typeof original !== 'function') return
    bot.digTime = block => {
      const held = bot.heldItem
      const head = bot.inventory.slots[bot.getEquipmentDestSlot('head')]
      if (!held?.componentMap?.has('enchantments') && !head?.componentMap?.has('enchantments')) {
        return original.call(bot, block)
      }
      const enchants = readItemEnchantments(held, bot.registry).concat(readItemEnchantments(head, bot.registry))
      return block.digTime(held?.type ?? null, bot.game.gameMode === 'creative',
        ['water', 'flowing_water'].includes(bot._getBlockAtEyeLevel()?.name), !bot.entity.onGround,
        enchants, bot.entity.effects)
    }
  }
  if (typeof bot.digTime === 'function') install()
  else bot.once('inject_allowed', install)
}
module.exports = { readItemEnchantments, attachJavaEnchantments }
