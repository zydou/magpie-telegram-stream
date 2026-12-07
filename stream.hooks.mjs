// magpie-telegram-stream — a live stream of what the agents behind the
// gateway are doing, into Telegram topics.
//
// magpie calls these as asynchronous gateway hooks (package.json
// magpie.hooks) in its Bun host: onRequest as a request comes in, onResponse
// once the reply the client got is whole. Nothing here is awaited on the
// request's path and nothing throws: a broken Telegram must never touch a
// request.
//
// The stream is one message per event, htb's shape: every thinking block
// (💭), every text block (⏳), every tool call (🔧, its arguments whole) is
// its own message, split when oversized, each carrying a footer (title,
// device, folder, this reply's token usage). A turn's end adds one small
// note (✅ done / ❌ failed) — the reply said the turn is over; subagents
// (ctx.kind) send nothing of their own, and their events are skipped.
//
// Which topic a message lands in is the gateway key's: options.topics maps a
// key's name to a forum topic id, one per client; a key with no mapping goes
// to defaultTopic, and 0 (the default) drops it.
import { hasTools, opensTurn, ending, compacting, continued, subagent, progressSummary, notificationOnly, background } from "./turn.mjs"
import { send, edit, split_text } from "./telegram.mjs"
import { render as render_footer } from "./footer.mjs"

// open conversations: base -> { start, seen, busy, waiting, failed }
//   base   the session the conversation runs in (a subagent shares it, but
//          ctx.kind says so per request, so one table suffices)
//   busy   requests whose onResponse hasn't come yet
//   waiting the last reply asked for a tool
const turns = new Map()
// the titles a session has earned: the newest typed prompt's first words
const titles = new Map()
// the last ⏳ message each session sent: { id, body, footer, usage, at } —
// the turn-end flips its emoji to ✅ in place (edit), the old htb's trick,
// so a finished turn is one notification fewer on the phone
const lastText = new Map()
const STALE = 24 * 3600 * 1000
const RICH_CHARS = 32000
const TITLE_CHARS = 30

let now = () => Date.now()
let later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t }
let cancel = (t) => clearTimeout(t)
let pending = new Set()

export const defaults = {
  enabled: true,
  debug: false,
  server: "https://api.telegram.org",
  token: "",
  chatId: 0,
  topics: {},
  defaultTopic: 0,
  details: ["thinking", "text", "tool_use", "turn_done"],
  footerFormat: "{emoji}【{title}】\n🖥{device} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}",
}

export function options(raw) {
  const o = { ...defaults, ...(raw && typeof raw === "object" ? raw : {}) }
  o.details = Array.isArray(o.details) ? o.details.map(String) : []
  o.topics = (o.topics && typeof o.topics === "object" && !Array.isArray(o.topics)) ? o.topics : {}
  o.chatId = Number(o.chatId) || 0
  o.defaultTopic = Number(o.defaultTopic) || 0
  o.enabled = o.enabled !== false
  o.debug = o.debug === true
  return o
}

const usable = (o) => o.enabled && o.token && o.chatId && o.details.length

// debug: options.debug turns on a detailed trace — the raw hook input, the
// rendered message and footer, every send/edit result and retry — written as
// `[stream] <event> <json>` lines on the host's stderr, which magpie logs as
// `plugin: …`. A raw body may be arbitrarily large; magpie's stderr reader
// stops at 4 MiB a line (drainStderr), so a lone line over 3.5 MiB is clipped
// first — beyond it, every later stderr line would be dropped too.
const LOG_MOST = 3.5 * 1024 * 1024
function clip(v) {
  let s
  if (typeof v === "string") s = v
  else { try { s = JSON.stringify(v) } catch { s = String(v) } }
  return s.length > LOG_MOST ? `${s.slice(0, LOG_MOST)}… (clipped, ${s.length} chars)` : s
}
function log(o, event, data) {
  if (!o?.debug) return
  try { console.log(`[stream] ${JSON.stringify({ event, ...data })}`) } catch {}
}
function skip(o, where, why) {
  log(o, "skip", { where, why })
  return undefined
}
function log_error(ctx, where, e) {
  if (ctx?.options?.debug !== true) return
  try { console.log(`[stream] ${JSON.stringify({ event: "error", where, error: String(e?.stack ?? e) })}`) } catch {}
}

const names = {
  claude: "Claude Code", "claude-desktop": "Claude Desktop", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode",
  qwen: "Qwen Code", crush: "Crush", goose: "Goose", cursor: "Cursor", kimi: "Kimi Code", pi: "Pi", droid: "Droid",
}

