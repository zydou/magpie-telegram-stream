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
import dns from "node:dns"
import net from "node:net"
import tls from "node:tls"
import { trace } from "./debug.mts"
import type { BotConfig, MediaPart, SendResult, Target } from "./types.mts"

const RETRIES = 3 // transport trouble, 5xx, an unreadable reply
const FLOOD_RETRIES = 5 // 429: its own budget — flood control only needs time
const TIMEOUT_MS = 40_000

export type Post = (url: string, params: Record<string, unknown>, proxy?: string) => Promise<{ status: number; text: string }>
export type Sleep = (seconds: number) => Promise<void>
export type Trace = ((type: string, data: Record<string, unknown>) => void) | null

// outbound: with no proxy configured this is the global fetch — the
// gateway's own proxy (its global dispatcher) applies there. An http(s)
// proxy rides fetch's own `proxy` option. SOCKS proxies and "direct"
// (which must ignore the gateway's global dispatcher however it is set) go
// over a socket this module dials itself, because Bun's fetch rejects
// SOCKS proxies and ignores undici dispatchers: rawFetch is a minimal
// HTTP/1.1 POST over that socket (direct, or through a SOCKS4/5 tunnel),
// reading the whole small reply. timeoutMs bounds idle time on the raw
// path only; the global-fetch paths keep their own signal (or none).
async function doFetch(url: string, init: Record<string, unknown>, proxy?: string, timeoutMs = 0): Promise<any> {
  if (!proxy) return fetch(url, init as any)
  if (proxy === "direct") return rawFetch(url, init, undefined, timeoutMs)
  let u: URL
  try { u = new URL(proxy) } catch { return fetch(url, init as any) }
  if (u.protocol === "http:" || u.protocol === "https:") return fetch(url, { ...init, proxy } as any)
  return rawFetch(url, init, u, timeoutMs)
}

