// telegram.mts — every Telegram call the plugin makes, straight to the Bot
// API (server option, api.telegram.org by default). The shapes here follow
// htb's sender, which a relay worker hardened in production:
//
//   - transport trouble and 5xx retry (1s + attempt backoff)
//   - 429 must be matched BEFORE the ok:false fail-fast: Telegram's 429 body
//     carries ok:false, and hitting the fail-fast first reads a rate limit as
//     a parse failure and hammers the API forever; the window comes from
//     parameters.retry_after
//   - 429 gets its own, larger budget: flood control passes with time, it is
//     not a failing send, so the wait is repeated FLOOD_RETRIES times and
//     does not eat the RETRIES attempts transport trouble is held to
//   - other 4xx fail fast (an API-level rejection; retrying is futile)
//   - 200 without result means Telegram already accepted the message — a
//     retry would post it a second time, so that fails fast too
//
// A send is retried here only on classes that cannot have delivered; the
// caller's own fallback is separate. Nothing here throws: send() answers
// { ok, status?, error? }.
import { trace } from "./debug.mts"
import type { BotConfig, MediaPart, SendResult, Target } from "./types.mts"

const RETRIES = 3 // transport trouble, 5xx, an unreadable reply
const FLOOD_RETRIES = 5 // 429: its own budget — flood control only needs time
const TIMEOUT_MS = 40_000

export type Post = (url: string, params: Record<string, unknown>) => Promise<{ status: number; text: string }>
export type Sleep = (seconds: number) => Promise<void>
export type Trace = ((type: string, data: Record<string, unknown>) => void) | null

const post: Post = async (url, params) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return { status: res.status, text: await res.text() }
}

// classify: the retry loop, parameterized on the transport and the pause so
// tests drive it without network or wall clock. `log` is the caller's debug
// trace (options.debug): each attempt is one call line and its reply line.
export async function classify(
  method: string,
  token: string,
  server: string,
  params: Record<string, unknown>,
  send: Post = post,
  sleep: Sleep = real_sleep,
  log: Trace = null,
): Promise<SendResult> {
  const url = `${String(server).replace(/\/+$/, "")}/bot${token}/${method}`
  // the host a call went to, for the trace: api.telegram.org, or the proxy
  // a deployment is configured with — the rest of the URL names the bot
  let host = ""
  try { host = new URL(url).host } catch {}
  let err = ""
  let tries = 0 // transport/5xx/unreadable attempts spent, of RETRIES
  let floods = 0 // 429 waits spent, of FLOOD_RETRIES
  for (;;) {
    log?.("call", { method, host, params })
    let status = 0
    let body = ""
    try {
      ({ status, text: body } = await send(url, params))
    } catch (e) {
      tries++
      err = String((e as Error)?.message ?? e).slice(0, 200)
      log?.("reply", { method, error: err })
      if (tries >= RETRIES) break
      await sleep(1 + tries - 1)
      continue
    }
    let parsed: any
    try { parsed = JSON.parse(body) } catch {}
    log?.("reply", { method, status, body: parsed ?? body })
    if (status === 429) {
      // before the ok:false fail-fast — see the module comment. Its own
      // budget: a rate limit is time, not a broken send.
      err = String(parsed?.description ?? "flood control").slice(0, 200)
      const p = parsed?.parameters?.retry_after
      const wait = typeof p === "number" && p >= 0 ? p + 1 : 1 + tries + floods
      if (floods >= FLOOD_RETRIES) break
      floods++
      await sleep(wait)
      continue
    }
    if (status >= 500) {
      tries++
      err = `telegram answered HTTP ${status}`
      if (tries >= RETRIES) break
      await sleep(1 + tries - 1)
      continue
    }
    if (!parsed || typeof parsed !== "object") {
      tries++
      err = `unparseable reply (HTTP ${status})`
      if (tries >= RETRIES) break
      await sleep(1 + tries - 1)
      continue
    }
    if (parsed.ok !== true) {
      // the status rides along, so a caller can tell an API refusal from
      // transport trouble without parsing the message
      return { ok: false, status, error: String(parsed.description ?? body).slice(0, 200) }
    }
    if (parsed.result == null || typeof parsed.result !== "object") {
      // Telegram took the message; a retry would double-post
      return { ok: false, error: "reply without a result" }
    }
    return { ok: true, status, id: parsed.result.message_id }
  }
  return { ok: false, error: err || "send failed" }
}

const real_sleep: Sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))

