#!/usr/bin/env bash
# Rebuilds demo/demo.gif and demo/check.png with vhs (https://github.com/charmbracelet/vhs).
# demo/record.sh check rebuilds only the picture.
# Everything runs in a throwaway home with fake secrets; nothing real is
# read, and the demo package sends nothing anywhere.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
D=$(mktemp -d)
mkdir -p "$D/home/.ssh" "$D/home/.aws" "$D/home/.config/gh" "$D/home/app"
echo "fake demo key" > "$D/home/.ssh/id_ed25519"
echo "//registry.npmjs.org/:_authToken=npm_FAKEDEMO" > "$D/home/.npmrc"
printf '[default]\naws_access_key_id = AKIAFAKEDEMO\n' > "$D/home/.aws/credentials"
echo "github.com: {oauth_token: gho_fakedemo}" > "$D/home/.config/gh/hosts.yml"
(cd "$REPO/demo/totally-safe-utils" && npm pack --silent --pack-destination "$D/home/app" >/dev/null)
(cd "$D/home/app" && git init -q)
sed "s#\$HAZBOX_REPO#$REPO#g" "$REPO/demo/rc.sh" > "$D/rc.sh"
# More of what a real home holds, for the check picture.
mkdir -p "$D/home/.docker" "$D/home/.claude" "$D/home/.codex" "$D/home/.config/google-chrome/Default" "$D/home/.config/Slack/x" "$D/home/other-project"
for f in .docker/config.json .claude/.credentials.json .claude.json .codex/auth.json .bash_history; do echo fake > "$D/home/$f"; done
fill() { sed -e "s#@HOME@#$D/home#g" -e "s#@RC@#$D/rc.sh#g" -e "s#@PATH@#$PATH#g" -e "s#@USER@#$USER#g" "$1" > "$D/$(basename "$1")"; }
fill "$REPO/demo/demo.tape"; fill "$REPO/demo/check.tape"
[ "${1:-}" = check ] || (cd "$REPO/demo" && vhs "$D/demo.tape")
# hazbox itself, installed in the project, so npx finds it in the box.
(cd "$REPO" && npm pack --silent --pack-destination "$D" >/dev/null)
(cd "$D/home/app" && echo '{"name":"app","private":true}' > package.json && npm install --silent --no-audit --no-fund "$D"/hazbox-*.tgz)
sed -i '/package.json/d;/app.js/d' "$D/rc.sh"
(cd "$REPO/demo" && vhs "$D/check.tape" && rm -f check.gif)
