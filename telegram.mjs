// telegram.mjs — every Telegram call the plugin makes, straight to the Bot
// API (server option, api.telegram.org by default). The shapes here follow
// htb's sender, which a relay worker hardened in production:
//
//   - transport trouble and 5xx retry (1s + attempt backoff)
//   - 429 must be matched BEFORE the ok:false fail-fast: Telegram's 429 body
//     carries ok:false, and hitting the fail-fast first reads a rate limit as
//     a parse failure and hammers the API forever; the window comes from
//     parameters.retry_after
//   - other 4xx fail fast (an API-level rejection; retrying is futile)
//   - 200 without result means Telegram already accepted the message — a
//     retry would post it a second time, so that fails fast too
//
// A send is retried here only on classes that cannot have delivered; the
// caller's own fallback is separate. Nothing here throws: send() answers
// { ok, status?, error? }.

const RETRIES = 3
const TIMEOUT_MS = 40_000

async function post(url, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return { status: res.status, text: await res.text() }
}

// classify: the retry loop, parameterized on the transport and the pause so
// tests drive it without network or wall clock.
export async function classify(method, token, server, params, post = post_once, sleep = real_sleep) {
  const url = `${String(server).replace(/\/+$/, "")}/bot${token}/${method}`
  let err = ""
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    let status = 0, body
    try {
      ({ status, text: body } = await post(url, params))
    } catch (e) {
      err = String(e?.message ?? e).slice(0, 200)
      if (attempt + 1 < RETRIES) { sleep(1 + attempt); continue }
      break
    }
    let parsed
    try { parsed = JSON.parse(body) } catch {}
    if (status === 429) {
      // before the ok:false fail-fast — see the module comment
      err = String(parsed?.description ?? "flood control").slice(0, 200)
      if (attempt + 1 < RETRIES) {
        const p = parsed?.parameters?.retry_after
        sleep(typeof p === "number" && p >= 0 ? p + 1 : 1 + attempt)
        continue
      }
      break
    }
    if (status >= 500) {
      err = `telegram answered HTTP ${status}`
      if (attempt + 1 < RETRIES) { sleep(1 + attempt); continue }
      break
    }
    if (!parsed || typeof parsed !== "object") {
      err = `unparseable reply (HTTP ${status})`
      if (attempt + 1 < RETRIES) { sleep(1 + attempt); continue }
      break
    }
    if (parsed.ok !== true) {
      return { ok: false, error: String(parsed.description ?? body).slice(0, 200) }
    }
    if (parsed.result == null || typeof parsed.result !== "object") {
      // Telegram took the message; a retry would double-post
      return { ok: false, error: "reply without a result" }
    }
    return { ok: true, status, id: parsed.result.message_id }
  }
  return { ok: false, error: err || "send failed" }
}
const post_once = post
const real_sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))

// split_text: the longest prefix of text that fits limit chars, cut at a
// newline when one sits nearby, everything oversized delivered as pieces.
// Char counts, not bytes — CJK content. htb's shape, ported.
export function split_text(text, limit) {
  const chunks = []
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
  return chunks.filter((c) => c.trim())
}

const RICH_CHARS = 32000

// send: one message, rich first (server-rendered markdown, a footer block),
// plain on rejection — the caller's own fallback is the one retry that is
// safe against double-posting (Telegram may have taken the rich one). The
// answer carries the message's id when Telegram returned one, so a later
// turn-end can flip the emoji in place (edit).
export async function send(cfg, topicId, body, footer) {
  const foot = footer.replaceAll("\n", "<br/>")
  const rich = `${body}\n\n<footer>${foot}</footer>`
  const params = {
    chat_id: cfg.chatId,
    rich_message: { markdown: rich },
  }
  if (topicId > 0) params.message_thread_id = topicId
  const r = await classify("sendRichMessage", cfg.token, cfg.server, params)
  if (r.ok) return r
  const plain = [...[...body].slice(0, 3500)].join("") + "\n\n" + footer
  const p2 = { chat_id: cfg.chatId, text: plain, link_preview_options: { is_disabled: true } }
  if (topicId > 0) p2.message_thread_id = topicId
  return classify("sendMessage", cfg.token, cfg.server, p2)
}

// edit: rewrite one sent message's rich content in place — the turn-end
// flips its ⏳ to ✅ without a second notification. editMessageText edits
// rich messages (rich_message instead of text); 48 h is Telegram's own
// window, far beyond a turn's life. False when Telegram refused (a message
// the bot didn't send, or one already gone) — the caller then sends a
// separate note, as the old htb did.
export async function edit(cfg, topicId, messageId, body, footer) {
  const foot = footer.replaceAll("\n", "<br/>")
  const rich = `${body}\n\n<footer>${foot}</footer>`
  const params = {
    chat_id: cfg.chatId,
    message_id: messageId,
    rich_message: { markdown: rich },
  }
  if (topicId > 0) params.message_thread_id = topicId
  const r = await classify("editMessageText", cfg.token, cfg.server, params)
  return r.ok
}
