// --events-file: what hazbox did, one JSON object per line, apart from the
// command's own output, for orchestrators. Events:
//   start    { project, network, pid, localhost? }
//            network: allowed | unenforced | open | none | localhost (--offline --localhost)
//   blocked  { host, port, reason }      a site the box tried and didn't get, once per site;
//            past 50 sites, one { more: true } and no more
//   error    { message }                 hazbox refused to run; nothing ran
//   exit     { code }                    the command's exit code (128+n for signal n)
// Every line also has `time` (ISO 8601).
import fs from 'node:fs'

export function openEvents(file) {
  if (!file) return () => {}
  // Not through a symlink, and only a plain file.
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600)
  if (!fs.fstatSync(fd).isFile()) { fs.closeSync(fd); throw new Error(`${file} is not a plain file`) }
  return ev => { try { fs.writeSync(fd, JSON.stringify({ time: new Date().toISOString(), ...ev }) + '\n') } catch {} }
}
