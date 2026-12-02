#!/bin/bash
# Which sandbox rule forms match a TCP connect to one localhost port.
node -e "require('net').createServer(c=>c.end()).listen(45123,'127.0.0.1')" & srv=$!
sleep 1
try() {
  printf '%s\n' '(version 1)' '(allow default)' "$2" > /tmp/p.sb
  r=$(sandbox-exec -f /tmp/p.sb node -e "const s=require('net').connect(45123,'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');process.exit()});s.on('error',e=>{console.log('BLOCKED');process.exit()})" 2>&1 | tail -1)
  echo "$1: $r"
}
try "baseline (no rule)" ''
try "deny localhost:*" '(deny network-outbound (remote ip "localhost:*"))'
try "deny ip localhost:45123" '(deny network-outbound (remote ip "localhost:45123"))'
try "deny tcp localhost:45123" '(deny network-outbound (remote tcp "localhost:45123"))'
try "deny ip4 localhost:45123" '(deny network-outbound (remote ip4 "localhost:45123"))'
try "deny tcp4 localhost:45123" '(deny network-outbound (remote tcp4 "localhost:45123"))'
try "deny ip *:45123" '(deny network-outbound (remote ip "*:45123"))'
try "deny * except ip localhost:45123" '(deny network-outbound (require-all (remote ip "localhost:*") (require-not (remote ip "localhost:45123"))))'
try "deny * except tcp localhost:45123" '(deny network-outbound (require-all (remote ip "localhost:*") (require-not (remote tcp "localhost:45123"))))'
try "deny * except ip *:45123" '(deny network-outbound (require-all (remote ip "localhost:*") (require-not (remote ip "*:45123"))))'
try "default-deny then allow localhost:45123" '(deny network-outbound) (allow network-outbound (remote ip "localhost:45123"))'
try "deny localhost:* then allow localhost:45123" '(deny network-outbound (remote ip "localhost:*")) (allow network-outbound (remote ip "localhost:45123"))'
kill $srv
