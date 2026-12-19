// split.mts — cutting one event's markdown into the messages Telegram takes.
//
// A rich message is capped at 32768 UTF-8 characters, 500 blocks and 50 media
// attachments (bots/api/rich-messages.md), and its markdown source at 65536
// bytes as well: past that the server answers RICH_MESSAGE_MARKDOWN_TOO_LARGE,
// which CJK text reaches around 21k characters. One agent event can pass
// every cap at once — a long answer, a Read of a big file, a pile of
// screenshots — so the body is cut before it is sent, never truncated: at
// paragraph breaks first, at line breaks inside an oversized paragraph, and
// inside an oversized line as a last resort. Every piece carries the footer,
// whose own cost is reserved up front — the ✅ flip later lengthens it with
// the duration.
const CHARS = 32768 // the rich message text, UTF-8 characters
const BYTES = 65536 // the markdown source, the server's own cap
const BLOCKS = 500
const MEDIA = 50
const SLACK = 32 // the ✅ flip adds the duration to the footer

interface Cost { chars: number; bytes: number; blocks: number; media: number }

const zero = (): Cost => ({ chars: 0, bytes: 0, blocks: 0, media: 0 })

const plus = (c: Cost, o: Cost, sep = 0): Cost => ({
  chars: c.chars + o.chars + sep,
  bytes: c.bytes + o.bytes + sep,
  blocks: c.blocks + o.blocks,
  media: c.media + o.media,
})

const over = (c: Cost, b: Cost): boolean => c.chars > b.chars || c.bytes > b.bytes || c.blocks > b.blocks || c.media > b.media

const shrink = (b: Cost, n: number): Cost => ({ ...b, chars: b.chars - n, bytes: b.bytes - n })

