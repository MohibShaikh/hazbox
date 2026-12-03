// --events-fd / --events-id: what hazbox did, one JSON object per line,
// apart from the command's own output, for orchestrators. Events:
//   start    { project, network, pid, localhost? }
//            network: allowed | unenforced | open | none | localhost (--offline --localhost)
//   blocked  { host, port, reason }      a site the box tried and didn't get, once per site;
//            past 50 sites, one { more: true } and no more
//   error    { message }                 hazbox refused to run; nothing ran
//   exit     { code }                    the command's exit code (128+n for signal n)
// Every line also has `time` (ISO 8601) and `pid` (the hazbox process).
import fs from 'node:fs'

// A file in hazbox's own state (--events-id): not through a symlink, a
// plain file of yours with no other names.
export function openEvents(file) {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
  const st = fs.fstatSync(fd)
  const why = !st.isFile() ? 'it is not a plain file' : st.uid !== process.getuid() ? 'another user owns it' : st.nlink > 1 ? 'it has other names (hard links)' : ''
  if (why) { fs.closeSync(fd); throw new Error(why) }
  return eventWriter(fd)
}

// Every line says when and which hazbox run, so runs can share one stream.
export function eventWriter(fd) {
  return ev => { try { fs.writeSync(fd, JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...ev }) + '\n') } catch {} }
}
