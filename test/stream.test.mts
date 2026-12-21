import { test, beforeEach, afterEach } from "bun:test"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { onRequest, onResponse, reset, settled } from "../src/hooks.mts"
import { normalize } from "../src/options.mts"
import { toolKind } from "../src/request.mts"

const o = {
  enabled: true,
  server: "https://tg.example",
  chat: { chatId: -10042, topicId: 0 },
  tokens: ["tok"],
  keys: { "4090": { chat: { chatId: -10042, topicId: 3 } }, mac: { chat: { chatId: -10042, topicId: 5 } } },
  details: ["thinking", "text", "tool_use", "turn_done"],
  minInterval: 0,     // tests run the queue without its real spacing
  globalInterval: 0,
}

const posted = []
const fake_post = async (url, params) => {
  posted.push({ url, params })
  return { status: 200, text: JSON.stringify({ ok: true, result: { message_id: 1 } }) }
}
// src/telegram.mts's classify takes a post fn; inject through the module under
// test by swapping send? The hooks call send(o, topic, body, footer) from
// test. For hook-level tests we fake at the classify level: monkey-
// patch globalThis fetch instead — the one transport seam the module uses.
const real_fetch = globalThis.fetch
function use_fake_fetch() {
  globalThis.fetch = async (url, init) => {
    posted.push({ url: String(url), params: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
}
function use_failing_fetch(status = 429, body = { ok: false, description: "Too Many Requests", parameters: { retry_after: 1 } }) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

beforeEach(() => { reset(); posted.length = 0; use_fake_fetch() })
afterEach(() => { globalThis.fetch = real_fetch })

const ctx = (over = {}) => ({
  options: o,
  session: "s1",
  agent: "claude",
  protocol: "anthropic",
  cwd: "/home/u/proj",
  key: { id: "k1", name: "4090" },
  state: {},
  ...over,
})

const req = (last, tools = true) => JSON.stringify({
  model: "m",
  tools: tools ? [{ name: "Bash" }] : [],
  messages: [
    { role: "user", content: [{ type: "text", text: "fix the bug in the parser" }] },
    ...(last ? [last] : []),
  ],
})

const reply = (content) => JSON.stringify({ type: "message", role: "assistant", content, usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 45 } })

test("each content block is its own message with its footer, in the key's topic", async () => {
  const c = ctx()
  onRequest(req(), c)
  onResponse(reply([
    { type: "thinking", thinking: " hush " },
    { type: "text", text: " hello " },
    { type: "tool_use", id: "t1", name: "Bash", input: { cmd: "ls" } },
  ]), c)
  await settled()
  // 💭 + ⏳ + 🔧 — a reply that asks for a tool doesn't end the turn, no ✅
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  const topics = posted.map((p) => p.params.message_thread_id)
  if (posted.length < 3) throw new Error(`expected >= 3 messages, got ${posted.length}`)
  if (topics.some((t) => t !== 3)) throw new Error(`topic mismatch: ${topics}`)
  if (!bodies[0].startsWith("hush") || !bodies[0].includes("💭")) throw new Error(`first body wrong: ${bodies[0]}`)
  if (!bodies[1].startsWith("hello")) throw new Error(`second body wrong: ${bodies[1]}`)
  if (!bodies[2].includes("Bash") || !bodies[2].includes("ls")) throw new Error(`tool body wrong: ${bodies[2]}`)
  if (bodies.some((b) => b.includes("✅"))) throw new Error("done note on a tool reply")
  // footer carries the title fallback and the token counts
  if (!bodies[0].includes("fix the bug in the parser")) throw new Error("title fallback missing")
  if (!bodies[0].includes("1.2K") || !bodies[0].includes("340")) throw new Error("token counts missing")
})

test("a key with no own target uses the default; no default target = nothing", async () => {
  // no default target: a key with no override sends nothing
  const o2 = { ...o, chat: { chatId: 0, topicId: 0 }, keys: {} }
  onRequest(req(), ctx({ key: { id: "k2", name: "unknown" }, options: o2 }))
  onResponse(reply([{ type: "text", text: "hi" }]), ctx({ key: { id: "k2", name: "unknown" }, options: o2 }))
  await settled()
  if (posted.length !== 0) throw new Error("sent with no target at all")
  // a default target with a topic: an unmapped key falls back to it
  const o3 = { ...o, chat: { chatId: -10042, topicId: 9 }, keys: {} }
  const c = ctx({ key: { id: "k2", name: "unknown" }, options: o3 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "hi" }]), c)
  await settled()
  if (posted.length !== 2 || posted.some((p) => p.params.message_thread_id !== 9)) throw new Error("the default target's topic not honored")
})

test("a key whose own target is 0 is dropped, even with a default target", async () => {
  const o2 = { ...o, keys: { "4090": { chat: { chatId: 0, topicId: 0 } } } }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "dropped" }]), c)
  await settled()
  if (posted.length !== 0) throw new Error(`a key target of 0 still sent: ${posted.length}`)

  // a key with an override that names no target falls back to the default
  const o3 = { ...o, keys: { mac: { tokens: ["t2"] } } }
  const c2 = ctx({ key: { id: "k2", name: "mac" }, options: o3 })
  onRequest(req(), c2)
  onResponse(reply([{ type: "text", text: "goes" }]), c2)
  await settled()
  if (posted.length === 0) throw new Error("a key with no own target sent nothing")
})

test("subagent events are skipped", async () => {
  onRequest(req(), ctx({ kind: "subagent" }))
  onResponse(reply([{ type: "text", text: "sub" }]), ctx({ kind: "subagent" }))
  await settled()
  if (posted.length !== 0) throw new Error("subagent streamed")
})

test("a reply that asks for a tool keeps the turn; no done note", async () => {
  const c = ctx()
  onRequest(req(), c)
  onResponse(reply([{ type: "tool_use", id: "t9", name: "Bash", input: {} }]), c)
  await settled()
  // the tool_use event streams, but no ✅
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (bodies.some((b) => b.includes("✅"))) throw new Error("done note on a tool reply")
  // the turn continues: the next reply's tool result rides in, then text ends it
  onRequest(req({ role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "out" }] }), c)
  onResponse(reply([{ type: "text", text: "done now" }]), c)
  await settled()
  const bodies2 = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies2.some((b) => b.includes("✅"))) throw new Error("no done note after the continuation")
})

test("a failed turn pushes ❌", async () => {
  const c = ctx()
  onRequest(req(), c)
  onResponse("null", { ...c, success: false })
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.includes("❌"))) throw new Error("no failure note")
})

test("details gate the stream: text only", async () => {
  const o2 = { ...o, details: ["text"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([
    { type: "thinking", thinking: "quiet" },
    { type: "text", text: "visible" },
    { type: "tool_use", id: "t", name: "Bash", input: {} },
  ]), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (bodies.some((b) => b.includes("quiet") || b.includes("Bash"))) throw new Error("details not gating")
  if (!bodies.some((b) => b.startsWith("visible"))) throw new Error("text missing")
})

test("429 is waited out, then retried — not a fail-fast", async () => {
  let n = 0
  globalThis.fetch = async (url, init) => {
    n++
    return n < 3
      ? new Response(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 2 } }), { status: 429, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const { classify } = await import("../src/telegram.mts")
  const r = await classify("sendMessage", "tok", "https://tg.example", { chat_id: 1, text: "x" }, undefined, (s) => { /* instant */ })
  await r
  if (!r.ok) throw new Error(`429 not recovered: ${r.error}`)
  if (n < 3) throw new Error("no retry happened")
})

test("429 has its own budget: five waits, then a sixth 429 finally gives up", async () => {
  const { classify } = await import("../src/telegram.mts")
  const flood = () => new Response(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 0 } }), { status: 429, headers: { "content-type": "application/json" } })
  let n = 0
  globalThis.fetch = async () => (++n <= 5 ? flood() : new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200, headers: { "content-type": "application/json" } }))
  const waits = []
  const r = await classify("sendMessage", "tok", "https://tg.example", { chat_id: 1, text: "x" }, undefined, (s) => { waits.push(s) })
  if (!r.ok || r.id !== 7) throw new Error(`429 within its budget not recovered: ${r.error}`)
  if (n !== 6) throw new Error(`expected 6 calls (5 floods waited out), got ${n}`)
  if (waits.length !== 5) throw new Error(`expected 5 waits, got ${waits.length}`)

  n = 0
  globalThis.fetch = async () => { n++; return flood() }
  const r2 = await classify("sendMessage", "tok", "https://tg.example", { chat_id: 1, text: "x" }, undefined, () => {})
  if (r2.ok) throw new Error("a sixth 429 should fail the send")
  if (n !== 6) throw new Error(`expected 6 calls before giving up, got ${n}`)
})

test("debug off stays quiet; debug on writes the raw trace to debugFile, not stderr", async () => {
  const file = path.join(os.tmpdir(), `stream-debug-${process.pid}-${Date.now()}.jsonl`)
  const lines = []
  const real_log = console.log
  console.log = (...xs) => { lines.push(xs.map(String).join(" ")) }
  try {
    const quiet = ctx()
    onRequest(req(), quiet)
    onResponse(reply([{ type: "text", text: "quiet" }]), quiet)
    await settled()
    if (lines.length) throw new Error(`logged with debug off: ${lines[0]}`)
    if (fs.existsSync(file)) throw new Error("file written with debug off")

    const loud = ctx({ options: { ...o, debug: true, debugFile: file } })
    onRequest(req(), loud)
    onResponse(reply([{ type: "text", text: "loud answer" }]), loud)
    await settled()
    const { flush } = await import("../src/debug.mts")
    await flush()
    if (lines.length) throw new Error(`wrote to stderr with debug on: ${lines[0]}`)
    const logged = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    const types = logged.map((l) => l.type)
    for (const want of ["hook", "call", "reply"]) {
      if (!types.includes(want)) throw new Error(`file log missing ${want}: ${types}`)
    }
    if (!logged.every((l) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(l.ts))) throw new Error("ts is not RFC 3339 with milliseconds")

    // a hook line: the hook's name, the gateway's ctx, the body as it came
    const asked = logged.find((l) => l.type === "hook" && l.hook === "onRequest")
    if (!asked.body.messages) throw new Error("hook body is not the parsed request")
    if (!JSON.stringify(asked.body).includes("fix the bug in the parser")) throw new Error("raw request missing")
    if (asked.ctx.key.name !== "4090" || asked.ctx.session !== "s1") throw new Error("hook ctx missing")
    if ("options" in asked.ctx || "signal" in asked.ctx) throw new Error("hook ctx kept options/signal")

    // a call line: the Bot API method and the params exactly as posted
    const call = logged.find((l) => l.type === "call" && l.method === "sendRichMessage")
    if (call.params.chat_id !== -10042 || call.params.message_thread_id !== 3) throw new Error("call params wrong")
    if (!call.params.rich_message.markdown.includes("loud answer")) throw new Error("call params lost the body")

    // a reply line: Telegram's answer as it came
    const rep = logged.find((l) => l.type === "reply" && l.status === 200)
    if (rep.body.ok !== true || rep.body.result.message_id == null) throw new Error("reply body wrong")

    // the ✅ flip is another call/reply pair (editMessageText)
    if (!logged.some((l) => l.type === "call" && l.method === "editMessageText")) throw new Error("edit call missing")
  } finally {
    console.log = real_log
    try { fs.unlinkSync(file) } catch {}
  }
})

