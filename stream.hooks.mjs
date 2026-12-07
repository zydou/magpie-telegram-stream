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
// Where a message goes and which bot sends it: options.chat is the default
// target (a user, a channel, or a group, optionally a forum topic) and
// options.tokens the bot tokens that send to it, rotating per chat; any
// gateway key may override either under options.keys[<key name>]. A key
// with neither override uses the defaults; no target at all drops it.
import { hasTools, opensTurn, ending, compacting, continuedText, subagent, progressSummary, notificationOnly, background, promptOf, toolResults, truncated, errorText } from "./turn.mjs"
import { send, edit, split_text } from "./telegram.mjs"
import { render as render_footer } from "./footer.mjs"
import { emit as log } from "./debug.mjs"
import { makeQueue, makeJob } from "./queue.mjs"
import { targetOf, tokensOf, pickToken } from "./targets.mjs"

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
  debugFile: "magpie-telegram-stream.jsonl",
  debugFileMax: 10,
  server: "https://api.telegram.org",
  // the default send target, and the bot tokens that send to it
  chat: { chatId: 0, topicId: 0 },   // a user, a channel, or a group (topicId = forum topic)
  tokens: [],                        // bot tokens, round-robin per chat
  // per-key overrides: { "<key name>": { chat: { chatId, topicId }, tokens: [] } }
  keys: {},
  details: ["prompt", "thinking", "text", "tool_use", "tool_result", "error", "truncated", "turn_done"],
  // a subagent's own stream: its own type filter, and off when empty
  subagentDetails: [],
  minInterval: 1000,      // ms between one chat's messages (0 = off)
  globalInterval: 33,     // ms across all chats, ~30/s (0 = off)
  footerFormat: "📝{title}\n{status}{key_name} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}",
}

export function options(raw) {
  const o = { ...defaults, ...(raw && typeof raw === "object" ? raw : {}) }
  o.details = Array.isArray(o.details) ? o.details.map(String) : []
  o.subagentDetails = Array.isArray(o.subagentDetails) ? o.subagentDetails.map(String) : []
  o.tokens = Array.isArray(o.tokens) ? o.tokens.map(String).map((t) => t.trim()).filter(Boolean) : []
  o.chat = (o.chat && typeof o.chat === "object" && !Array.isArray(o.chat)) ? o.chat : { chatId: 0, topicId: 0 }
  o.keys = (o.keys && typeof o.keys === "object" && !Array.isArray(o.keys)) ? o.keys : {}
  o.enabled = o.enabled !== false
  o.debug = o.debug === true
  o.debugFile = typeof o.debugFile === "string" ? o.debugFile.trim() : ""
  o.debugFileMax = Number(o.debugFileMax) > 0 ? Number(o.debugFileMax) : 10
  o.minInterval = Number.isFinite(Number(o.minInterval)) && Number(o.minInterval) >= 0 ? Number(o.minInterval) : 1000
  o.globalInterval = Number.isFinite(Number(o.globalInterval)) && Number(o.globalInterval) >= 0 ? Number(o.globalInterval) : 33
  return o
}

const usable = (o) => o.enabled && o.tokens.length && (o.details.length || o.subagentDetails.length)

// debug: options.debug turns on the trace in debug.mjs — what each hook was
// handed, every Bot API call and reply, and the decisions to send nothing.
// Nothing is logged anywhere with the switch off.
function skip(o, where, why) {
  log(o, "skip", { where, why })
  return undefined
}
function log_error(ctx, where, e) {
  log(ctx?.options, "error", { where, error: String(e?.stack ?? e) })
}

// hookCtx: the gateway's context as the hook got it, minus what a log has no
// use for — the abort signal (a live object, unserializable), options (the
// plugin's own settings), state (the plugin's own bookkeeping), and request
// (the request body again; onRequest's own line already carries it).
function hookCtx(ctx) {
  if (!ctx || typeof ctx !== "object") return {}
  const { signal, options, state, request, ...rest } = ctx
  return rest
}

const names = {
  claude: "Claude Code", "claude-desktop": "Claude Desktop", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode",
  qwen: "Qwen Code", crush: "Crush", goose: "Goose", cursor: "Cursor", kimi: "Kimi Code", pi: "Pi", droid: "Droid",
}

function prune(t) {
  for (const [k, v] of turns) if (t - v.seen > STALE) turns.delete(k)
  for (const [k, v] of titles) if (t - v.seen > STALE) titles.delete(k)
}

const baseOf = (ctx) => {
  const b = ctx?.session || (ctx?.agent && ctx?.cwd ? `${ctx.agent}|${ctx.cwd}` : "")
  // a subagent runs its own turn inside the conversation: a bucket of its
  // own, so its end neither flips the parent's ⏳ nor closes its turn
  return b && ctx?.kind === "subagent" ? `${b}|sub` : b
}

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

