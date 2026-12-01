#!/usr/bin/env bash
# Rebuilds demo/demo.gif with vhs (https://github.com/charmbracelet/vhs).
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
sed -e "s#@HOME@#$D/home#g" -e "s#@RC@#$D/rc.sh#g" -e "s#@PATH@#$PATH#g" -e "s#@USER@#$USER#g" "$REPO/demo/demo.tape" > "$D/demo.tape"
(cd "$REPO/demo" && vhs "$D/demo.tape")