// split_text: the longest prefix of text that fits limit chars, cut at a
// newline when one sits nearby, everything oversized delivered as pieces.
// Char counts, not bytes — CJK content. htb's shape, ported.
export function split_text(text: string, limit: number): string[] {
  const chunks: string[] = []
  let rest = text
  while (rest.length) {
    let chunk = [...rest].slice(0, limit).join("")
    let tail = rest.slice(chunk.length)
    if (tail) {
      const cut = chunk.lastIndexOf("\n")
      if (cut > 0) {
        tail = rest.slice(cut)
        chunk = chunk.slice(0, cut)
      }
    }
    chunks.push(chunk)
    rest = tail.trim()
  }
  return chunks.filter((c) => c.trim() !== "")
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" }

// richBody: the markdown a message carries — the event's own text, and the
// footer block last (Telegram renders it at the bottom of the rich message)
const richBody = (body: string, footer: string): string => `${body}\n\n<footer>${footer.replaceAll("\n", "<br/>")}</footer>`

// send: one message, rich first (server-rendered markdown, a footer block),
// plain on rejection — the caller's own fallback is the one retry that is
// safe against double-posting (Telegram may have taken the rich one). With
// media, the rich message embeds the pictures itself: the body links them as
// tg://photo?id=… / tg://document?id=…, the rich_message.media array names
// each link's attach:// part, and the request goes multipart — one message,
// as many pictures as it carries. The plain fallback keeps the text (the
// embeds are dropped, the only retry safe against a double post). The answer
// carries the message's id when Telegram returned one, so a later turn-end
// can flip the emoji in place (edit).
export async function send(cfg: BotConfig, to: Target, body: string, footer: string, media: MediaPart[] = []): Promise<SendResult> {
  const log = trace(cfg)
  const rich = richBody(body, footer)
  let r: SendResult
  if (media.length) {
    const form = new FormData()
    form.set("chat_id", String(to.chatId))
    if (to.topicId > 0) form.set("message_thread_id", String(to.topicId))
    form.set("rich_message", JSON.stringify({
      markdown: rich,
      media: media.map((m) => ({ id: m.id, media: { type: m.kind, media: `attach://${m.id}` } })),
    }))
    for (const m of media)
      form.set(m.id, new Blob([Buffer.from(m.data, "base64")], { type: m.mediaType || "application/octet-stream" }), `${m.id}.${EXT[m.mediaType] ?? "bin"}`)
    // the trace carries each attachment's shape, never its bytes
    const params: Record<string, unknown> = {
      chat_id: to.chatId,
      rich_message: {
        markdown: rich,
        media: media.map((m) => ({ id: m.id, kind: m.kind, media_type: m.mediaType, bytes: Buffer.byteLength(m.data, "base64") })),
      },
    }
    if (to.topicId > 0) params.message_thread_id = to.topicId
    const postForm: Post = async (url) => {
      const res = await fetch(url, { method: "POST", body: form })
      return { status: res.status, text: await res.text() }
    }
    r = await classify("sendRichMessage", cfg.token, cfg.server, params, postForm, undefined, log)
  } else {
    const params: Record<string, unknown> = { chat_id: to.chatId, rich_message: { markdown: rich } }
    if (to.topicId > 0) params.message_thread_id = to.topicId
    r = await classify("sendRichMessage", cfg.token, cfg.server, params, undefined, undefined, log)
  }
  if (r.ok) return r
  const bare = body.replace(/!\[\]\(tg:\/\/[^)]*\)/g, "").replace(/\n{3,}/g, "\n\n").trim()
  const plain = [...[...bare].slice(0, 3500)].join("") + "\n\n" + footer
  const p2: Record<string, unknown> = { chat_id: to.chatId, text: plain, link_preview_options: { is_disabled: true } }
  if (to.topicId > 0) p2.message_thread_id = to.topicId
  return classify("sendMessage", cfg.token, cfg.server, p2, undefined, undefined, log)
}

// edit: rewrite one sent message's rich content in place — the turn-end
// flips its ⏳ to ✅ without a second notification. editMessageText edits
// rich messages (rich_message instead of text); 48 h is Telegram's own
// window, far beyond a turn's life. False when Telegram refused (a message
// the bot didn't send, or one already gone) — the caller then sends a
// separate note, as the old htb did.
export async function edit(cfg: BotConfig, to: Target, messageId: number, body: string, footer: string): Promise<boolean> {
  const foot = footer.replaceAll("\n", "<br/>")
  const rich = `${body}\n\n<footer>${foot}</footer>`
  const params: Record<string, unknown> = {
    chat_id: to.chatId,
    message_id: messageId,
    rich_message: { markdown: rich },
  }
  if (to.topicId > 0) params.message_thread_id = to.topicId
  const log = trace(cfg)
  const r = await classify("editMessageText", cfg.token, cfg.server, params, undefined, undefined, log)
  return r.ok
}