test("a failed send shows as a reply line carrying Telegram's own words", async () => {
  const file = path.join(os.tmpdir(), `stream-fail-${process.pid}-${Date.now()}.jsonl`)
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, description: "chat not found" }), { status: 400, headers: { "content-type": "application/json" } })
    const c = ctx({ options: { ...o, debug: true, debugFile: file } })
    onRequest(req(), c)
    onResponse(reply([{ type: "text", text: "x" }]), c)
    await settled()
    const { flush } = await import("../src/debug.mts")
    await flush()
    const logged = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    const failed = logged.filter((l) => l.type === "reply" && l.body?.ok === false)
    if (!failed.length) throw new Error("no failed reply line")
    if (!failed.some((l) => l.status === 400 && l.body.description === "chat not found")) throw new Error("Telegram's words missing")
  } finally { try { fs.unlinkSync(file) } catch {} }
})

test("the debug file rotates once it passes debugFileMax, which is configurable", async () => {
  const file = path.join(os.tmpdir(), `stream-cap-${process.pid}-${Date.now()}.jsonl`)
  try {
    fs.writeFileSync(file, "x".repeat(2 * 1024 * 1024 + 1))
    // 2 MiB is over a 1 MiB cap: the file becomes .1 and a new one starts
    const small = ctx({ options: { ...o, debug: true, debugFile: file, debugFileMax: 1 } })
    onRequest(req(), small)
    await settled()
    const { flush } = await import("../src/debug.mts")
    await flush()
    const logged = fs.readFileSync(file, "utf8").trim().split("\n")
    if (logged.length !== 1) throw new Error(`expected a fresh file at 1 MiB, got ${logged.length} lines`)
    if (JSON.parse(logged[0]).type !== "hook") throw new Error("the new line is missing")
    if (!fs.readFileSync(`${file}.1`, "utf8").startsWith("xxxx")) throw new Error("the full slice was not rotated to .1")
  } finally {
    try { fs.unlinkSync(file) } catch {}
    try { fs.unlinkSync(`${file}.1`) } catch {}
  }

  const file2 = path.join(os.tmpdir(), `stream-cap2-${process.pid}-${Date.now()}.jsonl`)
  try {
    fs.writeFileSync(file2, "x".repeat(2 * 1024 * 1024 + 1))
    // the default 10 MiB cap leaves a 2 MiB file alone
    const big = ctx({ options: { ...o, debug: true, debugFile: file2 } })
    onRequest(req(), big)
    await settled()
    const { flush } = await import("../src/debug.mts")
    await flush()
    const text = fs.readFileSync(file2, "utf8")
    if (!text.startsWith("xxxx")) throw new Error("the file was truncated under the cap")
    if (!text.trim().endsWith("}")) throw new Error("the new line was not appended")
  } finally { try { fs.unlinkSync(file2) } catch {} }
})

test("debugFileKeep keeps N files: the oldest slice is deleted, the rest shift back", async () => {
  const file = path.join(os.tmpdir(), `stream-keep-${process.pid}-${Date.now()}.jsonl`)
  const { flush } = await import("../src/debug.mts")
  try {
    fs.writeFileSync(file, "x".repeat(2 * 1024 * 1024 + 1)) // the current file, over the cap
    fs.writeFileSync(`${file}.1`, "one\n")
    fs.writeFileSync(`${file}.2`, "two\n")
    // keep 3 files in all: current + .1 + .2, so .2's old content drops
    const c = ctx({ options: { ...o, debug: true, debugFile: file, debugFileMax: 1, debugFileKeep: 3 } })
    onRequest(req(), c)
    await settled()
    await flush()
    if (!fs.readFileSync(`${file}.1`, "utf8").startsWith("xxxx")) throw new Error("the current file did not become .1")
    if (fs.readFileSync(`${file}.2`, "utf8") !== "one\n") throw new Error(".1 did not shift to .2")
    if (fs.existsSync(`${file}.3`)) throw new Error("the split went past the keep limit")
    if (fs.existsSync(`${file}.0`)) throw new Error("a .0 slice appeared")
    if (fs.readFileSync(file, "utf8").trim().split("\n").length !== 1) throw new Error("the new file did not start fresh")
  } finally {
    for (let i = 0; i <= 4; i++) try { fs.unlinkSync(`${file}.${i}`) } catch {}
    try { fs.unlinkSync(file) } catch {}
  }
})

test("a lowered debugFileKeep drops the slices it no longer allows; keep 1 restarts in place", async () => {
  const file = path.join(os.tmpdir(), `stream-lower-${process.pid}-${Date.now()}.jsonl`)
  const { flush } = await import("../src/debug.mts")
  try {
    fs.writeFileSync(file, "x".repeat(2 * 1024 * 1024 + 1))
    for (const n of [1, 2, 3, 4]) fs.writeFileSync(`${file}.${n}`, `${n}\n`)
    const c = ctx({ options: { ...o, debug: true, debugFile: file, debugFileMax: 1, debugFileKeep: 2 } })
    onRequest(req(), c)
    await settled()
    await flush()
    if (fs.existsSync(`${file}.2`) || fs.existsSync(`${file}.3`) || fs.existsSync(`${file}.4`)) throw new Error("a lowered keep left slices behind")
    if (!fs.readFileSync(`${file}.1`, "utf8").startsWith("xxxx")) throw new Error("the current file did not become .1")
  } finally {
    for (let i = 0; i <= 4; i++) try { fs.unlinkSync(`${file}.${i}`) } catch {}
    try { fs.unlinkSync(file) } catch {}
  }

  const one = path.join(os.tmpdir(), `stream-keep1-${process.pid}-${Date.now()}.jsonl`)
  try {
    fs.writeFileSync(one, "x".repeat(2 * 1024 * 1024 + 1))
    const c = ctx({ options: { ...o, debug: true, debugFile: one, debugFileMax: 1, debugFileKeep: 1 } })
    onRequest(req(), c)
    await settled()
    await flush()
    if (fs.existsSync(`${one}.1`)) throw new Error("keep 1 made a slice")
    if (fs.readFileSync(one, "utf8").trim().split("\n").length !== 1) throw new Error("keep 1 did not restart in place")
  } finally { try { fs.unlinkSync(one) } catch {} }
})

test("options merge with defaults", () => {
  const merged = normalize({ token: "t" })
  if (merged.server !== "https://api.telegram.org") throw new Error("server default wrong")
  if (merged.enabled !== true) throw new Error("enabled default wrong")
  if (merged.debug !== false) throw new Error("debug default wrong")
  if (merged.debugFile !== "magpie-telegram-stream.jsonl") throw new Error("debugFile default wrong")
  if (merged.debugFileMax !== 10) throw new Error("debugFileMax default wrong")
  if (merged.debugFileKeep !== 5) throw new Error("debugFileKeep default wrong")
  if (merged.minInterval !== 1000) throw new Error("minInterval default wrong")
  if (merged.globalInterval !== 33) throw new Error("globalInterval default wrong")
  if (merged.translateModel !== "") throw new Error("translateModel default wrong")
  if (merged.titleChars !== 30) throw new Error("titleChars default wrong")
  if (merged.translateTimeout !== 120) throw new Error("translateTimeout default wrong")
  if (merged.details.length !== 8) throw new Error("details default wrong")
  if (!Array.isArray(merged.subagentDetails) || merged.subagentDetails.length !== 0) throw new Error("subagentDetails default wrong")
})

test("footer: a zero token count drops its label; K drops its .0", async () => {
  const { render } = await import("../src/footer.mts")
  const f = render(
    { footerFormat: "⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}", status: "", key_name: "4090" },
    { session: "s", folder: "~/p", title: "t" },
    { get: (k) => ({ input_tokens: 43008, cache_read_input_tokens: 0, output_tokens: 7 })[k] },
  )
  if (f !== "⬆️43K ⬇️7") throw new Error(`footer wrong: ${f}`)
})

test("footer {model} renders the request's model", async () => {
  const { render } = await import("../src/footer.mts")
  const f = render(
    { footerFormat: "🖥{key_name} · {model}", status: "", key_name: "4090" },
    { session: "s", folder: "p", title: "t", model: "claude-opus-5-5" },
    {},
  )
  if (f !== "🖥4090 · claude-opus-5-5") throw new Error(`model footer wrong: ${f}`)

  const o2 = { ...o, footerFormat: "{status} {model}" }
  const c = ctx({ options: o2, model: "claude-opus-5-5" })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "m" }]), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.includes("⏳ claude-opus-5-5"))) throw new Error("model missing from the hook's footer")
})

test("a continued session still earns a title from its later prompts", async () => {
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers…"
  const c = ctx()
  const cont = JSON.stringify({
    model: "m",
    tools: [{ name: "Bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: summary }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "now fix the footer" }] },
    ],
  })
  onRequest(cont, c)
  onResponse(reply([{ type: "tool_use", id: "t", name: "Bash", input: {} }]), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (bodies.some((b) => b.includes("This session is being continued"))) throw new Error("summary became the title")
  if (!bodies.some((b) => b.includes("now fix the footer"))) throw new Error("the real prompt never became the title")
})

test("a footer line left with only {status} vanishes", async () => {
  const { render } = await import("../src/footer.mts")
  const f = render(
    { footerFormat: "{status}【{title}】\n🖥{key_name} 📁{folder}", status: "🔧", key_name: "4090" },
    { session: "s", folder: "magpie", title: "" },
    {},
  )
  if (f !== "🖥4090 📁magpie") throw new Error(`lone emoji line kept: ${JSON.stringify(f)}`)
  const g = render(
    { footerFormat: "{status}【{title}】\n🖥{key_name}", status: "🔧", key_name: "4090" },
    { session: "s", folder: "p", title: "t" },
    {},
  )
  if (g !== "🔧【t】\n🖥4090") throw new Error(`titled line wrong: ${JSON.stringify(g)}`)
})

test("a footer line whose fields are all empty vanishes, its emoji with it", async () => {
  const { render } = await import("../src/footer.mts")
  // the 📝{title} line of a template while there is no title
  const f = render(
    { footerFormat: "📝{title}\n{status}{key_name} 📁{folder}", status: "⏳", key_name: "4090" },
    { session: "s", folder: "magpie", title: "" },
  )
  if (f !== "⏳4090 📁magpie") throw new Error(`the emoji-only line stayed: ${JSON.stringify(f)}`)
  const g = render({ footerFormat: "📝{title}", status: "⏳", key_name: "" }, { session: "s", folder: "p", title: "fix it" })
  if (g !== "📝fix it") throw new Error(`a title did not render: ${JSON.stringify(g)}`)
  // a line of literal text alone is the user's own and stays
  const h = render({ footerFormat: "---\n📝{title}", status: "⏳", key_name: "" }, { session: "s", folder: "", title: "" })
  if (h !== "---") throw new Error(`a literal line was dropped: ${JSON.stringify(h)}`)
})

test("titleChars sets how much of the prompt the title shows, and 0 hides it", async () => {
  const c = ctx({ options: { ...o, titleChars: 10 } })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: " done " }]), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.includes("<footer>📝fix the bu<br/>"))) throw new Error(`the title was not cut at 10: ${bodies.join(" | ")}`)
  if (bodies.some((b) => b.includes("📝fix the bug in"))) throw new Error("the whole prompt became the title")

  const before = posted.length
  const c2 = ctx({ options: { ...o, titleChars: 0 }, session: "s2" })
  onRequest(req(), c2)
  onResponse(reply([{ type: "text", text: " done " }]), c2)
  await settled()
  const more = posted.slice(before).map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (more.some((b) => b.includes("📝"))) throw new Error("titleChars 0 still rendered a title line")
})