// The send queue (queue.mjs): one FIFO per chat, drained with a gap between
// messages, all chats sharing a global spacing — Telegram's flood control is
// per chat, not per topic. options.minInterval (ms, 0 = off) sets the gap;
// options.globalInterval (ms, 0 = off) the global spacing. Rebuilt when
// either changes, because a live queue keeps the old gaps.
let queue = null
let queueKey = ""
function sender(o) {
  const gap = Number(o.minInterval) >= 0 ? Number(o.minInterval) : 1000
  const global = Number(o.globalInterval) >= 0 ? Number(o.globalInterval) : 1000 / 30
  const key = `${gap}:${global}`
  if (key !== queueKey) {
    // a chat's lane gap is per bot token: each bot has its own per-chat
    // flood budget, so a job carrying N tokens may start every gap/N
    queue = makeQueue({ gap: (job) => gap / Math.max(1, job?.pool ?? 1), globalGap: () => global })
    queueKey = key
  }
  return queue
}

// pickFor: the token one send goes out with, rotating through the key's
// pool so no single bot's per-chat budget is the only ceiling. The rotation
// is per key per chat, so two keys feeding one chat each spread their own
// sends. Which bot sent a message is remembered on the message's own result
// (post answers it), and an edit reuses that token — editMessageText only
// edits a bot's own messages, so the rotation must never decide an edit.
const tokenTurn = new Map()
function pickFor(o, ctx, chat) {
  const pool = tokensOf(o, ctx)
  if (!pool.length) return ""
  const k = `${chat}\u0000${ctx?.key?.name ?? ctx?.key?.id ?? ""}`
  const n = tokenTurn.get(k) ?? 0
  tokenTurn.set(k, n + 1)
  return pickToken(pool, n)
}

function dispatch(job) {
  job.catch(() => {}).finally(() => pending.delete(job))
  pending.add(job)
}

// post: the pieces of one message, sent in order, answering the last id.
// Callers inside a queue job use it directly; enqueuing from inside a job
// would wait on itself.
async function post(cfg, to, pieces, footer, emoji) {
  let id = null
  for (const piece of pieces) {
    const r = await send(cfg, to, piece, footer)
    if (r.ok && r.id) id = r.id
  }
  // the sent message's id and the bot that sent it: the turn-end flips the
  // ⏳ one in place, and only the same bot may edit it
  return emoji === "⏳" && id ? { id, body: pieces.at(-1), token: cfg.token } : null
}

// send_message: queue one message for its chat, in order. mergeKey lets a
// backed-up queue fold consecutive same-topic tool events into one message.
function send_message(o, ctx, to, emoji, body, mergeKey) {
  const footer = render_footer({ ...o, status: emoji, key_name: o.key_name ?? ctx?.key?.name ?? "" }, ctx.target, ctx.usage)
  // the token is chosen when the job runs, not when it is queued: a long
  // backlog should still spread across the pool
  const job = makeJob({
    topic: to.topicId, mergeKey, body, footer, emoji,
    pool: tokensOf(o, ctx).length, // the lane paces per bot: gap / pool
    run: (j) => {
      const cfg = { ...o, token: pickFor(o, ctx, to.chatId) }
      return post(cfg, to, split_text(j.body, RICH_CHARS), j.footer, emoji)
    },
  })
  dispatch(sender(o).enqueue(String(to.chatId), job))
  return job.promise
}

function deliver(o, ctx, to, target, emoji, body, usage, mergeKey = null) {
  if (!to) return null // a key with no target: silently nothing
  // a subagent's events say so at the head of the body: they share the
  // conversation's topic, and a reader must be able to tell them apart
  const said = target.sub ? `[sub] ${body}` : body
  return send_message(o, { ...ctx, target, usage }, to, emoji, said, mergeKey)
}

