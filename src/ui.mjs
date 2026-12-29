// What hazbox's messages share: color, wrapping, "did you mean".
const on = stream => stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb'
const paint = code => (s, stream = process.stdout) => on(stream) ? `\x1b[${code}m${s}\x1b[0m` : s
export const bold = paint(1), dim = paint(2), red = paint(31), green = paint(32), yellow = paint(33), cyan = paint(36)

// The box. Three lines of text go beside it. In a terminal only: logs and
// pipes get just the text.
const FACE = { hello: '  ●  ●  ', worried: '  ◉  ◉  ', happy: '  ◠  ◠  ' }
export function mascot(mood, text) {
  if (!on(process.stdout) || process.stdout.columns < 70) return text.filter(Boolean).map(t => `  ${t}\n`).join('')
  // A yellow box, dark eyes, hazard tape along the bottom.
  const art = [yellow('▄▄▄▄▄▄▄▄'), paint('30;43')(FACE[mood]), paint('33;40')('▞▞▞▞▞▞▞▞')]
  return art.map((a, i) => `  ${a}   ${text[i] ?? ''}`.trimEnd() + '\n').join('')
}

// Words joined with ", ", wrapped to the terminal and indented.
export function list(words, indent) {
  const width = Math.min(process.stdout.columns || 80, 88) - indent
  const lines = ['']
  words.forEach((w, i) => {
    const piece = w + (i < words.length - 1 ? ', ' : '')
    if (lines.at(-1) && lines.at(-1).length + piece.trimEnd().length > width) lines.push('')
    lines[lines.length - 1] += piece
  })
  return lines.map(l => l.trimEnd()).join('\n' + ' '.repeat(indent))
}

// The closest of `options` to a mistyped word, or ''.
export function nearest(word, options) {
  const distance = (a, b) => {
    let row = [...Array(b.length + 1).keys()], before = row
    for (let i = 1; i <= a.length; i++) {
      const next = [i]
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        // Two letters swapped count as one mistake.
        i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? before[j - 2] + 1 : Infinity)
      before = row
      row = next
    }
    return row[b.length]
  }
  const best = options.map(o => [distance(word, o), o]).sort((x, y) => x[0] - y[0])[0]
  return best && best[0] > 0 && best[0] <= Math.max(1, Math.floor(word.length / 3)) + (word.length > 4 ? 1 : 0) ? best[1] : ''
}

// An argument as you'd type it in a shell.
export const quote = a => /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`

export const count = (n, one, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
export function ago(days) {
  if (days < 1) return 'today'
  if (days < 60) return `${count(days, 'day')} ago`
  if (days < 730) return `${Math.max(2, Math.floor(days / 30.4))} months ago`
  return `${Math.max(2, Math.floor(days / 365.25))} years ago`
}