// topicOf: the forum topic this request's messages land in. The gateway key
// names the client; its mapping names the topic.
function topicOf(o, ctx) {
  const key = ctx?.key?.name ?? ctx?.key?.id ?? ""
  const t = key ? Number(o.topics[key]) : 0
  return t > 0 ? t : o.defaultTopic
}

function prune(t) {
  for (const [k, v] of turns) if (t - v.seen > STALE) turns.delete(k)
  for (const [k, v] of titles) if (t - v.seen > STALE) titles.delete(k)
}

const baseOf = (ctx) => ctx?.session || (ctx?.agent && ctx?.cwd ? `${ctx.agent}|${ctx.cwd}` : "")

const newestUserText = (body) => {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  for (const m of [...msgs].reverse()) {
    if (m?.role !== "user" || typeof m !== "object") continue
    const c = m.content
    const texts = typeof c === "string" ? [c]
      : Array.isArray(c) ? c.flatMap((p) => typeof p === "string" ? [p] : p && typeof p === "object" && p.type === "text" && typeof p.text === "string" ? [p.text] : [])
      : []
    const said = texts.find((t) => t.trim() && !t.trimStart().startsWith("<") && !t.includes("tool_result"))
    if (said) return said
  }
  return ""
}

const firstWords = (q) => {
  const flat = String(q ?? "").split(/\s+/).filter(Boolean).join(" ")
  return [...flat].slice(0, TITLE_CHARS).join("")
}

// The reply's content blocks, in the reply's own API shape (the same reply
// the client got, streamed replies assembled by magpie). Each block its own
// event; tool_use carries its arguments whole.
function blocks(reply, protocol) {
  if (!reply || typeof reply !== "object") return []
  switch (protocol) {
    case "anthropic": {
      if (reply.type === "error") return []
      const parts = Array.isArray(reply.content) ? reply.content : []
      return parts.filter((p) => p && typeof p === "object" && ["thinking", "text", "tool_use"].includes(p.type))
        .map((p) => p.type === "thinking" ? { kind: "thinking", text: String(p.thinking ?? "") }
          : p.type === "text" ? { kind: "text", text: String(p.text ?? "") }
          : { kind: "tool_use", name: String(p.name ?? ""), input: p.input })
    }
    case "gemini": {
      const c = Array.isArray(reply.candidates) ? reply.candidates[0] : undefined
      const parts = c?.content && Array.isArray(c.content.parts) ? c.content.parts : []
      return parts.map((p) => {
        if (!p || typeof p !== "object") return null
        if (p.functionCall) return { kind: "tool_use", name: String(p.functionCall.name ?? ""), input: p.functionCall.args }
        if (typeof p.text !== "string") return null
        return p.thought !== true ? { kind: "text", text: p.text } : { kind: "thinking", text: p.text }
      }).filter(Boolean)
    }
    case "responses": {
      const out = Array.isArray(reply.output) ? reply.output : []
      return out.map((i) => {
        if (!i || typeof i !== "object") return null
        if (i.type === "message" && Array.isArray(i.content))
          return { kind: "text", text: i.content.filter((c) => c && typeof c.text === "string").map((c) => c.text).join("\n") }
        if (i.type === "reasoning")
          return { kind: "thinking", text: (Array.isArray(i.summary) ? i.summary : []).map((s) => typeof s?.text === "string" ? s.text : "").join("\n") }
        if (typeof i.type === "string" && i.type.endsWith("_call") && i.name)
          return { kind: "tool_use", name: i.name, input: safeJson(i.arguments ?? i.input) }
        return null
      }).filter(Boolean)
    }
    default: { // chat
      const choice = Array.isArray(reply.choices) ? reply.choices[0] : undefined
      const m = choice?.message
      if (!m || typeof m !== "object") return []
      const out = []
      if (typeof m.content === "string" && m.content) out.push({ kind: "text", text: m.content })
      else if (Array.isArray(m.content)) for (const p of m.content) if (p && typeof p.text === "string") out.push({ kind: "text", text: p.text })
      if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) if (c && typeof c === "object" && c.function)
        out.push({ kind: "tool_use", name: String(c.function.name ?? ""), input: safeJson(c.function.arguments) })
      return out
    }
  }
}
const safeJson = (v) => {
  if (v && typeof v === "object") return v
  if (typeof v === "string") { try { return JSON.parse(v) } catch { return v } }
  return {}
}

