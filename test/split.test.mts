import { test } from "bun:test"
import { splitRich } from "../src/split.mts"

// the rich message caps (bots/api/rich-messages.md; the byte cap is the
// server's own markdown source limit)
const CHARS = 32768
const BYTES = 65536
const FOOT = "📝the parser\n✅4090 📁proj\n⬆️1.2K ⚡️45 ⬇️340"

const fits = (piece, footer) => [...piece].length + [...footer].length + 2 <= CHARS &&
  Buffer.byteLength(piece) + Buffer.byteLength(footer) + 2 <= BYTES

test("a body that fits is left whole", () => {
  const body = "hello\n\nworld"
  const parts = splitRich(body, FOOT)
  if (parts.length !== 1 || parts[0] !== body) throw new Error(`split a body that fits: ${JSON.stringify(parts)}`)
})

test("a long body is cut at paragraph breaks, each piece under the text limit", () => {
  const segs = Array.from({ length: 10 }, (_, i) => `p${i} ${"a".repeat(4000)}`)
  const body = segs.join("\n\n")
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) if (!fits(p, FOOT)) throw new Error(`piece over the limit: ${[...p].length}`)
  if (parts.join("\n\n") !== body) throw new Error("the split lost or reordered content")
})

test("CJK text is cut by the source-byte cap, not just by characters", () => {
  // 24000 characters, 72000 bytes: under the character cap, over the byte cap
  const body = "这是一段很长的测试文本。".repeat(2000)
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) if (!fits(p, FOOT)) throw new Error(`piece over the byte cap: ${Buffer.byteLength(p)}`)
  if (parts.join("") !== body) throw new Error("the split lost content")
})

test("a long list is cut by the block cap", () => {
  const body = Array.from({ length: 1200 }, (_, i) => `- item ${i}`).join("\n")
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) {
    const blocks = p.split("\n").filter((l) => l.trim()).length
    if (blocks > 500) throw new Error(`piece with ${blocks} blocks`)
  }
  if (parts.join("\n") !== body) throw new Error("the split lost content")
})

test("more pictures than one message takes are spread over several", () => {
  const body = Array.from({ length: 120 }, (_, i) => `![](tg://photo?id=im${i})`).join("\n\n")
  const parts = splitRich(body, FOOT)
  if (parts.length !== 3) throw new Error(`expected 3 pieces, got ${parts.length}`)
  for (const p of parts) {
    const media = (p.match(/!\[\]\(/g) ?? []).length
    if (media > 50) throw new Error(`piece with ${media} media`)
  }
  const all = (parts.join("\n\n").match(/!\[\]\(/g) ?? []).length
  if (all !== 120) throw new Error(`the split lost media: ${all}`)
})

test("a cut inside a code block closes and re-opens the fence", () => {
  const lines = Array.from({ length: 900 }, (_, i) => `line ${i} ${"x".repeat(40)}`)
  const body = `📤 **Read**\n\`\`\`\n${lines.join("\n")}\n\`\`\``
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) {
    const fences = p.split("\n").filter((l) => l.trim().startsWith("```")).length
    if (fences % 2 !== 0) throw new Error(`piece with an unbalanced fence:\n${p.slice(0, 200)}`)
  }
  const kept = parts.join("\n").split("\n").filter((l) => l.startsWith("line ")).length
  if (kept !== 900) throw new Error(`the split lost lines: ${kept}`)
})

test("a line longer than a whole message is cut on code point boundaries", () => {
  const body = "字".repeat(40000)
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) {
    if (!fits(p, FOOT)) throw new Error(`piece over the cap: ${Buffer.byteLength(p)} bytes`)
  }
  if (parts.join("") !== body) throw new Error("the split lost content")
  if (parts.some((p) => /�/.test(p))) throw new Error("a UTF-8 sequence was torn")
})

test("a code block holding blank lines is never cut apart", () => {
  const lines = Array.from({ length: 4000 }, (_, i) => `line ${i}\n`)
  const body = `📤 **Read**\n\`\`\`\n${lines.join("")}\`\`\``
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) {
    const fences = p.split("\n").filter((l) => l.trim().startsWith("```")).length
    if (fences % 2 !== 0) throw new Error(`piece with an unbalanced fence:\n${p.slice(0, 200)}`)
  }
  const kept = parts.join("\n").split("\n").filter((l) => l.startsWith("line ")).length
  if (kept !== 4000) throw new Error(`the split lost lines: ${kept}`)
})

test("a line longer than a whole message inside a code block keeps its fence", () => {
  const body = `📤 **Read**\n\`\`\`\n${"x".repeat(50000)}\n\`\`\``
  const parts = splitRich(body, FOOT)
  if (parts.length < 2) throw new Error(`too few pieces: ${parts.length}`)
  for (const p of parts) {
    const fences = p.split("\n").filter((l) => l.trim().startsWith("```")).length
    if (fences % 2 !== 0) throw new Error(`piece with an unbalanced fence:\n${p.slice(0, 200)}`)
  }
  const kept = parts.map((p) => p.split("\n").filter((l) => !l.trim().startsWith("```") && !l.startsWith("📤")).join("")).join("")
  if (kept !== "x".repeat(50000)) throw new Error(`the split lost content: ${kept.length}`)
})

test("the footer's own size comes out of every piece", () => {
  const footer = "x".repeat(2000)
  const body = "a".repeat(40000)
  const parts = splitRich(body, footer)
  for (const p of parts) {
    const total = [...p].length + [...footer].length + 2
    if (total > CHARS) throw new Error(`piece + footer = ${total} characters`)
  }
})