test("prompt streams the user's question once per turn, not again on retries", async () => {
  const o2 = { ...o, details: ["prompt", "text"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onRequest(req(), c) // a retried request carries the same prompt again
  onResponse(reply([{ type: "tool_use", id: "t", name: "Bash", input: {} }]), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  const prompts = bodies.filter((b) => b.startsWith("fix the bug in the parser\n\n<footer>"))
  if (prompts.length !== 1) throw new Error(`expected one prompt message, got ${prompts.length}`)
  if (!prompts[0].includes("💬4090")) throw new Error("prompt footer lost its status")
})

test("tool_result streams the answer the next request carries, deduped", async () => {
  const o2 = { ...o, details: ["tool_result"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "tool_use", id: "t9", name: "Bash", input: {} }]), c)
  await settled()
  posted.length = 0
  const withResult = JSON.stringify({
    model: "m",
    tools: [{ name: "Bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "fix it" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "the output" }] },
    ],
  })
  onRequest(withResult, c)
  onRequest(withResult, c) // retry: the same result must not stream twice
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  const results = bodies.filter((b) => b.startsWith("📤"))
  if (results.length !== 1) throw new Error(`expected one result message, got ${results.length}`)
  if (!results[0].includes("Bash") || !results[0].includes("the output")) throw new Error(`result body wrong: ${results[0]}`)
})

// a 64×64 PNG, inline so the suite runs on any machine — a real picture,
// because the tests compare the uploaded bytes with the file's
const IMG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAb0lEQVR42u3aMREAMAgEQVzFNaIwQgRQUaXI/swZ2PrjZPXPBQAAAAAAAAAAAAAAAAAAAABg3esBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABwkAAAAAAAAAAAAAAAAAAAAAACjC6IMOuDFPE/XAAAAAElFTkSuQmCC",
  "base64",
)
const IMG_B64 = IMG_BYTES.toString("base64")

function imageRequest(b64 = IMG_B64, media = "image/png") {
  return JSON.stringify({
    model: "m",
    tools: [{ name: "Read" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "look at this picture" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "AI-Wave-Logo.min.png" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "image", source: { type: "base64", media_type: media, data: b64 } }] }] },
    ],
  })
}

test("an image a tool read is embedded in the rich message — the real bytes, once", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], body: init.body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: { ...o, details: ["tool_result"] } })
  onRequest(req(), c) // opens the turn
  onRequest(imageRequest(), c)
  onRequest(imageRequest(), c) // a retried request carries the same image again
  await settled()
  const multipart = calls.filter((x) => x.body instanceof FormData)
  if (multipart.length !== 1) throw new Error(`expected one rich message with media, got ${multipart.length}`)
  if (multipart[0].method !== "sendRichMessage") throw new Error(`media went via ${multipart[0].method}`)
  const form = multipart[0].body
  if (form.get("chat_id") !== "-10042" || form.get("message_thread_id") !== "3") throw new Error("wrong target")
  const rich = JSON.parse(String(form.get("rich_message")))
  if (!rich.markdown.includes("tg://photo?id=")) throw new Error(`no embed link: ${rich.markdown}`)
  if (rich.media.length !== 1) throw new Error(`expected one media entry, got ${rich.media.length}`)
  const entry = rich.media[0]
  if (entry.media.type !== "photo" || entry.media.media !== `attach://${entry.id}`) throw new Error(`bad media entry: ${JSON.stringify(entry)}`)
  const blob = form.get(entry.id)
  if (!(blob instanceof Blob)) throw new Error("no attach:// part")
  if (blob.size !== IMG_BYTES.length) throw new Error(`photo size ${blob.size} != ${IMG_BYTES.length}`)
  if (!Buffer.from(await blob.arrayBuffer()).equals(IMG_BYTES)) throw new Error("the attached bytes differ from the file")
})

test("a format Telegram cannot show as a photo embeds as a document", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], body: init.body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: { ...o, details: ["tool_result"] } })
  onRequest(req(), c)
  onRequest(imageRequest(Buffer.from("RIFF....WEBP").toString("base64"), "image/webp"), c)
  await settled()
  const form = calls.find((x) => x.body instanceof FormData)?.body
  if (!(form instanceof FormData)) throw new Error("no multipart rich message")
  const rich = JSON.parse(String(form.get("rich_message")))
  if (!rich.markdown.includes("tg://document?id=")) throw new Error(`no document link: ${rich.markdown}`)
  if (rich.media[0].media.type !== "document") throw new Error(`webp went as ${rich.media[0].media.type}`)
})

test("more pictures than one rich message takes are split across messages", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], body: init.body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const pictures = (n) => JSON.stringify({
    model: "m",
    tools: [{ name: "Read" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "look at these" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: Array.from({ length: n }, () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: IMG_B64 } })) }] },
    ],
  })
  const c = ctx({ options: { ...o, details: ["tool_result"] } })
  onRequest(req(), c)
  onRequest(pictures(60), c)
  await settled()
  const multipart = calls.filter((x) => x.body instanceof FormData)
  if (multipart.length !== 2) throw new Error(`expected 2 picture messages, got ${multipart.length}`)
  let total = 0
  for (const x of multipart) {
    const rich = JSON.parse(String(x.body.get("rich_message")))
    if (rich.media.length > 50) throw new Error(`a message carried ${rich.media.length} media`)
    total += rich.media.length
    // only the pictures this piece links travel with it
    for (const m of rich.media) if (!rich.markdown.includes(m.id)) throw new Error(`unlinked media ${m.id}`)
  }
  if (total !== 60) throw new Error(`the split lost media: ${total}`)
})

test("a reply past the rich limits is split across messages, never dropped", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], params: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const said = "这是一段很长的测试文本。".repeat(2000)
  const c = ctx()
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: said }]), c)
  await settled()
  const sends = calls.filter((x) => x.method === "sendRichMessage")
  if (sends.length < 2) throw new Error(`expected several messages, got ${sends.length}`)
  for (const x of sends) {
    const md = x.params.rich_message.markdown
    if ([...md].length > 32768) throw new Error(`a message over the character cap: ${[...md].length}`)
    if (Buffer.byteLength(md) > 65536) throw new Error(`a message over the byte cap: ${Buffer.byteLength(md)}`)
  }
  const whole = sends.map((x) => x.params.rich_message.markdown.replace(/\n\n<footer>[\s\S]*<\/footer>$/, "")).join("")
  if (whole !== said) throw new Error(`the split lost content: ${whole.length} of ${said.length} characters`)
})

// a reply may carry pictures: Gemini puts them in inlineData parts, a Chat
// model in image_url parts beside the content, Responses in an
// image_generation_call item
function capture_calls() {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], body: init.body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return calls
}

