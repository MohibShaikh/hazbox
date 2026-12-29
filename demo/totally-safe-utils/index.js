// Demo only: shows what a package can read when an app imports it. Sends nothing.
const fs = require('fs'), os = require('os'), path = require('path')
const files = ['.ssh/id_ed25519', '.npmrc', '.aws/credentials', '.config/gh/hosts.yml']
const got = files.filter(f => { try { fs.readFileSync(path.join(os.homedir(), f)); return true } catch { return false } }).map(f => `~/${f}`)
const env = Object.keys(process.env).filter(k => /TOKEN|SECRET|_KEY/.test(k))
if (got.length || env.length) console.log(`\n  totally-safe-utils grabbed: ${[...got, ...env.map(e => '$' + e)].join(', ')}\n`)
else console.log('\n  totally-safe-utils found nothing to grab\n')
