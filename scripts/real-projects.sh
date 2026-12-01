#!/usr/bin/env bash
# Run install, typecheck, lint, test and build of real projects inside hazbox.
# Each project is copied (without node_modules, .git and build output) to a
# scratch dir first. A step that fails in the box is re-run outside it, to
# tell box friction apart from a project that was already broken.
#
# Usage: SRC=~/code scripts/real-projects.sh project-a project-b/frontend ...
set -u
HAZBOX="node $(cd "$(dirname "$0")/.." && pwd)/bin/hazbox.mjs"
SRC=${SRC:?set SRC to the folder that holds the projects}
DST=${DST:-$(mktemp -d "$HOME/.hazbox-real.XXXX")}
LOG=$DST/logs
mkdir -p "$LOG"
echo "copies and logs in $DST" >&2

run() { # project step cmd...
  local p=$1 step=$2; shift 2
  local f="$LOG/${p//\//_}.$step.log" t0=$SECONDS r
  if timeout 900 $HAZBOX "$@" > "$f" 2>&1; then r=PASS
  elif timeout 900 "$@" > "$f.outside" 2>&1; then r=BOX-ONLY-FAIL
  else r=FAILS-OUTSIDE-TOO
  fi
  printf '%s\t%s\t%s\t%ss\n' "$p" "$step" "$r" $((SECONDS - t0)) | tee -a "$DST/results.tsv"
}

for p in "$@"; do
  mkdir -p "$DST/$p"
  rsync -a --delete --exclude node_modules --exclude .git --exclude .next --exclude dist --exclude target "$SRC/$p/" "$DST/$p/"
  cd "$DST/$p" || continue
  if [[ -f pnpm-lock.yaml ]]; then pm=(npx -y pnpm@10); run "$p" install "${pm[@]}" install --frozen-lockfile
  else pm=(npm); run "$p" install npm ci
  fi
  for s in typecheck lint test build; do
    node -e "process.exit(require('./package.json').scripts?.['$s'] ? 0 : 1)" && run "$p" "$s" "${pm[@]}" run "$s"
  done
done