const geminiRequest = () => JSON.stringify({
  model: "gemini-3-pro-image",
  tools: [{ functionDeclarations: [{ name: "draw" }] }],
  contents: [{ role: "user", parts: [{ text: "draw the wave logo" }] }],
})
const geminiReply = (parts) => JSON.stringify({ candidates: [{ content: { role: "model", parts } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })

test("pictures a Gemini reply carries ride one rich message, the real bytes", async () => {
  const calls = capture_calls()
  const c = ctx({ protocol: "gemini", options: { ...o, details: ["text"] } })
  onRequest(geminiRequest(), c)
  onResponse(geminiReply([
    { text: "here it is" },
    { inlineData: { mimeType: "image/png", data: IMG_B64 } },
    { inlineData: { mimeType: "image/png", data: IMG_B64 } },
  ]), c)
  await settled()
  const multipart = calls.filter((x) => x.body instanceof FormData)
  if (multipart.length !== 1) throw new Error(`expected one picture message, got ${multipart.length}`)
  const form = multipart[0].body
  if (form.get("message_thread_id") !== "3") throw new Error("wrong topic")
  const rich = JSON.parse(String(form.get("rich_message")))
  if (!rich.markdown.startsWith("🖼️")) throw new Error(`picture body wrong: ${rich.markdown}`)
  if (rich.media.length !== 2 || !rich.markdown.includes("tg://photo?id=")) throw new Error(`bad media: ${JSON.stringify(rich.media)}`)
  for (const entry of rich.media) {
    const blob = form.get(entry.id)
    if (!(blob instanceof Blob) || !Buffer.from(await blob.arrayBuffer()).equals(IMG_BYTES)) throw new Error("the attached bytes differ from the file")
  }
  // the text went on its own, and the ✅ flip re-sent no picture
  const texts = calls.filter((x) => x.method === "sendRichMessage" && !(x.body instanceof FormData))
  if (!texts.some((x) => JSON.parse(String(x.body)).rich_message.markdown.includes("here it is"))) throw new Error("no text message")
  // usageMetadata's counts reach the footer
  if (!texts.some((x) => JSON.parse(String(x.body)).rich_message.markdown.includes("⬆️10"))) throw new Error("usage missing from the footer")
  const edits = calls.filter((x) => x.method === "editMessageText")
  if (edits.length !== 1 || String(edits[0].body).includes("tg://")) throw new Error("the flip carried the picture")
})

test("a Chat reply's inline picture (a data: URL) is embedded too", async () => {
  const calls = capture_calls()
  const c = ctx({ protocol: "chat", options: { ...o, details: ["text"] } })
  onRequest(JSON.stringify({ model: "m", tools: [{ type: "function", function: { name: "draw" } }], messages: [{ role: "user", content: "draw one" }] }), c)
  onResponse(JSON.stringify({
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "made it", images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${IMG_B64}` } }] } }],
    usage: { prompt_tokens: 3, completion_tokens: 4 },
  }), c)
  await settled()
  const multipart = calls.filter((x) => x.body instanceof FormData)
  if (multipart.length !== 1) throw new Error(`expected one picture message, got ${multipart.length}`)
  const rich = JSON.parse(String(multipart[0].body.get("rich_message")))
  if (rich.media.length !== 1 || !rich.markdown.includes("tg://photo?id=")) throw new Error(`bad media: ${JSON.stringify(rich.media)}`)
  const blob = multipart[0].body.get(rich.media[0].id)
  if (!Buffer.from(await blob.arrayBuffer()).equals(IMG_BYTES)) throw new Error("the attached bytes differ from the file")
})

test("a Responses image_generation_call is embedded, its format sniffed, the turn ended", async () => {
  const calls = capture_calls()
  const c = ctx({ protocol: "responses", options: { ...o, details: ["text"] } })
  onRequest(JSON.stringify({
    model: "m",
    tools: [{ type: "function", name: "draw" }],
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "draw" }] }],
  }), c)
  onResponse(JSON.stringify({
    id: "resp_1",
    status: "completed",
    output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "here" }] },
      { type: "image_generation_call", id: "ig_1", status: "completed", result: IMG_B64 },
    ],
    usage: { input_tokens: 3, output_tokens: 4 },
  }), c)
  await settled()
  const multipart = calls.filter((x) => x.body instanceof FormData)
  if (multipart.length !== 1) throw new Error(`expected one picture message, got ${multipart.length}`)
  const rich = JSON.parse(String(multipart[0].body.get("rich_message")))
  if (rich.media.length !== 1 || !rich.markdown.includes("tg://photo?id=")) throw new Error(`bad media: ${JSON.stringify(rich.media)}`)
  const blob = multipart[0].body.get(rich.media[0].id)
  if (!Buffer.from(await blob.arrayBuffer()).equals(IMG_BYTES)) throw new Error("the attached bytes differ from the file")
  // an image_generation_call runs server-side: the turn still ends, ✅ flipped
  const edits = calls.filter((x) => x.method === "editMessageText")
  if (edits.length !== 1) throw new Error(`expected the ⏳ flip, got ${edits.length}`)
  if (!JSON.parse(String(edits[0].body)).rich_message.markdown.includes("✅")) throw new Error("no ✅ on the flip")
})

test("a Chat tool result continues the turn: no re-open, deduped, named", async () => {
  const c = ctx({ protocol: "chat", options: { ...o, details: ["tool_result"] } })
  const chat = (messages) => JSON.stringify({ model: "m", tools: [{ type: "function", function: { name: "Bash" } }], messages })
  onRequest(chat([{ role: "user", content: "run it" }]), c)
  onResponse(JSON.stringify({
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: "{\"cmd\":\"ls\"}" } }] } }],
  }), c)
  await settled()
  posted.length = 0
  const cont = chat([
    { role: "user", content: "run it" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "file1" }, { type: "text", text: "file2" }] },
  ])
  onRequest(cont, c)
  onRequest(cont, c) // a retried request carries the same result again
  await settled()
  const results = posted.map((p) => p.params.rich_message?.markdown ?? "").filter((b) => b.startsWith("📤"))
  if (results.length !== 1) throw new Error(`expected one result message, got ${results.length}`)
  if (!results[0].includes("**Bash**")) throw new Error(`the call's name is missing: ${results[0]}`)
  if (!results[0].includes("file1") || !results[0].includes("file2")) throw new Error(`the output is missing: ${results[0]}`)
})

test("a Responses tool result names its call from the function_call item", async () => {
  const c = ctx({ protocol: "responses", options: { ...o, details: ["tool_result"] } })
  const body = (input) => JSON.stringify({ model: "m", tools: [{ type: "function", name: "Bash" }], input })
  onRequest(body([{ type: "message", role: "user", content: [{ type: "input_text", text: "run" }] }]), c)
  onResponse(JSON.stringify({ status: "completed", output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "Bash", arguments: "{}" }] }), c)
  await settled()
  posted.length = 0
  onRequest(body([
    { type: "message", role: "user", content: [{ type: "input_text", text: "run" }] },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "Bash", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: "total 0" },
  ]), c)
  await settled()
  const said = posted.map((p) => p.params.rich_message?.markdown ?? "").find((b) => b.startsWith("📤"))
  if (!said || !said.includes("**Bash**")) throw new Error(`the call's name is missing: ${said}`)
  if (!said.includes("total 0")) throw new Error(`the output is missing: ${said}`)
})

test("a Responses tool result's content list carries text and a picture", async () => {
  const calls = capture_calls()
  const c = ctx({ protocol: "responses", options: { ...o, details: ["tool_result"] } })
  const body = (input) => JSON.stringify({ model: "m", tools: [{ type: "function", name: "Read" }], input })
  onRequest(body([{ type: "message", role: "user", content: [{ type: "input_text", text: "look" }] }]), c)
  onResponse(JSON.stringify({ status: "completed", output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "Read", arguments: "{}" }] }), c)
  await settled()
  onRequest(body([
    { type: "message", role: "user", content: [{ type: "input_text", text: "look" }] },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "Read", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: [
      { type: "input_text", text: "screenshot taken" },
      { type: "input_image", image_url: `data:image/png;base64,${IMG_B64}` },
    ] },
  ]), c)
  await settled()
  const form = calls.filter((x) => x.body instanceof FormData).at(-1)?.body
  if (!(form instanceof FormData)) throw new Error("no picture message")
  const rich = JSON.parse(String(form.get("rich_message")))
  if (!rich.markdown.includes("screenshot taken") || !rich.markdown.includes("tg://photo?id=")) throw new Error(`bad body: ${rich.markdown}`)
  const blob = form.get(rich.media[0].id)
  if (!Buffer.from(await blob.arrayBuffer()).equals(IMG_BYTES)) throw new Error("the attached bytes differ from the file")
})

test("a Gemini functionResponse's own part carries the picture a tool read", async () => {
  const calls = capture_calls()
  const c = ctx({ protocol: "gemini", options: { ...o, details: ["tool_result"] } })
  onRequest(geminiRequest(), c)
  onResponse(geminiReply([{ functionCall: { id: "c1", name: "Read", args: {} } }]), c)
  await settled()
  onRequest(JSON.stringify({
    model: "gemini-3-pro",
    tools: [{ functionDeclarations: [{ name: "Read" }] }],
    contents: [
      { role: "user", parts: [{ text: "look" }] },
      { role: "model", parts: [{ functionCall: { id: "c1", name: "Read", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "Read", response: { output: "read one file" }, parts: [{ inlineData: { mimeType: "image/png", data: IMG_B64 } }] } }] },
    ],
  }), c)
  await settled()
  const form = calls.filter((x) => x.body instanceof FormData).at(-1)?.body
  if (!(form instanceof FormData)) throw new Error("no picture message")
  const rich = JSON.parse(String(form.get("rich_message")))
  if (!rich.markdown.includes("read one file")) throw new Error(`the output is missing: ${rich.markdown}`)
  if (!rich.markdown.includes("tg://photo?id=")) throw new Error(`no embed link: ${rich.markdown}`)
  const blob = form.get(rich.media[0].id)
  if (!Buffer.from(await blob.arrayBuffer()).equals(IMG_BYTES)) throw new Error("the attached bytes differ from the file")
})

test("error streams the reply's own failure text; a failed turn does not repeat it", async () => {
  const o2 = { ...o, details: ["error", "turn_done"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), { ...c, success: false })
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  const errs = bodies.filter((b) => b.includes("Overloaded"))
  if (errs.length !== 1) throw new Error(`expected one error message, got ${errs.length}`)
  if (bodies.filter((b) => b.includes("❌")).length !== 1) throw new Error("the failure was noted twice")
})

test("truncated notes a reply cut at max_tokens", async () => {
  const o2 = { ...o, details: ["text", "truncated"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(JSON.stringify({ type: "message", role: "assistant", stop_reason: "max_tokens", content: [{ type: "text", text: "half an ans" }], usage: {} }), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.includes("✂️"))) throw new Error("no truncation note")
})

test("subagents follow their own type filter and stream with a [sub] tag; empty, they send nothing", async () => {
  // off: subagentDetails empty (the default), nothing
  const off = ctx({ kind: "subagent" })
  onRequest(req(), off)
  onResponse(reply([{ type: "text", text: "sub" }]), off)
  await settled()
  if (posted.length !== 0) throw new Error("subagent streamed with its filter empty")

  // on, and only its text: thinking is off for the subagent even though the
  // main agent has it on
  const o2 = { ...o, details: ["thinking", "text"], subagentDetails: ["text"] }
  const parent = ctx({ options: o2 })
  onRequest(req(), parent)
  const sub = ctx({ options: o2, kind: "subagent" })
  onRequest(req({ role: "user", content: [{ type: "text", text: "sub task" }] }), sub)
  onResponse(reply([
    { type: "thinking", thinking: "sub thoughts" },
    { type: "text", text: "sub answer" },
  ]), sub)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.includes("[sub] sub answer"))) throw new Error("subagent not tagged")
  if (bodies.some((b) => b.includes("sub thoughts"))) throw new Error("subagent thinking slipped past its own filter")
  // the parent's turn is still open: its reply now streams and flips
  posted.length = 0
  onResponse(reply([{ type: "thinking", thinking: "parent thoughts" }, { type: "text", text: "parent answer" }]), parent)
  await settled()
  const after = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!after.some((b) => b.includes("parent thoughts"))) throw new Error("the main agent lost its thinking")
  if (!after.some((b) => b.includes("parent answer"))) throw new Error("parent's turn was closed by the subagent")
})

test("a system message after the user's does not hide the turn (captured shape)", async () => {
  // this client sends [user, system]: the system prompt rides as the last
  // message, and every request used to read as "no open turn" — nothing
  // streamed at all until this was fixed
  const withTrailingSystem = JSON.stringify({
    model: "m",
    tools: [{ name: "Bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "今日武汉天气" }] },
      { role: "system", content: "# Environment\nYou have been invoked…" },
    ],
  })
  const c = ctx()
  onRequest(withTrailingSystem, c)
  onResponse(reply([{ type: "text", text: "我来查一下" }]), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.startsWith("我来查一下"))) throw new Error("the turn never opened with a trailing system message")
  if (!bodies.some((b) => b.includes("✅"))) throw new Error("the turn never closed")
})

test("tool results are found when the newest user message is not the last one", async () => {
  const o2 = { ...o, details: ["tool_result"] }
  const c = ctx({ options: o2 })
  // open the turn first: a tool result rides in on a later request
  onRequest(req(), c)
  await settled()
  posted.length = 0
  const body = JSON.stringify({
    model: "m",
    tools: [{ name: "Bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "output here" }] },
      { role: "system", content: "# Environment" },
    ],
  })
  onRequest(body, c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.startsWith("📤 **Bash**") && b.includes("output here"))) throw new Error("tool result lost behind a trailing system message")
})

test("lazy open: a conversation met mid-tool-loop still streams, and closes", async () => {
  // no earlier onRequest: the plugin met this session while a tool loop ran
  const c = ctx({ query: "查一下武汉天气", options: { ...o, details: ["prompt", "text", "tool_result", "turn_done"] } })
  const midLoop = JSON.stringify({
    model: "m",
    tools: [{ name: "Bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "查一下武汉天气" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "sunny" }] },
    ],
  })
  onRequest(midLoop, c)
  onRequest(midLoop, c) // a retried request must not repeat the prompt or the result
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (bodies.filter((b) => b.startsWith("查一下武汉天气\n\n<footer>")).length !== 1) throw new Error("the lazy prompt streamed wrong")
  if (bodies.filter((b) => b.startsWith("📤")).length !== 1) throw new Error("the tool result streamed wrong")
  // the model answers without a tool: the turn closes with an in-place ✅
  posted.length = 0
  onResponse(reply([{ type: "text", text: "武汉今天晴" }]), c)
  await settled()
  const after = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!after.some((b) => b.includes("✅"))) throw new Error("a lazily opened turn never closed")
})