// rawFetch: one POST over a socket dialed here — straight to the target, or
// through a SOCKS tunnel to it. The reply is read whole (Connection: close,
// so an unreadable or endless stream ends at its idle timeout and counts as
// transport trouble, exactly as a fetch failure does).
async function rawFetch(urlStr: string, init: Record<string, unknown>, proxy: URL | undefined, timeoutMs: number): Promise<{ status: number; text: () => Promise<string> }> {
  const url = new URL(urlStr)
  const secure = url.protocol === "https:"
  const port = Number(url.port || (secure ? 443 : 80))
  const host = url.hostname
  const { buf, type } = await bodyBytes(init.body)
  let socket: net.Socket = proxy ? await socksDial(proxy, host, port, timeoutMs) : await connectTcp(host, port)
  const idle = (s: net.Socket) => { if (timeoutMs > 0) s.setTimeout(timeoutMs, () => s.destroy(new Error("request timed out"))) }
  idle(socket)
  if (secure) { socket = await tlsUpgrade(socket, host); idle(socket) }
  const ctype = type || (init.headers as Record<string, string> | undefined)?.["content-type"] || ""
  const head = [
    `${String(init.method || "POST")} ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    ...(ctype ? [`Content-Type: ${ctype}`] : []),
    `Content-Length: ${buf.length}`,
    "Connection: close",
    "Accept-Encoding: identity",
    "",
    "",
  ].join("\r\n")
  socket.write(head)
  if (buf.length) socket.write(buf)
  return parseReply(await readAll(socket))
}

async function bodyBytes(body: unknown): Promise<{ buf: Buffer; type: string }> {
  if (body == null) return { buf: Buffer.alloc(0), type: "" }
  if (typeof body === "string") return { buf: Buffer.from(body), type: "" }
  const res = new Response(body as any)
  return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") || "" }
}

function connectTcp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port })
    const onOk = () => { s.off("error", onErr); resolve(s) }
    const onErr = (e: Error) => { s.off("connect", onOk); reject(e) }
    s.once("connect", onOk)
    s.once("error", onErr)
  })
}

function tlsUpgrade(s: net.Socket, host: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ socket: s, servername: host })
    t.once("secureConnect", () => resolve(t))
    t.once("error", reject)
  })
}

function readAll(s: net.Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let done = false
    const finish = (e?: Error) => { if (done) return; done = true; e ? reject(e) : resolve(Buffer.concat(chunks)) }
    s.on("data", (d: Buffer) => chunks.push(d))
    s.on("end", () => finish())
    s.on("close", () => finish())
    s.on("error", (e) => finish(e))
  })
}

function parseReply(raw: Buffer): { status: number; text: () => Promise<string> } {
  const sep = raw.indexOf("\r\n\r\n")
  const head = (sep >= 0 ? raw.subarray(0, sep) : raw).toString("latin1")
  const lines = head.split("\r\n")
  const status = Number(lines[0].split(" ")[1] || 0) || 0
  let body = sep >= 0 ? raw.subarray(sep + 4) : Buffer.alloc(0)
  const headers = new Map<string, string>()
  for (const l of lines.slice(1)) {
    const i = l.indexOf(":")
    if (i > 0) headers.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim())
  }
  if ((headers.get("transfer-encoding") || "").includes("chunked")) body = dechunk(body)
  const text = body.toString("utf8")
  return { status, text: async () => text }
}

function dechunk(buf: Buffer): Buffer {
  const out: Buffer[] = []
  let off = 0
  for (;;) {
    const eol = buf.indexOf("\r\n", off)
    if (eol < 0) break
    const size = parseInt(buf.subarray(off, eol).toString("latin1").split(";")[0], 16)
    if (!size) break
    const start = eol + 2
    out.push(buf.subarray(start, start + size))
    off = start + size + 2
  }
  return Buffer.concat(out)
}

// Reader: counted reads over a socket during a SOCKS handshake; whatever
// arrives past the handshake belongs to the tunnel's application data and
// is handed back with unshift on detach.
class Reader {
  private buf = Buffer.alloc(0)
  private err: Error | null = null
  private waiters = new Set<() => void>()
  private onData = (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.pump() }
  private onErr = (e: Error) => { this.err = e; this.pump() }
  private onClose = () => { this.err ??= new Error("socket closed during the proxy handshake"); this.pump() }
  constructor(private s: net.Socket) {
    s.on("data", this.onData)
    s.once("error", this.onErr)
    s.once("close", this.onClose)
  }
  private pump(): void { for (const w of this.waiters) w(); this.waiters.clear() }
  async take(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.err) throw this.err
      await new Promise<void>((res) => this.waiters.add(res))
    }
    const out = this.buf.subarray(0, n)
    this.buf = this.buf.subarray(n)
    return Buffer.from(out)
  }
  detach(): void {
    this.s.off("data", this.onData)
    this.s.off("error", this.onErr)
    this.s.off("close", this.onClose)
    if (this.buf.length) this.s.unshift(this.buf)
    this.buf = Buffer.alloc(0)
  }
}

async function socksDial(p: URL, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  const s = await connectTcp(p.hostname, Number(p.port || 1080))
  if (timeoutMs > 0) s.setTimeout(timeoutMs, () => s.destroy(new Error("request timed out")))
  try {
    if (p.protocol.startsWith("socks4")) await socks4Handshake(s, p, host, port)
    else await socks5Handshake(s, p, host, port)
    return s
  } catch (e) { s.destroy(); throw e }
}

// the address in a SOCKS5 request: an IPv4 literal as bytes, anything else
// (a name, an IPv6 literal) in domain form — the name goes to the proxy
// for both socks5 and socks5h, since some proxies and edges reset
// IP-literal tunnels that a named one passes
function socksAddr(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.concat([Buffer.from([1]), Buffer.from(host.split(".").map(Number))])
  if (net.isIPv6(host)) return Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
  const hb = Buffer.from(host)
  return Buffer.concat([Buffer.from([3, hb.length]), hb])
}

// ipv6Bytes: an IPv6 literal as its 16 bytes ("::" compression and an
// embedded IPv4 tail included)
function ipv6Bytes(ip: string): Buffer {
  let s = ip.toLowerCase()
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (v4) {
    const n = v4[1].split(".").map(Number)
    const hi = ((n[0] << 8) | n[1]).toString(16), lo = ((n[2] << 8) | n[3]).toString(16)
    s = `${s.slice(0, v4.index)}${hi}:${lo}`
  }
  let groups: string[]
  if (s.includes("::")) {
    const [l, r] = s.split("::")
    const lg = l ? l.split(":") : [], rg = r ? r.split(":") : []
    groups = [...lg, ...Array(8 - lg.length - rg.length).fill("0"), ...rg]
  } else groups = s.split(":")
  const buf = Buffer.alloc(16)
  groups.slice(0, 8).forEach((g, i) => buf.writeUInt16BE(parseInt(g || "0", 16), i * 2))
  return buf
}

async function socks5Handshake(s: net.Socket, p: URL, host: string, port: number): Promise<void> {
  const r = new Reader(s)
  const user = decodeURIComponent(p.username || "")
  const pass = decodeURIComponent(p.password || "")
  const methods = user || pass ? [0, 2] : [0]
  s.write(Buffer.from([5, methods.length, ...methods]))
  const g = await r.take(2)
  if (g[0] !== 5) throw new Error("bad SOCKS5 greeting reply")
  if (g[1] === 2) {
    const ub = Buffer.from(user.slice(0, 255)), pb = Buffer.from(pass.slice(0, 255))
    s.write(Buffer.concat([Buffer.from([1, ub.length]), ub, Buffer.from([pb.length]), pb]))
    const a = await r.take(2)
    if (a[1] !== 0) throw new Error("SOCKS5 authentication failed")
  } else if (g[1] !== 0) throw new Error("SOCKS5: no acceptable authentication method")
  s.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddr(host), Buffer.from([(port >> 8) & 255, port & 255])]))
  const h = await r.take(4)
  if (h[1] !== 0) throw new Error(`SOCKS5 connect rejected (${h[1]})`)
  const rest = h[3] === 3 ? (await r.take(1))[0] + 2 : h[3] === 1 ? 6 : h[3] === 4 ? 18 : -1
  if (rest < 0) throw new Error("SOCKS5: unknown reply address type")
  await r.take(rest)
  r.detach()
}

async function socks4Handshake(s: net.Socket, p: URL, host: string, port: number): Promise<void> {
  const r = new Reader(s)
  const user = Buffer.from(decodeURIComponent(p.username || ""))
  let ip4: number[], suffix = Buffer.alloc(0)
  if (p.protocol === "socks4a:" && !net.isIP(host)) {
    ip4 = [0, 0, 0, 1]
    suffix = Buffer.concat([Buffer.from(host), Buffer.from([0])])
  } else {
    const ip = net.isIPv4(host) ? host : (await dns.promises.lookup(host, { family: 4 })).address
    ip4 = ip.split(".").map(Number)
  }
  s.write(Buffer.concat([Buffer.from([4, 1, (port >> 8) & 255, port & 255, ...ip4]), user, Buffer.from([0]), suffix]))
  const rep = await r.take(8)
  if (rep[1] !== 90) throw new Error(`SOCKS4 connect rejected (${rep[1]})`)
  r.detach()
}

const post: Post = async (url, params, proxy) => {
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }, proxy, TIMEOUT_MS)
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
  proxy = "",
): Promise<SendResult> {
  const url = `${String(server).replace(/\/+$/, "")}/bot${token}/${method}`
  // the hosts a call went to, for the trace: the API server's, and the
  // configured proxy's (host only — its credentials stay out) when one is in
  // play; the rest of the URL names the bot
  let host = "", proxyHost = ""
  try { host = new URL(url).host } catch {}
  try { proxyHost = proxy === "direct" ? "direct" : proxy ? new URL(proxy).host : "" } catch {}
  let err = ""
  let tries = 0 // transport/5xx/unreadable attempts spent, of RETRIES
  let floods = 0 // 429 waits spent, of FLOOD_RETRIES
  for (;;) {
    log?.("call", { method, host, ...(proxyHost ? { proxy: proxyHost } : {}), params })
    let status = 0
    let body = ""
    try {
      ({ status, text: body } = await send(url, params, proxy || undefined))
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
    const postForm: Post = async (url, _params, proxy) => {
      const res = await doFetch(url, { method: "POST", body: form }, proxy, TIMEOUT_MS * 4)
      return { status: res.status, text: await res.text() }
    }
    r = await classify("sendRichMessage", cfg.token, cfg.server, params, postForm, undefined, log, cfg.proxy)
  } else {
    const params: Record<string, unknown> = { chat_id: to.chatId, rich_message: { markdown: rich } }
    if (to.topicId > 0) params.message_thread_id = to.topicId
    r = await classify("sendRichMessage", cfg.token, cfg.server, params, undefined, undefined, log, cfg.proxy)
  }
  if (r.ok) return r
  const bare = body.replace(/!\[\]\(tg:\/\/[^)]*\)/g, "").replace(/\n{3,}/g, "\n\n").trim()
  const plain = [...[...bare].slice(0, 3500)].join("") + "\n\n" + footer
  const p2: Record<string, unknown> = { chat_id: to.chatId, text: plain, link_preview_options: { is_disabled: true } }
  if (to.topicId > 0) p2.message_thread_id = to.topicId
  return classify("sendMessage", cfg.token, cfg.server, p2, undefined, undefined, log, cfg.proxy)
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
  const r = await classify("editMessageText", cfg.token, cfg.server, params, undefined, undefined, log, cfg.proxy)
  return r.ok
}
