// Auto Miner lurus ke depan: gali blok apa pun yang bisa digali,
// maksimal 5 blok di depan bot, diulang terus-menerus.
module.exports = {
  enabled: true,
  waitDelay: 500,
  digTimeoutMs: 15000,
  maxFailures: 5
}
