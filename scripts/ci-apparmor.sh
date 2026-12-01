#!/usr/bin/env bash
# CI on Ubuntu 24.04+: user namespaces are restricted, and neither
# bubblewrap nor (on 24.04) pasta ships an AppArmor profile that allows them.
# hazbox must refuse without running anything and print a fix for bwrap; then
# say once that pasta can't start, with a fix for that too. Each fix, applied
# exactly as printed, must work.
set -euo pipefail
HAZBOX="node $(cd "$(dirname "$0")/.." && pwd)/bin/hazbox.mjs"
test "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" = 1

dir=$(mktemp -d)
cd "$dir"
git init -q
set +e
$HAZBOX sh -c 'echo SHOULD-NOT-RUN' > out.txt 2> err.txt
code=$?
set -e
cat err.txt
test "$code" -eq 2
! grep -q SHOULD-NOT-RUN out.txt
grep -q 'apparmor_restrict_unprivileged_userns' err.txt

sed -n '/^sudo tee/,/^sudo apparmor_parser/p' err.txt > fix.sh
cat fix.sh
bash -e fix.sh
$HAZBOX sh -c 'echo box-ok' > out2.txt 2> err2.txt
cat err2.txt
grep -q box-ok out2.txt
echo "the printed bwrap fix works"

pasta_on() { node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pasta ? 0 : 1)' "$HOME/.local/share/hazbox/bwrap.json"; }
if command -v pasta >/dev/null; then
  if ! pasta_on; then
    grep -q 'sudo tee /etc/apparmor.d/pasta' err2.txt
    sed -n '/^sudo tee \/etc\/apparmor.d\/pasta/,/^sudo apparmor_parser/p' err2.txt > fix-pasta.sh
    cat fix-pasta.sh
    bash -e fix-pasta.sh
  fi
  $HAZBOX sh -c 'echo box-ok' | grep -q box-ok
  pasta_on
  echo "pasta runs the box's network"
fi