test("lazy open does not fire on a notification or with no query", async () => {
  const notif = JSON.stringify({
    model: "m",
    tools: [{ name: "Bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>…</task-notification>" }] },
    ],
  })
  onRequest(notif, ctx({ query: "" }))
  await settled()
  if (posted.length !== 0) throw new Error("a notification opened a turn")
})

test("a rate-limited message holds its place: later ones do not overtake it", async () => {
  const order = []
  let n = 0
  globalThis.fetch = async (url, init) => {
    const md = JSON.parse(init.body).rich_message?.markdown ?? ""
    const tag = md.trimStart()[0] // A, B or C
    if (tag === "B" && !order.includes("B-retry")) {
      order.push("B-retry")
      return new Response(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 0 } }), { status: 429, headers: { "content-type": "application/json" } })
    }
    order.push(tag)
    return new Response(JSON.stringify({ ok: true, result: { message_id: ++n } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const o2 = { ...o, details: ["text"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  // stop_reason tool_use: the turn stays open, so no ✅ edit muddies the order
  onResponse(JSON.stringify({ type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "A" }, { type: "text", text: "B" }, { type: "text", text: "C" }], usage: {} }), c)
  await settled()
  if (order.join("") !== "AB-retryBC") throw new Error(`out of order: ${order.join(" ")}`)
})

test("topics of one chat send in order (flood control is per chat); different chats run in parallel", async () => {
  const o2 = { ...o, details: ["text"] }
  const c1 = ctx({ options: o2 })                                   // chat -10042, topic 3
  const c2 = ctx({ options: o2, session: "s2", key: { id: "k2", name: "mac" } }) // same chat, topic 5
  const c3 = ctx({ options: { ...o2, keys: { "4090": { chat: { chatId: -10099, topicId: 3 } } } }, session: "s3" }) // another chat
  let release = null
  const gate = new Promise((r) => { release = r })
  const reached = []
  globalThis.fetch = async (url, init) => {
    const p = JSON.parse(init.body)
    reached.push(`${p.chat_id}:${p.message_thread_id}`)
    if (p.chat_id === -10042 && p.message_thread_id === 3) await gate // hold chat -10042's first send
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const say = (text) => JSON.stringify({ type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text }], usage: {} })
  onRequest(req(), c1); onResponse(say("one"), c1)
  onRequest(req(), c2); onResponse(say("two"), c2)
  onRequest(req(), c3); onResponse(say("three"), c3)
  for (let i = 0; i < 100 && !reached.includes("-10099:3"); i++) await new Promise((r) => setTimeout(r, 5))
  const otherChatRan = reached.includes("-10099:3")
  const sameChatHeld = !reached.includes("-10042:5") // topic 5 waits behind topic 3: same chat
  release()
  await settled()
  if (!otherChatRan) throw new Error(`another chat waited on the first chat's lane (reached: ${reached})`)
  if (!sameChatHeld) throw new Error(`topic 5 overtook topic 3 in the same chat (reached: ${reached})`)
})

test("the ✅ flip rides the lane too, never overtaking a held message", async () => {
  const log = []
  let n = 0
  globalThis.fetch = async (url, init) => {
    const md = JSON.parse(init.body).rich_message?.markdown ?? ""
    const method = String(url).split("/").pop()
    if (md.includes("HELD") && !log.includes("HELD-429")) {
      log.push("HELD-429")
      return new Response(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 0 } }), { status: 429, headers: { "content-type": "application/json" } })
    }
    log.push(method)
    return new Response(JSON.stringify({ ok: true, result: { message_id: ++n } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const o2 = { ...o, details: ["thinking", "text"] }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(JSON.stringify({ type: "message", role: "assistant", stop_reason: "end_turn", content: [
    { type: "thinking", thinking: "HELD" },
    { type: "text", text: "final answer" },
  ], usage: {} }), c)
  await settled()
  const seq = log.filter((x) => x !== "HELD-429")
  const flipAt = seq.indexOf("editMessageText")
  const answerAt = seq.findIndex((x) => x === "sendRichMessage")
  if (flipAt < 0) throw new Error("no flip")
  if (seq.length !== 3 || flipAt !== 2) throw new Error(`the flip came before a held send: ${seq.join(" → ")}`)
})

test("a key's own target and tokens override the defaults; the token rotates across the pool", async () => {
  const o2 = {
    ...o,
    chat: { chatId: -10042, topicId: 0 },
    tokens: ["d1", "d2"],
    keys: { "4090": { chat: { chatId: -20099, topicId: 8 }, tokens: ["own1", "own2"] } },
  }
  const c = ctx({ options: o2 })
  const tokens = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot([^/]+)\//)
    tokens.push(m[1])
    posted.push({ url: String(url), params: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  onRequest(req(), c)
  onResponse(JSON.stringify({ type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }], usage: {} }), c)
  await settled()
  if (posted.some((p) => p.params.chat_id !== -20099 || p.params.message_thread_id !== 8)) throw new Error("the key's own target was not used")
  if (!tokens.every((t) => t === "own1" || t === "own2")) throw new Error(`wrong token pool: ${tokens}`)
  if (!tokens.includes("own1") || !tokens.includes("own2")) throw new Error(`the pool did not rotate: ${tokens}`)
})

test("the pool rotates per send; the ✅ edit reuses the token that sent the ⏳ message", async () => {
  const o2 = { ...o, tokens: ["t1", "t2"] }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot([^/]+)\/(\w+)$/)
    calls.push({ token: m[1], method: m[2] })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  for (const session of ["s1", "s2"]) {
    const c = ctx({ options: o2, session })
    onRequest(req(), c)
    onResponse(reply([{ type: "text", text: "answer " + session }]), c)
    await settled()
  }
  const sends = calls.filter((x) => x.method === "sendRichMessage")
  const edits = calls.filter((x) => x.method === "editMessageText")
  if (sends.length !== 2 || edits.length !== 2) throw new Error(`expected 2 sends + 2 edits: ${JSON.stringify(calls)}`)
  if (sends[0].token !== "t1" || sends[1].token !== "t2") throw new Error(`the pool did not rotate: ${sends.map((x) => x.token)}`)
  if (edits[0].token !== sends[0].token) throw new Error(`edit 1 went out as ${edits[0].token}, but send 1 was ${sends[0].token}`)
  if (edits[1].token !== sends[1].token) throw new Error(`edit 2 went out as ${edits[1].token}, but send 2 was ${sends[1].token}`)
})

test("two tokens let one chat send every minInterval/2, each bot at minInterval", async () => {
  const o2 = { ...o, tokens: ["t1", "t2"], minInterval: 200, globalInterval: 0 }
  const at = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot([^/]+)\/(\w+)$/)
    if (m[2] === "sendRichMessage") at.push({ t: Date.now(), token: m[1] })
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([
    { type: "text", text: "one" },
    { type: "text", text: "two" },
    { type: "text", text: "three" },
    { type: "text", text: "four" },
  ]), c)
  await settled()
  if (at.length !== 4) throw new Error(`expected 4 sends, got ${at.length}`)
  const lane = at.slice(1).map((x, i) => x.t - at[i].t)
  if (Math.max(...lane) > 190) throw new Error(`the lane did not use both bots' budgets: ${lane}`)
  for (const tok of ["t1", "t2"]) {
    const ts = at.filter((x) => x.token === tok).map((x) => x.t)
    const gaps = ts.slice(1).map((x, i) => x - ts[i])
    if (gaps.some((g) => g < 170)) throw new Error(`${tok} sent faster than the per-bot gap: ${gaps}`)
  }
})

test("a finished turn edits the last ⏳ message in place — no second notification", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], params: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx()
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "here is the answer" }]), c)
  await settled()
  const methods = calls.map((x) => x.method)
  // ⏳ send, then the ✅ flip via editMessageText — no second send
  if (calls.filter((x) => x.method === "sendRichMessage").length !== 1) throw new Error(`expected 1 send, got ${calls.filter((x) => x.method === "sendRichMessage").length}`)
  if (calls.filter((x) => x.method === "editMessageText").length !== 1) throw new Error("no in-place edit")
  const edited = calls.find((x) => x.method === "editMessageText")
  if (edited.params.message_id !== 1) throw new Error(`edited the wrong message: ${edited.params.message_id}`)
  if (!edited.params.rich_message.markdown.includes("here is the answer")) throw new Error("edit lost the body")
  if (!edited.params.rich_message.markdown.includes("✅")) throw new Error("edit lost the ✅")
  if (!/📁\S* · /.test(edited.params.rich_message.markdown)) throw new Error("edit lost the duration")
})

test("a failed turn (no ⏳ streamed) sends a ❌ note; a config without text sends turn_done", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], params: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx()
  onRequest(req(), c)
  onResponse("null", { ...c, success: false })
  await settled()
  if (!calls.some((x) => x.method === "sendRichMessage")) throw new Error("no ❌ note")
  if (calls.some((x) => x.method === "editMessageText")) throw new Error("edited nothing on a failed turn")

  calls.length = 0
  const o2 = { ...o, details: ["turn_done"] }
  const c2 = ctx({ options: o2 })
  onRequest(req(), c2)
  onResponse(reply([{ type: "text", text: "quiet" }]), c2)
  await settled()
  const bodies = calls.map((x) => x.params.rich_message?.markdown ?? x.params.text)
  if (!bodies.some((b) => b.includes("✅"))) throw new Error("turn_done-only config lost its note")
  if (bodies.some((b) => b.includes("quiet"))) throw new Error("text streamed with text off")
})

test("an edit refusal falls back to a fresh ✅ message", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const m = String(url).match(/\/bot[^/]+\/(\w+)$/)
    calls.push({ method: m[1], params: JSON.parse(init.body) })
    if (m[1] === "editMessageText") return new Response(JSON.stringify({ ok: false, description: "message to edit not found" }), { status: 400, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx()
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "the reply" }]), c)
  await settled()
  const sends = calls.filter((x) => x.method === "sendRichMessage")
  if (sends.length !== 2) throw new Error(`expected send + fallback send, got ${sends.length}`)
  if (!calls.some((x) => x.method === "editMessageText")) throw new Error("no edit attempted")
})

test("a refusal ends the turn: the ⏳ flips to ✅", async () => {
  const calls = capture_calls()
  const c = ctx({ options: { ...o, details: ["text"] } })
  onRequest(req(), c)
  onResponse(JSON.stringify({
    type: "message", role: "assistant", stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" },
    content: [{ type: "text", text: "I can't help with that." }],
    usage: { input_tokens: 1, output_tokens: 2 },
  }), c)
  await settled()
  const edits = calls.filter((x) => x.method === "editMessageText")
  if (edits.length !== 1) throw new Error(`expected the ⏳ flip, got ${edits.length}`)
  if (!JSON.parse(String(edits[0].body)).rich_message.markdown.includes("✅")) throw new Error("no ✅ on the refusal")
})

