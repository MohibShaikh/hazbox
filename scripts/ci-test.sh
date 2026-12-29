#!/usr/bin/env bash
# Runs the tests with a time limit. If they hang, prints what is still
# running and the log so far, so CI shows which test got stuck.
#   scripts/ci-test.sh <seconds> <log file> <node --test arguments...>
set -uo pipefail
limit=$1 log=$2; shift 2
node --test "$@" > "$log" 2>&1 &
pid=$!
for ((i = 0; i < limit; i++)); do
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
done
if kill -0 "$pid" 2>/dev/null; then
  echo "The tests were still running after $limit s. Processes:"
  ps -A -o pid,ppid,etime,stat,wchan,args | grep -E 'PID|node|hazbox|bwrap|pasta|sandbox-exec' | grep -v grep | cut -c1-400
  echo "The log so far (the stuck test comes after the last one listed):"
  cat "$log"
  kill -KILL "$pid"
  exit 1
fi
wait "$pid"; code=$?
[ "$code" = 0 ] || cat "$log"
exit "$code"
