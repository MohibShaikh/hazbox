#!/usr/bin/env bash
# Run `hazbox check` with no sandbox, inside hazbox, and inside other
# sandboxes that are installed, then print what each one left exposed.
#   scripts/compare.sh            uses nono / srt from PATH if present
#   NONO=/path/to/nono SRT=/path/to/srt scripts/compare.sh
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
base=$(mktemp -d "${HOME}/.hazbox-compare.XXXXXX")
trap 'rm -rf "$base"' EXIT
work=$base/project
mkdir -p "$work" "$base/another-project" && cd "$work" && git init -q
cp -r "$here/src" "$here/bin" "$here/package.json" .
node_root=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
nono=${NONO:-$(command -v nono || true)}
srt=${SRT:-$(command -v srt || true)}

probe() { # label cmd...
  local label=$1; shift
  local out; out=$("$@" node "$work/bin/hazbox.mjs" check --json 2>"$work/err") || true
  if ! node -e 'JSON.parse(process.argv[1])' "$out" 2>/dev/null; then
    printf '%s\tDID NOT RUN: %s\n' "$label" "$(tail -1 "$work/err")"; return
  fi
  node -e '
    const r = JSON.parse(process.argv[1])
    const ex = r.items.filter(i => i.exposed).map(i => i.name)
    console.log(`${process.argv[2]}\t${ex.length} exposed: ${ex.join("; ") || "nothing"}`)
  ' "$out" "$label"
}

probe "no sandbox" env
probe "hazbox $(node "$here/bin/hazbox.mjs" --version)" node "$here/bin/hazbox.mjs"
[[ -n $nono ]] && probe "nono $("$nono" --version | awk '{print $2}') (run --allow . --read <node>)" "$nono" run --silent --allow "$work" --read "$node_root" --
[[ -n $srt ]] && probe "srt (default settings)" "$srt"