const FENCE_LINE = /^(```|~~~)/
// a line that opens a block of its own: heading, list item, quote, table row,
// container
const BLOCK_LINE = /^(#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>|\||<tg-|<details\b|<table\b)/i
const MEDIA_LINE = /^!\[|<(audio|video|img)\b/i

// a line's share of one piece. `inCode` is a code block's content — no blocks
// there; `plainRun` continues a paragraph already counted, so it adds none.
function lineCost(line: string, inCode: boolean, plainRun: boolean): Cost {
  const t = line.trim()
  const c: Cost = { chars: [...line].length, bytes: Buffer.byteLength(line), blocks: 0, media: 0 }
  if (inCode || !t) return c
  if (MEDIA_LINE.test(t)) return { ...c, media: 1, blocks: 2 } // the media and its paragraph
  if (BLOCK_LINE.test(t)) return { ...c, blocks: 1 }
  return plainRun ? c : { ...c, blocks: 1 }
}

// cost: what a markdown chunk asks of the server — its characters, its source
// bytes, the blocks it renders as, and the media it links. Conservative where
// the renderer is uncertain, so a piece is never rejected for being too big.
function cost(s: string): Cost {
  const c: Cost = { chars: [...s].length, bytes: Buffer.byteLength(s), blocks: 0, media: 0 }
  let fence: string | null = null
  let plain = false
  for (const line of s.split("\n")) {
    const t = line.trim()
    if (fence) {
      if (t.startsWith(fence)) fence = null
      plain = false
      continue
    }
    if (!t) { plain = false; continue }
    const m = t.match(FENCE_LINE)
    if (m) { fence = m[1]!; c.blocks++; plain = false; continue }
    if (MEDIA_LINE.test(t)) { c.media++; c.blocks += 2; plain = false; continue }
    if (BLOCK_LINE.test(t)) { c.blocks++; plain = false; continue }
    if (!plain) c.blocks++
    plain = true
  }
  return c
}

// budgetFor: the room one piece has once its footer is counted. The footer
// rides every piece as `<footer>` after the body, and the ✅ flip appends the
// duration to it. A footer big enough to leave no room is a broken setting;
// the floor keeps the split bounded instead of one character per message.
function budgetFor(footer: string): Cost {
  const f = `<footer>${footer.replaceAll("\n", "<br/>")}</footer>`
  const fc = cost(f)
  return {
    chars: Math.max(256, CHARS - fc.chars - 2 - SLACK),
    bytes: Math.max(256, BYTES - fc.bytes - 2 - SLACK),
    blocks: Math.max(16, BLOCKS - fc.blocks),
    media: MEDIA,
  }
}

const CONTAINERS: [string, string][] = [
  ["<details", "</details>"],
  ["<tg-collage", "</tg-collage>"],
  ["<tg-slideshow", "</tg-slideshow>"],
]

// depthOf: what a paragraph leaves open — a container is signed, a code fence
// toggles.
function depthOf(seg: string): { containers: number; fences: number } {
  const lower = seg.toLowerCase()
  let containers = 0
  for (const [open, close] of CONTAINERS) containers += lower.split(open).length - lower.split(close).length
  let fences = 0
  for (const line of seg.split("\n")) if (FENCE_LINE.test(line.trim())) fences++
  return { containers, fences }
}

// segments: blank-line paragraphs, with code fences and <details> /
// <tg-collage> containers kept whole — their interior may hold blank lines,
// and a cut there would break the markup.
function segments(md: string): string[] {
  const out: string[] = []
  let buf: string[] = []
  let containers = 0
  let fences = 0
  for (const seg of md.split("\n\n")) {
    const d = depthOf(seg)
    const open = containers + d.containers > 0 || (fences + d.fences) % 2 === 1
    if (!buf.length && !open) {
      out.push(seg)
      continue
    }
    buf.push(seg)
    containers += d.containers
    fences += d.fences
    if (containers <= 0 && fences % 2 === 0) {
      out.push(buf.join("\n\n"))
      buf = []
      containers = 0
      fences = 0
    }
  }
  if (buf.length) out.push(buf.join("\n\n"))
  return out
}

// hardCut: one line longer than a whole piece, cut at the budget on code
// point boundaries so no UTF-8 sequence is torn.
function hardCut(line: string, budget: Cost): string[] {
  const out: string[] = []
  let rest = line
  const most = Math.max(1, budget.chars)
  while (rest) {
    let chunk = [...rest].slice(0, most).join("")
    if (Buffer.byteLength(chunk) > budget.bytes) {
      let bytes = 0
      let end = 0
      for (const ch of chunk) {
        const b = Buffer.byteLength(ch)
        if (bytes + b > budget.bytes) break
        bytes += b
        end += ch.length
      }
      chunk = chunk.slice(0, end)
    }
    if (!chunk) chunk = [...rest][0]!
    out.push(chunk)
    rest = rest.slice(chunk.length)
  }
  return out
}

// byLines: an oversized paragraph cut at its line breaks. A cut landing
// inside a code fence closes it and re-opens it in the next piece, so every
// piece is a code block of its own; a line too long for one piece is cut at
// the budget, still inside its fence.
function byLines(seg: string, budget: Cost): string[] {
  const out: string[] = []
  let cur: string[] = []
  let c = zero()
  let fence: { open: string; close: string } | null = null
  let plain = false

  const flush = (): void => {
    if (!cur.length) return
    out.push(cur.join("\n"))
    cur = []
    c = zero()
    plain = false
  }
  const cut = (): void => {
    if (!cur.length) return
    if (fence) cur.push(fence.close)
    flush()
    if (fence) {
      cur.push(fence.open)
      c = lineCost(fence.open, true, false)
    }
  }

  for (const line of seg.split("\n")) {
    const t = line.trim()
    const opening = fence === null && FENCE_LINE.test(t)
    const closing = fence !== null && t.startsWith(fence.close)
    let lc = lineCost(line, fence !== null && !closing, plain)
    // a piece holding nothing but a re-opened fence has nothing to cut
    const bare = fence !== null && cur.length === 1 && cur[0] === fence.open
    if (cur.length && !bare && over(plus(c, lc), budget)) {
      cut()
      lc = lineCost(line, fence !== null && !closing, plain)
    }
    if (over(plus(c, lc), budget)) {
      // the line alone is over budget: cut it into pieces of its own, each
      // wrapped in the fence the cut is inside
      const room = fence ? shrink(budget, fence.open.length + fence.close.length) : budget
      for (const chunk of hardCut(line, room)) out.push(fence ? `${fence.open}\n${chunk}\n${fence.close}` : chunk)
      // the paragraph goes on inside the same fence
      cur = fence ? [fence.open] : []
      c = fence ? lineCost(fence.open, true, false) : zero()
      plain = false
      continue
    }
    cur.push(line)
    c = plus(c, lc)
    if (opening) { fence = { open: line, close: t.startsWith("```") ? "```" : "~~~" }; plain = false }
    else if (closing) { fence = null; plain = false }
    else plain = !!t && !MEDIA_LINE.test(t) && !BLOCK_LINE.test(t)
  }
  flush()
  return out
}

// splitRich: the body as one string per message. A body that already fits
// comes back as itself, untouched.
export function splitRich(body: string, footer: string): string[] {
  const budget = budgetFor(footer)
  if (!over(cost(body), budget)) return [body]
  const parts: string[] = []
  let cur: string[] = []
  let c = zero()
  const flush = (): void => {
    if (!cur.length) return
    parts.push(cur.join("\n\n"))
    cur = []
    c = zero()
  }
  const add = (seg: string): void => {
    const sc = cost(seg)
    if (cur.length && over(plus(c, sc, 2), budget)) flush()
    const sep = cur.length ? 2 : 0
    cur.push(seg)
    c = plus(c, sc, sep)
  }
  for (const seg of segments(body)) {
    if (over(cost(seg), budget)) for (const sub of byLines(seg, budget)) add(sub)
    else add(seg)
  }
  flush()
  return parts.length ? parts : [body]
}
