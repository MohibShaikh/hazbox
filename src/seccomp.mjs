// A small seccomp filter for bwrap --seccomp. It refuses, with EPERM:
// - keyctl, add_key, request_key: the kernel session keyring is shared with
//   the parent shell, and tools keep tickets and keys there.
// - ioctl TIOCSTI and TIOCLINUX: push keystrokes into the terminal, which
//   the shell outside reads after the box exits.
// Everything else is allowed. Returns null on CPUs it doesn't know.

const ERRNO_EPERM = 0x00050001
const ALLOW = 0x7fff0000
const TIOCSTI = 0x5412
const TIOCLINUX = 0x541c

// AUDIT_ARCH value -> syscall numbers. The 32-bit ABIs are included because a
// 64-bit kernel accepts them too.
const ARCHES = {
  x64: [
    { arch: 0xc000003e, keyctl: 250, add_key: 248, request_key: 249, ioctl: 16, x32: true },
    { arch: 0x40000003, keyctl: 288, add_key: 286, request_key: 287, ioctl: 54 }, // i386
  ],
  arm64: [
    { arch: 0xc00000b7, keyctl: 219, add_key: 217, request_key: 218, ioctl: 29 },
    { arch: 0x40000028, keyctl: 311, add_key: 309, request_key: 310, ioctl: 54 }, // arm
  ],
}

// seccomp_data: int nr; u32 arch; u64 ip; u64 args[6]. The kernel reads
// ioctl's cmd as 32 bits, so compare only the low half of args[1].
const NR = 0, ARCH = 4, ARG1_LO = 24

export function seccompFilter(cpu = process.arch) {
  const arches = ARCHES[cpu]
  if (!arches) return null
  const prog = [] // [code, jt, jf, k] with jt/jf as labels or 0
  const LD = k => prog.push([0x20, 0, 0, k])
  const JEQ = (k, jt, jf = 0) => prog.push([0x15, jt, jf, k])
  const JGE = (k, jt, jf = 0) => prog.push([0x35, jt, jf, k])
  const RET = k => prog.push([0x06, 0, 0, k])
  const labels = {}
  const label = name => { labels[name] = prog.length }

  LD(ARCH)
  arches.forEach((a, i) => JEQ(a.arch, `arch${i}`))
  RET(ERRNO_EPERM) // an ABI this filter doesn't cover
  arches.forEach((a, i) => {
    label(`arch${i}`)
    LD(NR)
    if (a.x32) JGE(0x40000000, 'deny') // x32 ABI on x86-64
    for (const n of [a.keyctl, a.add_key, a.request_key]) JEQ(n, 'deny')
    JEQ(a.ioctl, 'ioctl')
    RET(ALLOW)
  })
  label('ioctl')
  LD(ARG1_LO)
  JEQ(TIOCSTI, 'deny')
  JEQ(TIOCLINUX, 'deny')
  RET(ALLOW)
  label('deny')
  RET(ERRNO_EPERM)

  const buf = Buffer.alloc(prog.length * 8)
  prog.forEach(([code, jt, jf, k], pc) => {
    const off = t => {
      if (t === 0) return 0
      const d = labels[t] - pc - 1
      if (!(d >= 0 && d < 256)) throw new Error(`seccomp: bad jump to ${t}`)
      return d
    }
    buf.writeUInt16LE(code, pc * 8)
    buf.writeUInt8(off(jt), pc * 8 + 2)
    buf.writeUInt8(off(jf), pc * 8 + 3)
    buf.writeUInt32LE(k >>> 0, pc * 8 + 4)
  })
  return buf
}