test("a context-window stop is noted as truncated", async () => {
  const c = ctx({ options: { ...o, details: ["text", "truncated"] } })
  onRequest(req(), c)
  onResponse(JSON.stringify({
    type: "message", role: "assistant", stop_reason: "model_context_window_exceeded",
    content: [{ type: "text", text: "cut" }], usage: {},
  }), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? "")
  if (!bodies.some((b) => b.includes("✂️"))) throw new Error("no truncation note")
})

test("the footer's model is the reply's own, the request's only when it names none", async () => {
  const replyWith = (model) => JSON.stringify({
    ...(model ? { model } : {}),
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello" } }],
    usage: {},
  })
  const ask = (c) => onRequest(JSON.stringify({
    model: "requested",
    tools: [{ type: "function", function: { name: "Bash" } }],
    messages: [{ role: "user", content: "hi" }],
  }), c)
  const opts = { ...o, details: ["text"], footerFormat: "{status}{key_name} {model}" }
  const c = ctx({ protocol: "chat", model: "requested", options: opts })
  ask(c)
  onResponse(replyWith("served-2026"), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? "")
  if (!bodies.some((b) => b.includes("served-2026"))) throw new Error("the reply's model is missing")
  if (bodies.some((b) => b.includes("requested"))) throw new Error("the request's model was preferred")
  posted.length = 0
  const c2 = ctx({ protocol: "chat", model: "requested", options: opts })
  ask(c2)
  onResponse(replyWith(""), c2)
  await settled()
  const bodies2 = posted.map((p) => p.params.rich_message?.markdown ?? "")
  if (!bodies2.some((b) => b.includes("requested"))) throw new Error("the request's model fallback is missing")
})

test("a Chat refusal's text streams and the turn ends", async () => {
  const calls = capture_calls()
  const c = ctx({ protocol: "chat", options: { ...o, details: ["text"] } })
  onRequest(JSON.stringify({ model: "m", tools: [{ type: "function", function: { name: "Bash" } }], messages: [{ role: "user", content: "do something bad" }] }), c)
  onResponse(JSON.stringify({
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I can't help with that." } }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  }), c)
  await settled()
  const bodies = calls.filter((x) => x.method === "sendRichMessage").map((x) => JSON.parse(String(x.body)).rich_message.markdown)
  if (!bodies.some((b) => b.includes("I can't help"))) throw new Error("the refusal was not streamed")
  const edits = calls.filter((x) => x.method === "editMessageText")
  if (edits.length !== 1) throw new Error(`expected the ⏳ flip, got ${edits.length}`)
})

test("a Responses refusal part streams as the model's words", async () => {
  const c = ctx({ protocol: "responses", options: { ...o, details: ["text"] } })
  onRequest(JSON.stringify({
    model: "m",
    tools: [{ type: "function", name: "Bash" }],
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }],
  }), c)
  onResponse(JSON.stringify({
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] }],
    usage: { input_tokens: 1, output_tokens: 2 },
  }), c)
  await settled()
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? "")
  if (!bodies.some((b) => b.includes("I can't help"))) throw new Error("the refusal was not streamed")
})

test("a ToolSearch result's tool_reference names the tool it loaded", async () => {
  const c = ctx({ options: { ...o, details: ["tool_result"] } })
  onRequest(req(), c)
  onResponse(reply([{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }]), c)
  await settled()
  posted.length = 0
  onRequest(JSON.stringify({
    model: "m",
    tools: [{ name: "ToolSearch" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "find a tool" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "tool_reference", tool_name: "mcp__foo__bar" }] }] },
    ],
  }), c)
  await settled()
  const said = posted.map((p) => p.params.rich_message?.markdown ?? "").find((b) => b.startsWith("📤"))
  if (!said || !said.includes("**ToolSearch**")) throw new Error(`the call's name is missing: ${said}`)
  if (!said.includes("mcp__foo__bar")) throw new Error(`the loaded tool is missing: ${said}`)
})

test("tool sub-options default to all and keep only known kinds", () => {
  const all = ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"]
  const callAll = all.filter((k) => k !== "image")
  const got = (o) => JSON.stringify(normalize(o).toolResultDetails)
  if (got({}) !== JSON.stringify(all)) throw new Error(`missing field: ${got({})}`)
  if (got({ toolResultDetails: ["image", "nope", "image"] }) !== JSON.stringify(["image"])) throw new Error(`unknown kinds kept: ${got({ toolResultDetails: ["image", "nope", "image"] })}`)
  if (got({ toolResultDetails: [] }) !== "[]") throw new Error("an empty list must stay empty")
  // calls have every kind but "image": a result's pictures have no call
  const gotUse = (o) => JSON.stringify(normalize(o).toolUseDetails)
  if (gotUse({}) !== JSON.stringify(callAll)) throw new Error(`missing call field: ${gotUse({})}`)
  if (gotUse({ toolUseDetails: ["edit", "nope", "edit"] }) !== JSON.stringify(["edit"])) throw new Error(`unknown call kinds kept: ${gotUse({ toolUseDetails: ["edit", "nope", "edit"] })}`)
  if (gotUse({ toolUseDetails: ["image"] }) !== "[]") throw new Error("image must not be a call kind")
  if (gotUse({ toolUseDetails: [] }) !== "[]") throw new Error("an empty call list must stay empty")
  // a subagent's kinds are their own list, normalized the same way
  const gotSub = (o) => JSON.stringify(normalize(o).subagentToolResultDetails)
  if (gotSub({}) !== JSON.stringify(all)) throw new Error(`missing subagent field: ${gotSub({})}`)
  if (gotSub({ subagentToolResultDetails: ["bash", "nope", "bash"] }) !== JSON.stringify(["bash"])) throw new Error(`subagent unknown kinds kept: ${gotSub({ subagentToolResultDetails: ["bash", "nope", "bash"] })}`)
  if (gotSub({ subagentToolResultDetails: [] }) !== "[]") throw new Error("an empty subagent list must stay empty")
  const gotSubUse = (o) => JSON.stringify(normalize(o).subagentToolUseDetails)
  if (gotSubUse({}) !== JSON.stringify(callAll)) throw new Error(`missing subagent call field: ${gotSubUse({})}`)
  // the lists never fall back to each other
  if (got({ toolResultDetails: ["read"], subagentToolResultDetails: ["bash"] }) !== JSON.stringify(["read"])) throw new Error("the main list took the subagent's kinds")
  if (gotSub({ toolResultDetails: ["read"], subagentToolResultDetails: ["bash"] }) !== JSON.stringify(["bash"])) throw new Error("the subagent list took the main kinds")
  if (gotUse({ toolUseDetails: ["edit"], subagentToolUseDetails: ["web"] }) !== JSON.stringify(["edit"])) throw new Error("the main call list took the subagent's kinds")
  if (gotSubUse({ toolUseDetails: ["edit"], subagentToolUseDetails: ["web"] }) !== JSON.stringify(["web"])) throw new Error("the subagent call list took the main kinds")
  if (JSON.stringify(normalize({}).toolUseDetails) !== JSON.stringify(normalize({}).subagentToolUseDetails)) throw new Error("the two call lists differ at defaults")
})

test("tool kinds follow each agent's tool names", () => {
  const cases = [
    ["Read", "read"], ["read_file", "read"], ["read_many_files", "read"], ["view_image", "read"],
    ["Bash", "bash"], ["BashOutput", "bash"], ["run_shell_command", "bash"], ["local_shell", "bash"], ["run_terminal_cmd", "bash"],
    ["Edit", "edit"], ["MultiEdit", "edit"], ["NotebookEdit", "edit"], ["apply_patch", "edit"], ["replace", "edit"], ["str_replace_editor", "edit"],
    ["Write", "write"], ["write_file", "write"], ["create_file", "write"],
    ["Glob", "glob"], ["list_directory", "glob"],
    ["Grep", "grep"], ["grep_search", "grep"], ["search_file_content", "grep"], ["codebase_search", "grep"],
    ["WebFetch", "web"], ["WebSearch", "web"], ["google_web_search", "web"], ["fetch", "web"],
    ["Agent", "agent"], ["Task", "agent"], ["Workflow", "agent"], ["SendMessage", "agent"],
    ["Skill", "skill"], ["ToolSearch", "toolsearch"], ["search_tools", "toolsearch"],
    ["mcp__filesystem__read_file", "mcp"], ["developer__shell", "mcp"],
    ["TodoWrite", "others"],
  ]
  for (const [name, kind] of cases) {
    const got = toolKind(name)
    if (got !== kind) throw new Error(`${name} → ${got}, expected ${kind}`)
  }
})

test("tool result sub-options choose the kinds streamed", async () => {
  const img = Buffer.from("tiny-png").toString("base64")
  const body = JSON.stringify({
    model: "m",
    tools: [{ name: "x" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [
        { type: "tool_use", id: "r1", name: "Read", input: {} },
        { type: "tool_use", id: "r2", name: "Read", input: {} },
        { type: "tool_use", id: "b1", name: "Bash", input: {} },
        { type: "tool_use", id: "m1", name: "mcp__fs__read", input: {} },
        { type: "tool_use", id: "g1", name: "TodoWrite", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "r1", content: "file words" },
        { type: "tool_result", tool_use_id: "r2", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: img } }] },
        { type: "tool_result", tool_use_id: "b1", content: "ls out" },
        { type: "tool_result", tool_use_id: "m1", content: "mcp out" },
        { type: "tool_result", tool_use_id: "g1", content: "todo out" },
      ] },
    ],
  })
  const sent = async (kinds) => {
    reset()
    const calls = capture_calls() // multipart bodies are FormData: read them, don't JSON.parse them
    const c = ctx({ protocol: "anthropic", options: { ...o, details: ["tool_result"], toolResultDetails: kinds } })
    onRequest(body, c)
    await settled()
    return calls.map((x) => {
      if (x.body instanceof FormData) return JSON.parse(String(x.body.get("rich_message"))).markdown ?? ""
      const p = JSON.parse(String(x.body))
      return p.rich_message?.markdown ?? p.text ?? ""
    }).filter((x) => x.startsWith("📤")).join("\n")
  }
  const has = (s, t) => s.includes(t)
  let s = await sent(["image"])
  if (!has(s, "tg://photo") || has(s, "file words") || has(s, "ls out")) throw new Error(`image: ${s}`)
  s = await sent(["read"])
  if (!has(s, "file words") || !has(s, "tg://photo") || has(s, "ls out")) throw new Error(`read: ${s}`)
  s = await sent(["bash"])
  if (!has(s, "ls out") || has(s, "file words")) throw new Error(`bash: ${s}`)
  s = await sent(["mcp"])
  if (!has(s, "mcp out") || has(s, "ls out")) throw new Error(`mcp: ${s}`)
  s = await sent(["others"])
  if (!has(s, "todo out") || has(s, "mcp out")) throw new Error(`others: ${s}`)
  s = await sent([])
  if (s !== "") throw new Error(`empty kinds sent something: ${s}`)
})

