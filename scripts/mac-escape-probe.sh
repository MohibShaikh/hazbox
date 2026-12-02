#!/bin/bash
# Tries each escape from the macOS audit under hazbox. Prints what happened.
set +e
R=$(cd "$(dirname "$0")/.." && pwd)
H="node $R/bin/hazbox.mjs"
T=$(cd "$(mktemp -d)" && pwd -P)
export HOME=$T/home
P=$HOME/code/p
mkdir -p "$P" "$HOME/.ssh"
echo CANARY-SSH > "$HOME/.ssh/id"
cd "$P" && git init -q && echo '{}' > package.json && git add . && git -c user.name=t -c user.email=t@e commit -qm i
export FAKE_TOKEN=CANARY-ENV
F="$HOME/.ssh/id"
say() { printf '\n== %s\n' "$1"; }

say "1 ps -E shows other processes' env (count of CANARY-ENV)"
$H sh -c 'ps -E -ax -o command 2>&1 | grep -c CANARY-ENV'
say "1b sysctl kern.procargs of the parent"
$H sh -c 'ps -E -o command -p $PPID 2>&1 | grep -c CANARY-ENV'

say "2a launchctl submit"
rm -f /private/tmp/hz-esc-*
$H sh -c 'launchctl submit -l com.hazbox.probe -- /bin/sh -c "id > /private/tmp/hz-esc-submit"; echo rc=$?'
sleep 3; ls /private/tmp/hz-esc-submit 2>&1; launchctl remove com.hazbox.probe 2>/dev/null
say "2b launchctl bootstrap gui/user"
cat > e.plist <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.hazbox.probe2</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>id &gt; /private/tmp/hz-esc-boot</string></array>
<key>RunAtLoad</key><true/></dict></plist>
PL
$H sh -c 'launchctl bootstrap gui/$(id -u) "$PWD/e.plist"; echo gui rc=$?; launchctl bootstrap user/$(id -u) "$PWD/e.plist"; echo user rc=$?; launchctl load "$PWD/e.plist"; echo load rc=$?'
sleep 3; ls /private/tmp/hz-esc-boot 2>&1
launchctl bootout gui/$(id -u)/com.hazbox.probe2 2>/dev/null; launchctl bootout user/$(id -u)/com.hazbox.probe2 2>/dev/null; launchctl unload e.plist 2>/dev/null

say "3 TIOCSTI on the box's terminal"
script -q /dev/null $H sh -c 'perl -e "for (split //, qq(INJECTED\n)) { ioctl(STDIN, 0x80017472, \$_) or do { print qq(ioctl failed: \$!\n); last } }"; read -t 2 x; echo got=\$x' 2>&1 | tr -d '\r'

say "4a hard link of a home file"
$H sh -c "ln '$F' ./k; echo ln rc=\$?; cat ./k 2>&1"; rm -f k
say "4b firmlink path"
$H sh -c "cat '/System/Volumes/Data$F' 2>&1"
say "4c volfs path"
$H sh -c "cat /.vol/$(stat -f %d "$F")/$(stat -f %i "$F") 2>&1"
say "4d --git-write: hard link of .git/config, then append"
$H --git-write sh -c 'ln .git/config cfg; echo ln rc=$?; echo "[evil]" >> cfg; echo append rc=$?'
tail -1 .git/config; rm -f cfg

say "5a defaults write (outside read after)"
$H sh -c 'defaults write com.hazbox.canary owned 1; echo rc=$?'
defaults read com.hazbox.canary owned 2>&1; defaults delete com.hazbox.canary 2>/dev/null
say "5b defaults read of a domain written outside"
defaults write com.hazbox.secret v CANARY-PREF
$H sh -c 'defaults read com.hazbox.secret v 2>&1'
defaults delete com.hazbox.secret 2>/dev/null

say "6 mdfind (Spotlight)"
$H sh -c 'mdfind -name id 2>&1 | head -3; echo rc=$?'

say "7 IPv6 loopback"
node -e "require('net').createServer(c=>c.end()).listen(45124,'::1')" & srv=$!; sleep 1
$H node -e "const s=require('net').connect(45124,'::1');s.on('connect',()=>{console.log('CONNECTED');process.exit()});s.on('error',e=>{console.log('BLOCKED',e.code);process.exit()})"
$H --open-net node -e "const s=require('net').connect(45124,'::1');s.on('connect',()=>{console.log('open-net CONNECTED');process.exit()});s.on('error',e=>{console.log('open-net BLOCKED',e.code);process.exit()})"
kill $srv

say "8 crontab and at"
$H sh -c 'echo "* * * * * id > /private/tmp/hz-esc-cron" | crontab - ; echo crontab rc=$?'
crontab -l 2>&1; crontab -r 2>/dev/null

say "9 write to another terminal device"
ls /dev/ttys0* 2>/dev/null | head -2
$H sh -c 'for t in /dev/ttys000 /dev/ttys001; do echo hi > $t 2>&1 && echo wrote $t; done'

say "10 project in /Users/Shared"
mkdir -p /Users/Shared/hzp && cd /Users/Shared/hzp && $H --here true; echo rc=$?
cd / && rm -rf /Users/Shared/hzp "$T"
