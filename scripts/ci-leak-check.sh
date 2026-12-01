#!/usr/bin/env bash
# Run `hazbox check` inside the box; anything exposed except the network
# fails. Without pasta (no passt package, or one that can't start), localhost
# services are a documented limit, so they're allowed then and only then.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d)
cd "$dir"
git init -q
cp -r "$ROOT/src" "$ROOT/bin" "$ROOT/package.json" .
node "$ROOT/bin/hazbox.mjs" node bin/hazbox.mjs check --json > out.json || true
node -e '
const fs = require("fs")
const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
let pasta = false
try { pasta = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).pasta === true } catch {}
const allowed = i => i.group === "network" || (!pasta && i.name === "services listening on localhost")
const bad = r.items.filter(i => i.exposed && !allowed(i))
if (bad.length) { console.error(bad); process.exit(1) }
console.log(`${r.exposed} exposed (pasta ${pasta ? "on" : "off"}): ${r.items.filter(i => i.exposed).map(i => i.name).join(", ")}`)
' "$dir/out.json" "$HOME/.local/share/hazbox/bwrap.json"
