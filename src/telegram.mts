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
import type { BotConfig, ImagePart, SendResult, Target } from "./types.mts"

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
  let err = ""
  let tries = 0 // transport/5xx/unreadable attempts spent, of RETRIES
  let floods = 0 // 429 waits spent, of FLOOD_RETRIES
  for (;;) {
    log?.("call", { method, params })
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
      // the status rides along: a photo refused (dimensions, aspect ratio)
      // is answered with a document copy, a transport failure is not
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

const RICH_CHARS = 32000
const PHOTO_MAX = 10 * 1024 * 1024 // Telegram's photo ceiling; documents take 50 MB
const PHOTOABLE = ["image/jpeg", "image/png"]

// photo: an image a tool returned (a Read of a screenshot, an MCP tool's
// picture). JPEG/PNG up to 10 MB go as a photo — a visible bubble; anything
// else (a GIF, a WebP, an oversized or odd-dimensioned picture Telegram
// refuses) goes as a document, which keeps the file as it is. The caption is
// plain text, no parse mode.
export async function photo(cfg: BotConfig, to: Target, image: ImagePart, caption: string): Promise<SendResult> {
  const log = trace(cfg)
  const bytes = Buffer.from(image.data, "base64")
  const media = image.mediaType || "image/png"
  const cap = [...caption].slice(0, 1024).join("")
  if (PHOTOABLE.includes(media) && bytes.byteLength <= PHOTO_MAX) {
    const r = await sendFile(cfg, to, "sendPhoto", "photo", bytes, media, cap, log)
    // only a refusal about the picture itself falls through to the document
    // copy; a chat-level 4xx (TOPIC_CLOSED, chat not found, blocked) would
    // fail the same way, and transport trouble is classify's own business
    const pictureRefused = r.status !== undefined && r.status >= 400 && r.status < 500 &&
      (r.status === 413 || /photo|dimension|aspect|media|image|file/i.test(r.error ?? ""))
    if (r.ok || !pictureRefused) return r
  }
  return sendFile(cfg, to, "sendDocument", "document", bytes, media, cap, log)
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" }

async function sendFile(cfg: BotConfig, to: Target, method: string, field: "photo" | "document", bytes: Uint8Array, mediaType: string, caption: string, log: Trace): Promise<SendResult> {
  const form = new FormData()
  form.set("chat_id", String(to.chatId))
  if (to.topicId > 0) form.set("message_thread_id", String(to.topicId))
  if (caption) form.set("caption", caption)
  form.set(field, new Blob([bytes], { type: mediaType }), `image.${EXT[mediaType] ?? "img"}`)
  // the trace carries the image's shape, never its bytes
  const params: Record<string, unknown> = { chat_id: to.chatId, [field]: { media_type: mediaType, bytes: bytes.byteLength } }
  if (to.topicId > 0) params.message_thread_id = to.topicId
  if (caption) params.caption = caption
  const postForm: Post = async (url) => {
    const res = await fetch(url, { method: "POST", body: form })
    return { status: res.status, text: await res.text() }
  }
  return classify(method, cfg.token, cfg.server, params, postForm, undefined, log)
}

// send: one message, rich first (server-rendered markdown, a footer block),
// plain on rejection — the caller's own fallback is the one retry that is
// safe against double-posting (Telegram may have taken the rich one). The
// answer carries the message's id when Telegram returned one, so a later
// turn-end can flip the emoji in place (edit).
export async function send(cfg: BotConfig, to: Target, body: string, footer: string): Promise<SendResult> {
  const log = trace(cfg)
  const foot = footer.replaceAll("\n", "<br/>")
  const rich = `${body}\n\n<footer>${foot}</footer>`
  const params: Record<string, unknown> = {
    chat_id: to.chatId,
    rich_message: { markdown: rich },
  }
  if (to.topicId > 0) params.message_thread_id = to.topicId
  const r = await classify("sendRichMessage", cfg.token, cfg.server, params, undefined, undefined, log)
  if (r.ok) return r
  const plain = [...[...body].slice(0, 3500)].join("") + "\n\n" + footer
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