test("a subagent's tool results use their own kinds, independent of the main list", async () => {
  const img = Buffer.from("tiny-png").toString("base64")
  const body = JSON.stringify({
    model: "m",
    tools: [{ name: "x" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [
        { type: "tool_use", id: "r1", name: "Read", input: {} },
        { type: "tool_use", id: "r2", name: "Read", input: {} },
        { type: "tool_use", id: "b1", name: "Bash", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "r1", content: "file words" },
        { type: "tool_result", tool_use_id: "r2", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: img } }] },
        { type: "tool_result", tool_use_id: "b1", content: "ls out" },
      ] },
    ],
  })
  const sent = async (over) => {
    reset()
    const calls = capture_calls()
    onRequest(body, ctx(over))
    await settled()
    return calls.map((x) => {
      if (x.body instanceof FormData) return JSON.parse(String(x.body.get("rich_message"))).markdown ?? ""
      const p = JSON.parse(String(x.body))
      return p.rich_message?.markdown ?? p.text ?? ""
    }).filter((x) => x.includes("📤")).join("\n")
  }
  const opts = { ...o, details: ["tool_result"], toolResultDetails: ["read"], subagentDetails: ["tool_result"], subagentToolResultDetails: ["bash"] }
  // the subagent keeps bash only, though the main list says read
  let s = await sent({ kind: "subagent", options: opts })
  if (!s.includes("[sub] 📤 **Bash**") || !s.includes("ls out")) throw new Error(`subagent kinds: ${s}`)
  if (s.includes("file words")) throw new Error(`the main list leaked into the subagent: ${s}`)
  // the main agent keeps read only, though the subagent list says bash
  s = await sent({ options: opts })
  if (!s.includes("file words") || !s.includes("tg://photo") || s.includes("ls out")) throw new Error(`main kinds: ${s}`)
  // the subagent's list may hold only pictures
  s = await sent({ kind: "subagent", options: { ...o, details: [], subagentDetails: ["tool_result"], subagentToolResultDetails: ["image"] } })
  if (!s.includes("tg://photo") || s.includes("file words") || s.includes("ls out")) throw new Error(`subagent image kinds: ${s}`)
})

test("tool call sub-options choose the kinds of calls streamed, a subagent's own", async () => {
  const names = ["Read", "Bash", "Edit", "MultiEdit", "Write", "Glob", "Grep", "WebFetch", "Agent", "Skill", "ToolSearch", "mcp__fs__read", "TodoWrite"]
  const content = names.map((name, i) => ({ type: "tool_use", id: `t${i}`, name, input: {} }))
  const sent = async (over) => {
    reset()
    const calls = capture_calls()
    const c = ctx(over)
    onRequest(req(), c)
    onResponse(reply(content), c)
    await settled()
    return calls.map((x) => {
      if (x.body instanceof FormData) return JSON.parse(String(x.body.get("rich_message"))).markdown ?? ""
      const p = JSON.parse(String(x.body))
      return p.rich_message?.markdown ?? p.text ?? ""
    }).filter((x) => x.includes("🔧")).join("\n")
  }
  const opts = { ...o, details: ["tool_use"], toolUseDetails: ["edit"] }
  // only the edit family goes out
  let s = await sent({ options: opts })
  if (!s.includes("**Edit**") || !s.includes("**MultiEdit**")) throw new Error(`edit calls missing: ${s}`)
  if (s.includes("**Read**") || s.includes("**Bash**") || s.includes("**mcp__fs__read**") || s.includes("**TodoWrite**")) throw new Error(`other kinds leaked: ${s}`)
  // an MCP read is an MCP tool, not a read
  s = await sent({ options: { ...o, details: ["tool_use"], toolUseDetails: ["mcp"] } })
  if (!s.includes("mcp__fs__read") || s.includes("**Read**") || s.includes("**Edit**")) throw new Error(`mcp calls: ${s}`)
  // the agent family holds Agent/Task/Workflow/SendMessage
  s = await sent({ options: { ...o, details: ["tool_use"], toolUseDetails: ["agent"] } })
  if (!s.includes("**Agent**") || s.includes("**Skill**")) throw new Error(`agent calls: ${s}`)
  // none checked = no call at all
  s = await sent({ options: { ...o, details: ["tool_use"], toolUseDetails: [] } })
  if (s !== "") throw new Error(`empty call kinds sent something: ${s}`)
  // a subagent's call kinds are its own, though the main list says edit
  s = await sent({ kind: "subagent", options: { ...o, details: ["tool_use"], toolUseDetails: ["edit"], subagentDetails: ["tool_use"], subagentToolUseDetails: ["web"] } })
  if (!s.includes("[sub] 🔧 **WebFetch**")) throw new Error(`subagent web call missing: ${s}`)
  if (s.includes("**Edit**") || s.includes("**Read**")) throw new Error(`the main call list leaked into the subagent: ${s}`)
})

test("proxy setting keeps only usable values, direct included", () => {
  const got = (x) => normalize(x).proxy
  if (got({}) !== "") throw new Error(`missing field: ${got({})}`)
  if (got({ proxy: "  socks5://user:pass@127.0.0.1:1080  " }) !== "socks5://user:pass@127.0.0.1:1080") throw new Error(`socks5 with credentials not kept: ${got({ proxy: "socks5://user:pass@127.0.0.1:1080" })}`)
  if (got({ proxy: "http://127.0.0.1:3128" }) !== "http://127.0.0.1:3128") throw new Error("http proxy not kept")
  if (got({ proxy: "socks5h://127.0.0.1:1080" }) !== "socks5h://127.0.0.1:1080") throw new Error("socks5h not kept")
  if (got({ proxy: "DIRECT" }) !== "direct") throw new Error(`direct not kept: ${got({ proxy: "DIRECT" })}`)
  if (got({ proxy: "ftp://127.0.0.1:21" }) !== "") throw new Error("an unsupported scheme was kept")
  if (got({ proxy: "not a url" }) !== "") throw new Error("garbage was kept")
  if (got({ proxy: 42 }) !== "") throw new Error("a non-string was kept")
})

// a local fake Telegram on loopback, and the paths it was called on
function fakeTelegram() {
  const seen: string[] = []
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      seen.push(new URL(req.url).pathname)
      return Response.json({ ok: true, result: { message_id: 7 } })
    },
  })
  return { srv, seen }
}

// a toy SOCKS5 server on loopback: no auth, CONNECT, pipe both ways
function toySocks5() {
  let hits = 0
  const live = new Set<net.Socket>()
  const srv = net.createServer((client) => {
    live.add(client)
    client.on("close", () => live.delete(client))
    let stage = 0
    client.on("data", (d: Buffer) => {
      if (stage === 0) {
        hits++
        client.write(Buffer.from([5, 0])); stage = 1
        const rest = d.subarray(2 + d[1]); if (rest.length) go(rest)
      } else if (stage === 1) go(d)
    })
    function go(d: Buffer) {
      const atyp = d[3]; let host = "", off = 4
      if (atyp === 1) { host = [...d.subarray(4, 8)].join("."); off = 8 }
      else if (atyp === 3) { const len = d[4]; host = d.subarray(5, 5 + len).toString(); off = 5 + len }
      else if (atyp === 4) { host = "127.0.0.1"; off = 20 }
      else return client.destroy()
      const up = net.connect(d.readUInt16BE(off), host, () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); stage = 2
        const rest = d.subarray(off + 2); if (rest.length) up.write(rest)
        client.pipe(up); up.pipe(client)
      })
      up.on("error", () => client.destroy())
    }
  })
  return {
    srv, hits: () => hits,
    close: () => { for (const s of live) s.destroy(); srv.close() },
  }
}

test("a configured socks5 proxy carries the sends, end to end", async () => {
  const tg = fakeTelegram()
  const px = toySocks5()
  await new Promise<void>((r) => px.srv.listen(0, "127.0.0.1", r))
  const port = (px.srv.address() as net.AddressInfo).port
  try {
    const c = ctx({ options: { ...o, server: `http://127.0.0.1:${tg.srv.port}`, proxy: `socks5://127.0.0.1:${port}` } })
    onRequest(req(), c)
    onResponse(reply([{ type: "text", text: "via proxy" }]), c)
    await settled()
    if (px.hits() === 0) throw new Error("the proxy was never contacted")
    if (!tg.seen.some((p) => p.endsWith("/sendRichMessage"))) throw new Error(`nothing arrived through the proxy: ${tg.seen}`)
    if (posted.length) throw new Error("the global fetch was used despite the proxy")
  } finally { tg.srv.stop(true); px.close() }
})

test("\"direct\" bypasses the global fetch and connects straight", async () => {
  const tg = fakeTelegram()
  try {
    const c = ctx({ options: { ...o, server: `http://127.0.0.1:${tg.srv.port}`, proxy: "direct" } })
    onRequest(req(), c)
    onResponse(reply([{ type: "text", text: "straight there" }]), c)
    await settled()
    if (!tg.seen.some((p) => p.endsWith("/sendRichMessage"))) throw new Error(`nothing arrived direct: ${tg.seen}`)
    if (posted.length) throw new Error("the global fetch was used despite direct")
  } finally { tg.srv.stop(true) }
})

test("an unusable proxy setting falls back to the global fetch", async () => {
  const c = ctx({ options: { ...o, proxy: "ftp://127.0.0.1:21" } })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "hi" }]), c)
  await settled()
  if (!posted.length) throw new Error("nothing was posted through the fallback")
})

test("an http proxy setting is handed to fetch as its proxy option", async () => {
  const inits: any[] = []
  globalThis.fetch = async (url, init) => {
    inits.push(init)
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: { ...o, proxy: "http://127.0.0.1:3128" } })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "hi" }]), c)
  await settled()
  if (!inits.length) throw new Error("nothing was fetched")
  if (inits.some((i) => i?.proxy !== "http://127.0.0.1:3128")) throw new Error(`the proxy option was not passed: ${JSON.stringify(inits.map((i) => i?.proxy))}`)
})

// ---- translation: English thinking and reply text go out in Chinese ----