export function onRequest(rawBody, ctx) {
  try {
    const body = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody
    const o = options(ctx?.options)
    log(o, "hook", { hook: "onRequest", ctx: hookCtx(ctx), body })
    if (!usable(o)) return skip(o, "request", !o.enabled ? "disabled" : !o.tokens.length ? "no token" : "no details")
    const to = targetOf(o, ctx)
    if (!to) return skip(o, "request", "no target for this key")
    // a subagent has a type filter of its own (options.subagentDetails),
    // empty by default: its events are its parent's to summarize
    const isSub = ctx?.kind === "subagent"
    const want = isSub ? o.subagentDetails : o.details
    if (isSub && !want.length) return skip(o, "request", "subagent off")
    if (compacting(body, ctx?.protocol)) return skip(o, "request", "compacting")
    if (progressSummary(body, ctx?.protocol)) return skip(o, "request", "progress summary")
    const base = baseOf(ctx)
    if (!base) return skip(o, "request", "no session")
    const t = now()
    let turn = turns.get(base)
    if (turn?.failed) { cancel(turn.failed.timer); turn.failed = null }
    const hasT = hasTools(body, ctx?.protocol)
    const notif = notificationOnly(body, ctx?.protocol)
    const opens = hasT && opensTurn(body, ctx?.protocol)
    // lazy open: the plugin met this conversation mid-turn — a gateway
    // restart forgot the open turns, or it was installed while a tool loop
    // ran. The newest user-authored words magpie found (ctx.query) are the
    // turn's title, and they stream once so the topic isn't missing the
    // question the answer replies to. A notification is not those words.
    const lazy = !opens && !turn && hasT && !notif && want.length > 0
    if (opens || lazy) {
      // the user's own words: the title candidate, and a turn opens anew.
      // A compaction summary is not those words — but it stays in the
      // history of every later request, so only the candidate itself is
      // judged, never the whole session (a continued session used to get
      // no title at all). A subagent's prompt titles its own bucket.
      const q = ctx?.query || newestUserText(body)
      if (q && !continuedText(q)) titles.set(base, { text: firstWords(q), seen: t })
      if (turn) turn.start = t
      else turn = { base, start: t, busy: 0, waiting: false, failed: null }
      turn.sent = new Set() // tool results already streamed in this turn
      turns.set(base, turn)
      prune(t)
    }
    if (turn) { turn.busy++; turn.seen = t; if (ctx.state) ctx.state.stream = { turn } }
    if (notif) return undefined
    const bg = background(body, ctx?.protocol)
    if (bg.stopped.length) return undefined // the notification rides in as its own turn's opener
    // The user's question and the tool results ride in with the request, so
    // they stream from here — deduped by content id, because a retried
    // request carries the same prompt and the same results again.
    if (turn && want.length) {
      const target = {
        session: String(ctx?.session ?? base),
        // a subagent keeps its own bucket, and its own title with it
        title: titles.get(base)?.text ?? "",
        model: String(ctx?.model ?? ""),
        folder: shortFolder(ctx?.cwd ?? ""),
        sub: isSub,
      }
      if ((opens || lazy) && want.includes("prompt")) {
        const q = String(ctx?.query || newestUserText(body)).trim()
        if (q && !continuedText(q) && turn.prompt !== q) {
          turn.prompt = q
          deliver(o, ctx, to, target, "💬", q, {})
        }
      }
      if (want.includes("tool_result")) {
        for (const r of toolResults(body, ctx?.protocol)) {
          // the call's id names one run; the same call repeated in a retried
          // request is the same result, while two calls with equal output
          // (two `ls`) are two results
          const key = r.id || `${r.name}\u0000${r.text}`
          if (turn.sent.has(key)) continue
          turn.sent.add(key)
          deliver(o, ctx, to, target, "📤", `📤 **${r.name || "result"}**\n\`\`\`\n${r.text}\n\`\`\``, {}, "tool_result")
        }
      }
    }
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
    log(o, "hook", { hook: "onResponse", ctx: hookCtx(ctx), body: reply ?? rawReply })
    if (!usable(o)) return skip(o, "response", "not usable")
    const to = targetOf(o, ctx)
    if (!to) return skip(o, "response", "no target for this key")
    const isSub = ctx?.kind === "subagent"
    const want = isSub ? o.subagentDetails : o.details
    if (isSub && !want.length) return skip(o, "response", "subagent off")
    const failed = ctx.success === false
    const end = failed ? { done: true, text: "" } : ending(reply, ctx?.protocol)
    const usage = usageOf(reply, ctx?.protocol)
    const title = titles.get(turn.base)?.text ?? ""
    const target = {
      session: String(ctx?.session ?? turn.base),
      title,
      // the model the client asked for; gemini names it in the URL, not the
      // body, so the reply's modelVersion is the only source there
      model: String(ctx?.model || reply?.model || reply?.modelVersion || ""),
      folder: shortFolder(ctx?.cwd ?? ""),
      sub: isSub,
    }
    // the reply's own events, one message each; the last ⏳ send's job is
    // kept so the turn-end can wait for its message id before flipping
    let textJob = null
    if (!failed) {
      for (const b of blocks(reply, ctx?.protocol)) {
        const kind = b.kind === "thinking" ? "thinking" : b.kind === "tool_use" ? "tool_use" : "text"
        if (!want.includes(kind)) continue
        const text = String(b.text ?? "").trim()
        if (b.kind === "tool_use") {
          if (!b.name) continue
          const args = JSON.stringify(b.input, null, 2) || "{}"
          deliver(o, ctx, to, target, "🔧", `🔧 **${b.name}**\n\`\`\`json\n${args}\n\`\`\``, usage, "tool_use")
        } else if (text) {
          const emoji = kind === "thinking" ? "💭" : "⏳"
          const job = deliver(o, ctx, to, target, emoji, text, usage)
          if (emoji === "⏳") textJob = job
        }
      }
    }
    // a cut-off or failed reply says why, its own small message — before the
    // turn-end logic, because a reply cut at max_tokens doesn't count as a
    // finished turn at all and would otherwise never be noted
    const agent = names[ctx?.agent ?? ""] ?? (ctx?.agent ? ctx.agent[0].toUpperCase() + ctx.agent.slice(1) : "Agent")
    const w = words(ctx?.options?.lang)
    const why = failed ? (errorText(reply, ctx?.protocol) || w.failed) : ""
    let errored = false
    if (want.includes("error") && (failed || why)) {
      deliver(o, ctx, to, target, "❌", `❌ ${agent} ${w.failed}\n\`\`\`\n${why}\n\`\`\``, usage)
      errored = true
    }
    if (want.includes("truncated") && !failed && truncated(reply, ctx?.protocol))
      deliver(o, ctx, to, target, "✂️", `✂️ ${agent} ${w.truncated}`, usage)
    if (!end.done) { turn.waiting = true; return }
    // the turn is over. A reply that streamed a text message (⏳) gets that
    // message edited in place — its emoji flips to ✅, the footer's token
    // counts refresh to the final usage, the duration joins the footer —
    // the old htb's trick, so a finished turn is one notification fewer.
    // The flip waits on the send's own job (both run in this tick: the id
    // doesn't exist until Telegram answered). No ⏳ went out (a failed
    // turn, text off in details): a small note, ❌/✅, when turn_done is on.
    // The edit rides the topic's lane too, after every send queued before
    // it, so it can never overtake a message still waiting out a 429.
    const ms = now() - turn.start
    const job = makeJob({
      topic: to.topicId, mergeKey: null, body: "", footer: "",
      emoji: failed ? "❌" : "✅",
      run: async (j) => {
        const sent = textJob ? await textJob : null
        if (!failed && sent) {
          const dur = duration(ms, w)
          const footer = render_footer(
            { ...o, status: "✅", key_name: o.key_name ?? ctx?.key?.name ?? "" },
            { ...target, folder: `${target.folder} · ${dur}` },
            usage,
          )
          // the duration rides the footer's own line, not a footer of its own:
          // the footer is the message's last block, so no extra block. The
          // bot that sent the ⏳ message edits it — the pool's rotation is
          // for sends, not edits.
          const cfg = { ...o, token: sent.token }
          const ok = await edit(cfg, to, sent.id, sent.body, footer)
          if (!ok) {
            // the ⏳ message is gone (deleted, or past the 48 h window): a
            // fresh ✅ message keeps the turn marked done
            await send(cfg, to, sent.body, footer)
          }
          return
        }
        if (want.includes("turn_done") && !errored) {
          // a failed turn already said ❌ with its reason; the note would repeat it
          const note = failed ? `❌ ${agent} ${w.failed}` : `✅ ${agent} ${w.done}`
          const footer = render_footer({ ...o, status: failed ? "❌" : "✅", key_name: o.key_name ?? ctx?.key?.name ?? "" }, target, usage)
          await post({ ...o, token: pickFor(o, ctx, to.chatId) }, to, split_text(`${note}\n${w.took} ${duration(ms, w)}`, RICH_CHARS), footer, failed ? "❌" : "✅")
        }
      },
    })
    dispatch(sender(o).enqueue(String(to.chatId), job))
    turns.delete(turn.base)
  } catch (e) { log_error(ctx, "onResponse", e) }
  return
}

const words = (lang) => lang === "zh"
  ? { done: "完成", failed: "失败", truncated: "回答被截断", took: "用时", h: "小时", min: "分钟", s: "秒" }
  : { done: "done", failed: "failed", truncated: "reply truncated", took: "took", h: "h", min: "min", s: "s" }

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
  turns.clear(); titles.clear(); pending = new Set(); queue = null; queueKey = ""; tokenTurn.clear()
  now = clock ?? (() => Date.now())
  later = timers?.later ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t })
  cancel = timers?.cancel ?? ((t) => clearTimeout(t))
}
// settled waits for every queued send and flip. A flip is queued behind its
// topic's lane, so the loop re-checks after each batch until nothing is
// pending: a flip enqueued while a send was still running is not in the
// first snapshot.
export async function settled() {
  for (;;) {
    while (pending.size) await Promise.all([...pending].map((j) => j.catch(() => {})))
    if (!queue) return
    await queue.settled()
    if (!pending.size) return
  }
}
