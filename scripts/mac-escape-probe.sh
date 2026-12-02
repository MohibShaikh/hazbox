#!/bin/bash
# Candidate fixes for the macOS escapes, tried with sandbox-exec directly.
set +e
T=$(cd "$(mktemp -d)" && pwd -P); cd "$T"; git init -q; echo '{}' > package.json
base='(version 1)
(allow default)'
prof() { printf '%s\n%s\n' "$base" "$1" > "$T/p.sb"; }
say() { printf '\n== %s\n' "$1"; }

say "launchctl control, outside the box"
launchctl submit -l com.hazbox.ctl -- /bin/sh -c "id > /private/tmp/hz-ctl"; echo rc=$?; sleep 3; ls /private/tmp/hz-ctl 2>&1; launchctl remove com.hazbox.ctl 2>/dev/null

say "A: deny user-preference-read/write"
defaults write com.hazbox.secret v CANARY-PREF
prof '(deny user-preference-read user-preference-write)'
sandbox-exec -f p.sb sh -c 'defaults write com.hazbox.canary owned 1; echo write rc=$?; defaults read com.hazbox.secret v; echo read rc=$?'
defaults read com.hazbox.canary owned 2>&1
sandbox-exec -f p.sb sh -c 'git status --short >/dev/null && echo git ok; node -e "console.log(\"node ok\")"; npm -v >/dev/null && echo npm ok; xcrun --find clang >/dev/null 2>&1 && echo xcrun ok; python3 -c "print(\"python ok\")"; curl -sS -o /dev/null https://example.com && echo curl ok'

say "B: deny cfprefsd mach services"
prof '(deny mach-lookup (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon"))'
sandbox-exec -f p.sb sh -c 'defaults write com.hazbox.canary2 owned 1; echo write rc=$?; defaults read com.hazbox.secret v; echo read rc=$?'
defaults read com.hazbox.canary2 owned 2>&1
sandbox-exec -f p.sb sh -c 'git status --short >/dev/null && echo git ok; node -e "console.log(\"node ok\")"; npm -v >/dev/null && echo npm ok; xcrun --find clang >/dev/null 2>&1 && echo xcrun ok; python3 -c "print(\"python ok\")"; curl -sS -o /dev/null https://example.com && echo curl ok'
defaults delete com.hazbox.secret; defaults delete com.hazbox.canary 2>/dev/null; defaults delete com.hazbox.canary2 2>/dev/null

say "C: deny Spotlight services"
prof '(deny mach-lookup (global-name-regex #"^com\.apple\.metadata\."))'
sandbox-exec -f p.sb sh -c 'mdfind -name identityservicesd 2>&1 | grep -v UserQueryParser | head -2; echo rc=$?'

INJ='perl -e "for (split //, qq(INJECTED\n)) { ioctl(STDIN, 0x80017472, \$_) or do { print qq(ioctl: \$!\n); last } }"'
say "D0: TIOCSTI control: injection reaches the outer shell's read"
script -q /dev/null sh -c "sh -c '$INJ'; read -t 2 x; echo got=\"\$x\"" | tr -d '\r'
say "D1: inner command run under its own pty (script)"
script -q /dev/null sh -c "script -q /dev/null sh -c '$INJ'; read -t 2 x; echo got=\"\$x\"" | tr -d '\r'
say "D2: inner command in a new session (no controlling tty), injecting via /dev/tty"
cat > d2.js <<'JS'
const { spawn } = require('child_process')
const c = spawn('perl', ['-e', 'open(T, "<", "/dev/tty") or do { print "open /dev/tty: $!\n"; exit }; for (split //, "INJECTED\n") { ioctl(T, 0x80017472, $_) or do { print "ioctl: $!\n"; last } }'], { detached: true, stdio: 'inherit' })
c.on('exit', () => {})
JS
script -q /dev/null sh -c "node d2.js; sleep 1; read -t 2 x; echo got=\"\$x\"" | tr -d '\r'
say "D3: exit code through script"
script -q /dev/null sh -c 'exit 7'; echo rc=$?