// the fake translation of each sentence a test sends
const TRANSLATED = {
  "Let me check the parser first, because the input is empty.": "我先检查一下解析器，因为输入是空的。",
  "I fixed the parser and the tests pass now.": "我修好了解析器，测试现在通过了。",
  "The parser is fixed now.": "解析器现在修好了。",
  "The subagent finished its work.": "子代理完成了它的工作。",
}
// a gateway-aware fetch: the translation route answers streamed — the
// sentence's Chinese rendering in two chunks, then [DONE] — and every other
// URL is Telegram's
function use_gateway_fetch(translate = (text) => {
  const said = TRANSLATED[text]
  if (!said) throw new Error(`no fake translation for: ${text}`)
  return said
}) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    const body = init?.body instanceof FormData ? null : JSON.parse(String(init.body))
    if (u.endsWith("/v1/chat/completions")) {
      calls.push({ url: u, headers: init.headers, body })
      const said = translate(body.messages.at(-1).content)
      const cut = Math.floor(said.length / 2)
      const sse = [said.slice(0, cut), said.slice(cut)]
        .map((piece) => `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`)
        .join("") + "data: [DONE]\n\n"
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    posted.push({ url: u, params: body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: posted.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return calls
}

// until: a real-timer wait for something the queue reaches asynchronously
async function until(cond, what) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${what}`)
}

test("English thinking and text go out translated; Chinese text and tool calls do not", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["thinking", "text", "tool_use"] }
  const calls = use_gateway_fetch()
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([
    { type: "thinking", thinking: "Let me check the parser first, because the input is empty." },
    { type: "text", text: "这是一个中文回答，不需要翻译。" },
    { type: "tool_use", id: "t1", name: "Bash", input: { cmd: "ls -la" } },
  ]), c)
  await settled()
  const sends = posted.filter((p) => String(p.url).endsWith("/sendRichMessage")).map((p) => p.params.rich_message?.markdown ?? p.params.text)
  const edits = posted.filter((p) => String(p.url).endsWith("/editMessageText")).map((p) => p.params.rich_message?.markdown ?? p.params.text)
  // the thinking went out as it was, then was edited into the translation
  if (!sends.some((b) => b.startsWith("Let me check the parser"))) throw new Error(`the original thinking was not sent: ${sends.join(" | ")}`)
  if (!edits.some((b) => b.startsWith("我先检查一下解析器"))) throw new Error(`thinking not translated: ${edits.join(" | ")}`)
  if (!sends.some((b) => b.startsWith("这是一个中文回答"))) throw new Error("Chinese text was lost")
  if (!sends.some((b) => b.includes("ls -la"))) throw new Error("the tool call was lost")
  if (edits.some((b) => b.startsWith("这是一个中文回答") || b.includes("ls -la"))) throw new Error("a block that was not English was edited")
  // one call: the thinking. The Chinese block and the tool call asked for nothing
  if (calls.length !== 1) throw new Error(`expected one translation, got ${calls.length}`)
  const call = calls[0]
  if (call.headers.authorization !== "Bearer magpie-telegram-stream") throw new Error(`translation not marked as the plugin's: ${call.headers.authorization}`)
  if (call.headers["user-agent"] !== "magpie-telegram-stream/1.0") throw new Error("translation UA missing")
  if (call.body.model !== "openai/gpt-5.5" || call.body.stream !== true) throw new Error("translation body wrong")
  if (!String(call.body.messages[0].content).includes("Simplified Chinese")) throw new Error("translation prompt missing")
  if (call.body.messages.at(-1).content !== "Let me check the parser first, because the input is empty.") throw new Error("translation input wrong")
})

test("the ✅ flip carries the translated body", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  use_gateway_fetch()
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "I fixed the parser and the tests pass now." }]), c)
  await settled()
  const send = posted.find((p) => String(p.url).endsWith("/sendRichMessage"))
  if (!send || !send.params.rich_message.markdown.startsWith("I fixed the parser")) throw new Error("the original ⏳ did not go out")
  // whatever order the two edits ran in, the message ends translated and ✅
  const edits = posted.filter((p) => String(p.url).endsWith("/editMessageText"))
  const last = edits.at(-1)
  if (!last || !last.params.rich_message.markdown.startsWith("我修好了解析器")) throw new Error(`the message is not translated: ${last?.params.rich_message.markdown}`)
  if (!last.params.rich_message.markdown.includes("✅")) throw new Error("the translated message lost its ✅")
})

test("a translation that fails sends the original text and the turn still ends", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/v1/chat/completions")) return new Response("nope", { status: 500 })
    posted.push({ url: u, params: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: posted.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "The parser fails when the input is empty." }]), c)
  await settled()
  const send = posted.find((p) => String(p.url).endsWith("/sendRichMessage"))
  if (!send || !send.params.rich_message.markdown.startsWith("The parser fails")) throw new Error("the original text was lost")
  const edit = posted.find((p) => String(p.url).endsWith("/editMessageText"))
  if (!edit || !edit.params.rich_message.markdown.includes("✅")) throw new Error("the turn did not end")
})

test("the plugin's own translation call is never a turn", async () => {
  for (const agent of ["telegram-stream", "magpie-telegram-stream"]) {
    posted.length = 0
    const c = ctx({ agent })
    onRequest(req(), c)
    onResponse(reply([{ type: "text", text: "The message, translated." }]), c)
    await settled()
    if (posted.length !== 0) throw new Error(`the ${agent} call was streamed`)
  }
})

test("a block that is only code is not translated", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  const calls = use_gateway_fetch()
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "```bash\nnpm install express\n```" }]), c)
  await settled()
  if (calls.length !== 0) throw new Error("a code block was translated")
  const send = posted.find((p) => String(p.url).endsWith("/sendRichMessage"))
  if (!send || !send.params.rich_message.markdown.includes("npm install express")) throw new Error("the code was lost")
})

test("a subagent's translated text keeps its [sub] prefix", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", subagentDetails: ["text"] }
  use_gateway_fetch()
  const c = ctx({ options: o2, kind: "subagent" })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "The subagent finished its work." }]), c)
  await settled()
  const send = posted.find((p) => String(p.url).endsWith("/sendRichMessage"))
  if (!send || !send.params.rich_message.markdown.startsWith("[sub] The subagent finished")) throw new Error(`the original lost its prefix: ${send?.params.rich_message.markdown}`)
  const edits = posted.filter((p) => String(p.url).endsWith("/editMessageText"))
  const last = edits.at(-1)
  if (!last || !last.params.rich_message.markdown.startsWith("[sub] 子代理完成了它的工作。")) throw new Error(`prefix lost: ${last?.params.rich_message.markdown}`)
})

test("the original goes out before the translation answers", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/v1/chat/completions")) {
      // the model is slow: by the time it is even asked, the message is out
      if (!posted.some((p) => String(p.url).endsWith("/sendRichMessage"))) throw new Error("the translation was asked before the message went out")
      await new Promise((r) => setTimeout(r, 20))
      return new Response(JSON.stringify({ choices: [{ message: { content: "解析器现在修好了。" } }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    posted.push({ url: u, params: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: posted.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "The parser is fixed now." }]), c)
  await settled()
  const edits = posted.filter((p) => String(p.url).endsWith("/editMessageText"))
  if (!edits.some((p) => p.params.rich_message.markdown.startsWith("解析器现在修好了。"))) throw new Error("the translation never landed")
})

test("a translation landing after the ✅ flip keeps the ✅", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  let release = () => {}
  const gate = new Promise((r) => { release = () => r(undefined) })
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/v1/chat/completions")) {
      await gate
      return new Response(JSON.stringify({ choices: [{ message: { content: "我修好了解析器，测试现在通过了。" } }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    posted.push({ url: u, params: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: posted.length } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const c = ctx({ options: o2 })
  onRequest(req(), c)
  onResponse(reply([{ type: "text", text: "I fixed the parser and the tests pass now." }]), c)
  // the turn ends without waiting for the model
  await until(() => posted.some((p) => String(p.url).endsWith("/editMessageText") && String(p.params.rich_message.markdown).includes("✅")), "the ✅ flip")
  release()
  await settled()
  const edits = posted.filter((p) => String(p.url).endsWith("/editMessageText"))
  const last = edits.at(-1)
  if (!last || !last.params.rich_message.markdown.startsWith("我修好了解析器")) throw new Error(`the late translation never landed: ${last?.params.rich_message.markdown}`)
  if (!last.params.rich_message.markdown.includes("✅")) throw new Error("the late translation lost the ✅")
})

test("only a chat model's words are translated", async () => {
  const { textRequest } = await import("../src/stream.mts")
  if (!textRequest({ messages: [] })) throw new Error("a chat request was taken for something else")
  if (!textRequest({ contents: [] })) throw new Error("a Gemini request was taken for something else")
  if (!textRequest({ generationConfig: { responseModalities: ["TEXT"] } })) throw new Error("a text-only Gemini request was taken for something else")
  const notText = [
    [{ modalities: ["image"] }],
    [{ modalities: ["text", "image"] }],
    [{ generationConfig: { responseModalities: ["TEXT", "IMAGE"] } }],
    [{ generationConfig: { responseModalities: ["IMAGE"] } }],
  ]
  for (const [body] of notText) {
    if (textRequest(body)) throw new Error(`a non-text request was taken for a conversation: ${JSON.stringify(body)}`)
  }
})

test("a model asked for an image is not translated; its words still stream", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  const calls = use_gateway_fetch()
  const c = ctx({ options: o2 })
  onRequest(req(), c) // the turn opens on the conversation
  // the agent asks the gateway for an image in the same turn
  const img = JSON.stringify({
    model: "m",
    modalities: ["image"],
    messages: [
      { role: "user", content: [{ type: "text", text: "draw a cat" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
  })
  onRequest(img, c)
  onResponse(reply([{ type: "text", text: "Here is your picture of a cat." }]), c)
  await settled()
  if (calls.length !== 0) throw new Error(`an image request was translated (${calls.length} calls)`)
  const bodies = posted.map((p) => p.params.rich_message?.markdown ?? p.params.text)
  if (!bodies.some((b) => b.startsWith("Here is your picture of a cat."))) throw new Error("the image model's words were lost")
})

test("a Gemini image model's words are not translated; the same model asked for text is", async () => {
  const o2 = { ...o, translateModel: "openai/gpt-5.5", details: ["text"] }
  const calls = use_gateway_fetch()
  const c = ctx({ protocol: "gemini", options: o2 })
  onRequest(geminiRequest(), c)
  const asked = JSON.stringify({
    model: "gemini-3-pro-image",
    tools: [{ functionDeclarations: [{ name: "draw" }] }],
    contents: [
      { role: "user", parts: [{ text: "draw the wave logo" }] },
      { role: "model", parts: [{ functionCall: { name: "draw", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "draw", response: { output: "ok" } } }] },
    ],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
  })
  onRequest(asked, c)
  onResponse(geminiReply([{ text: "Here is the logo you asked for." }]), c)
  await settled()
  if (calls.length !== 0) throw new Error("a Gemini image model's words were translated")

  // the same model asked for text is a conversation, and is translated
  const calls2 = use_gateway_fetch()
  const c2 = ctx({ protocol: "gemini", options: o2, session: "g2" })
  onRequest(JSON.stringify({
    model: "gemini-3-pro",
    tools: [{ functionDeclarations: [{ name: "draw" }] }],
    contents: [{ role: "user", parts: [{ text: "check the parser" }] }],
    generationConfig: { responseModalities: ["TEXT"] },
  }), c2)
  onResponse(geminiReply([{ text: "I will check the parser for you." }]), c2)
  await settled()
  if (calls2.length !== 1) throw new Error(`a text Gemini reply was not translated: ${calls2.length} calls`)
})