// usageOf: the reply's token counts, in each API's shape.
function usageOf(reply, protocol) {
  const u = reply?.usage && typeof reply.usage === "object" ? reply.usage : {}
  if (protocol === "anthropic") return u
  if (protocol === "responses") return u
  if (protocol === "gemini") {
    return { input_tokens: u.promptTokenCount, output_tokens: u.candidatesTokenCount, thoughtsTokenCount: u.thoughtsTokenCount }
  }
  // chat: prompt_tokens / completion_tokens, details may hold the cache
  const d = u.prompt_tokens_details && typeof u.prompt_tokens_details === "object" ? u.prompt_tokens_details : {}
  return { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, cache_read_input_tokens: d.cached_tokens }
}

function dispatch(job) {
  job.catch(() => {}).finally(() => pending.delete(job))
  pending.add(job)
}

function deliver(o, ctx, target, emoji, body, usage) {
  const topic = topicOf(o, ctx)
  if (!(topic > 0)) return null // a key with no topic: silently nothing
  const footer = render_footer({ ...o, emoji, device: o.device ?? ctx?.key?.name ?? "" }, target, usage)
  const pieces = split_text(body, RICH_CHARS)
  log(o, "send", { topic, emoji, pieces: pieces.length, body: clip(body), footer })
  const job = (async () => {
    let id = null
    for (const piece of pieces) {
      const r = await send(o, topic, piece, footer)
      if (r.ok && r.id) id = r.id
      log(o, "sent", { topic, emoji, ok: r.ok, id: r.id ?? null, status: r.status ?? null, error: r.error ?? null })
      // a send that outlived its retries is worth one line even without
      // debug: silence was what made failures invisible in the first place
      if (!r.ok) console.warn(`[stream] send failed (topic ${topic}): ${r.error}`)
    }
    // the sent message's id: the turn-end flips the ⏳ one in place
    return emoji === "⏳" && id ? { id, body: pieces.at(-1) } : null
  })()
  dispatch(job)
  return job
}

export function onRequest(rawBody, ctx) {
  try {
    const body = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody
    const o = options(ctx?.options)
    log(o, "request", {
      session: ctx?.session ?? "", agent: ctx?.agent ?? "", protocol: ctx?.protocol ?? "",
      key: ctx?.key?.name ?? ctx?.key?.id ?? "", kind: ctx?.kind ?? "", raw: clip(rawBody),
    })
    if (!usable(o)) return skip(o, "request", !o.enabled ? "disabled" : !o.token ? "no token" : !o.chatId ? "no chat id" : "no details")
    if (!(topicOf(o, ctx) > 0)) return skip(o, "request", "no topic for this key")
    if (ctx?.kind === "subagent") return skip(o, "request", "subagent") // a subagent's events are its parent's to summarize
    if (compacting(body, ctx?.protocol)) return skip(o, "request", "compacting")
    if (progressSummary(body, ctx?.protocol)) return skip(o, "request", "progress summary")
    const base = baseOf(ctx)
    if (!base) return skip(o, "request", "no session")
    const t = now()
    let turn = turns.get(base)
    if (turn?.failed) { cancel(turn.failed.timer); turn.failed = null }
    if (hasTools(body, ctx?.protocol) && opensTurn(body, ctx?.protocol)) {
      // the user's own words: the title candidate, and a turn opens anew
      const q = ctx?.query ?? newestUserText(body)
      if (q && !continued(body, ctx?.protocol)) titles.set(base, { text: firstWords(q), seen: t })
      if (turn) turn.start = t
      else turn = { base, start: t, busy: 0, waiting: false, failed: null }
      turns.set(base, turn)
      prune(t)
    }
    if (turn) { turn.busy++; turn.seen = t; if (ctx.state) ctx.state.stream = { turn } }
    if (notificationOnly(body, ctx?.protocol)) return undefined
    const bg = background(body, ctx?.protocol)
    if (bg.stopped.length) return undefined // the notification rides in as its own turn's opener
    return undefined
  } catch (e) { log_error(ctx, "onRequest", e) }
  return undefined
}

