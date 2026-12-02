// --events-file: what hazbox did, one JSON object per line, apart from the
// command's own output, for orchestrators. Events:
//   start    { project, network, pid }   network: allowed | unenforced | open | none
//   blocked  { host, port, reason }      a site the box tried and didn't get
//   error    { message }                 hazbox refused to run; nothing ran
//   exit     { code }                    the command's exit code (128+n for signal n)
// Every line also has `time` (ISO 8601).
import fs from 'node:fs'

export function openEvents(file) {
  if (!file) return () => {}
  const fd = fs.openSync(file, 'a', 0o600)
  return ev => { try { fs.writeSync(fd, JSON.stringify({ time: new Date().toISOString(), ...ev }) + '\n') } catch {} }
}