export function onResponse(rawReply, ctx) {
  try {
    const reply = typeof rawReply === "string" && rawReply !== "null" ? JSON.parse(rawReply) : rawReply
    const o = options(ctx?.options)
    const turn = ctx?.state?.stream?.turn
    if (!turn || turns.get(turn.base) !== turn) return skip(o, "response", "no open turn")
    turn.busy = Math.max(0, turn.busy - 1)
    turn.seen = now()
    log(o, "response", { base: turn.base, failed: ctx?.success === false, raw: clip(rawReply) })
    if (!usable(o)) return skip(o, "response", "not usable")
    if (!(topicOf(o, ctx) > 0)) return skip(o, "response", "no topic for this key")
    if (ctx?.kind === "subagent") return skip(o, "response", "subagent")
    const failed = ctx.success === false
    const end = failed ? { done: true, text: "" } : ending(reply, ctx?.protocol)
    const usage = usageOf(reply, ctx?.protocol)
    const title = titles.get(turn.base)?.text ?? ""
    const target = {
      session: String(ctx?.session ?? turn.base),
      title,
      folder: shortFolder(ctx?.cwd ?? ""),
    }
    // the reply's own events, one message each; the last ⏳ send's job is
    // kept so the turn-end can wait for its message id before flipping
    let textJob = null
    if (!failed) {
      for (const b of blocks(reply, ctx?.protocol)) {
        const kind = b.kind === "thinking" ? "thinking" : b.kind === "tool_use" ? "tool_use" : "text"
        if (!o.details.includes(kind)) continue
        const text = String(b.text ?? "").trim()
        if (b.kind === "tool_use") {
          if (!b.name) continue
          const args = JSON.stringify(b.input, null, 2) || "{}"
          deliver(o, ctx, target, "🔧", `🔧 **${b.name}**\n\`\`\`json\n${args}\n\`\`\``, usage)
        } else if (text) {
          const emoji = kind === "thinking" ? "💭" : "⏳"
          const job = deliver(o, ctx, target, emoji, text, usage)
          if (emoji === "⏳") textJob = job
        }
      }
    }
    if (!end.done) { turn.waiting = true; return }
    // the turn is over. A reply that streamed a text message (⏳) gets that
    // message edited in place — its emoji flips to ✅, the footer's token
    // counts refresh to the final usage, the duration joins the footer —
    // the old htb's trick, so a finished turn is one notification fewer.
    // The flip waits on the send's own job (both run in this tick: the id
    // doesn't exist until Telegram answered). No ⏳ went out (a failed
    // turn, text off in details): a small note, ❌/✅, when turn_done is on.
    const agent = names[ctx?.agent ?? ""] ?? (ctx?.agent ? ctx.agent[0].toUpperCase() + ctx.agent.slice(1) : "Agent")
    const ms = now() - turn.start
    const w = words(ctx?.options?.lang)
    const flip = (async () => {
      const sent = textJob ? await textJob : null
      if (!failed && sent) {
        const topic = topicOf(o, ctx)
        const dur = duration(ms, w)
        const footer = render_footer(
          { ...o, emoji: "✅", device: o.device ?? ctx?.key?.name ?? "" },
          { ...target, folder: `${target.folder} · ${dur}` },
          usage,
        )
        // the duration rides the footer's own line, not a footer of its own:
        // the footer is the message's last block, and Telegram renders it so
        const ok = await edit(o, topic, sent.id, sent.body, footer)
        log(o, "edit", { topic, id: sent.id, ok })
        if (!ok) {
          // the ⏳ message is gone (deleted, or past the 48 h window): a
          // fresh ✅ message keeps the turn marked done
          const fallen = await send(o, topic, sent.body, footer)
          log(o, "sent", { topic, emoji: "✅", ok: fallen.ok, id: fallen.id ?? null, status: fallen.status ?? null, error: fallen.error ?? null })
          if (!fallen.ok) console.warn(`[stream] done message failed (topic ${topic}): ${fallen.error}`)
        }
        return
      }
      if (o.details.includes("turn_done")) {
        const note = failed ? `❌ ${agent} ${w.failed}` : `✅ ${agent} ${w.done}`
        await deliver(o, ctx, target, failed ? "❌" : "✅", `${note}\n${w.took} ${duration(ms, w)}`, usage)
      }
    })()
    dispatch(flip)
    turns.delete(turn.base)
  } catch (e) { log_error(ctx, "onResponse", e) }
  return
}

const words = (lang) => lang === "zh"
  ? { done: "完成", failed: "失败", took: "用时", h: "小时", min: "分钟", s: "秒" }
  : { done: "done", failed: "failed", took: "took", h: "h", min: "min", s: "s" }

function duration(ms, w) {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} ${w.s}`
  const min = Math.round(s / 60)
  if (min < 60) return `${min} ${w.min}`
  const h = Math.floor(min / 60), rest = min % 60
  return rest ? `${h} ${w.h} ${rest} ${w.min}` : `${h} ${w.h}`
}

function shortFolder(cwd) {
  const p = String(cwd ?? "").replace(/[\\/]+$/, "")
  return p.split(/[\\/]/).pop() ?? ""
}

// for tests: forget everything, pin the clock and the timers, wait for sends
export function reset(clock, timers) {
  turns.clear(); titles.clear(); pending = new Set()
  now = clock ?? (() => Date.now())
  later = timers?.later ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t })
  cancel = timers?.cancel ?? ((t) => clearTimeout(t))
}
export const settled = () => Promise.all([...pending])
