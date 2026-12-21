// translate.mts — the thinking and reply text of a turn, read as English,
// translated into Simplified Chinese before it goes to Telegram.
//
// The call is the gateway's own chat route, asked of the address the plugin
// host runs beside (MAGPIE_ADDR): the user's models, keys and routing serve
// it, and Usage counts it as the plugin's own agent. It is asked streamed —
// magpie times a model's output on the stream it passes on, which is what a
// routing group ordered by speed is ordered by — and with
// stream_options.include_usage, so a relayed Chat stream carries the output
// tokens that time is measured by. It carries a
// magpie-<agent> token (and a User-Agent naming the same agent, for a
// gateway that takes no token from this computer), which is how stream.mts
// knows a request is the plugin's own and skips it: a translation never
// opens a turn, and a reply never translates itself.
//
// Nothing here throws, and nothing here waits on a request's path: the hook
// hands the send a translator and returns at once, the message goes out in
// its original words, and the call then edits it in place once the model
// answers (sender.mts). A translation that fails, times out or comes back
// unreadable leaves the message as it was.
import { emit as log } from "./debug.mts"
import type { HookContext, Options } from "./types.mts"

// The mark of the plugin's own call. The gateway names an agent from a
// magpie-<agent> token (TokenFor), and keeps that name when the local key
// replaces the token on this computer (opens.js turns
// local-<key>-<agent> back into magpie-<agent>); the User-Agent names the
// same agent where no token reaches the gateway.
const TOKEN = "magpie-telegram-stream"
const AGENT = "telegram-stream"
const UA = "magpie-telegram-stream/1.0"
const UA_AGENT = "magpie-telegram-stream"

// isTranslationCall: the request is this module's own, made to translate a
// message — the hooks leave it alone.
export const isTranslationCall = (ctx?: HookContext): boolean =>
  ctx?.agent === AGENT || ctx?.agent === UA_AGENT || ctx?.caller?.agent === AGENT

// The scripts a block's letters are counted by: CJK (Han, kana, Hangul and
// their punctuation) and Latin. Other scripts count as neither, so a
// Cyrillic or Arabic block is not translated.
const CJK = /[⺀-⿿　-〿぀-ヿ㐀-䶿一-鿿豈-﫿︰-﹏가-힯]/u
const LATIN = /[A-Za-z]/
const WORD = /[A-Za-z][A-Za-z']*/g

// ENGLISH: the words English prose is made of. A Chinese sentence that
// carries English identifiers (getUserById, loadUser) has none of them,
// while English prose with a few Chinese terms has some.
const ENGLISH = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "to", "of", "in", "on", "at", "by", "for", "with",
  "from", "as", "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these",
  "those", "i", "we", "you", "he", "she", "they", "not", "no", "yes", "do", "does", "did", "have", "has",
  "had", "can", "could", "will", "would", "should", "may", "might", "must", "there", "here", "what",
  "which", "who", "when", "where", "how", "why", "all", "any", "some", "more", "most", "very", "just",
  "also", "so", "than", "too", "up", "out", "about", "into", "over", "after", "before", "because",
  "while", "use", "need", "let", "make", "see", "get", "run", "add", "now",
])

// prose: the block without what carries no words of its own — fenced code,
// inline code, URLs and tags. A block that is only a command or a snippet
// leaves too little to read as prose, so it is sent as it is.
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
}

function englishWords(body: string): number {
  let n = 0
  for (const w of body.match(WORD) ?? []) if (ENGLISH.has(w.toLowerCase())) n++
  return n
}

// isEnglish: whether a block reads as English prose worth translating. The
// presence of Chinese characters does not settle it — English prose often
// carries Chinese terms — so the share of the letters decides: a block half
// in Chinese is Chinese prose, and one with a few terms is English when it
// has English words of its own. Chinese prose that carries English
// identifiers has no English words, and its Chinese runs past a tenth of
// the letters.
export function isEnglish(text: string): boolean {
  const body = prose(String(text ?? ""))
  let latin = 0
  let cjk = 0
  for (const ch of body) {
    if (LATIN.test(ch)) latin++
    else if (CJK.test(ch)) cjk++
  }
  // too little prose to tell: a heading, a path, an emoji
  if (latin < 8) return false
  if (cjk > (latin + cjk) * 0.5) return false
  return englishWords(body) > 0 || cjk <= latin * 0.1
}

// translateTimeout (seconds, one value for every block) is an idle limit:
// the stream may stay silent that long at most — a model thinking or
// writing keeps it alive — and one that goes quiet is let go, the text
// staying as it was. The system message is translatePrompt, the user's own
// wording or the built-in one.

// route: the gateway's chat route, at the address the host was given. A
// gateway listening on every interface (0.0.0.0:…) was already turned into
// loopback by magpie's host (hostAddr); the fallback is magpie's default.
function route(): string {
  const addr = String(process.env.MAGPIE_ADDR ?? "").trim() || "127.0.0.1:3425"
  const base = /^https?:\/\//i.test(addr) ? addr : `http://${addr}`
  return `${base.replace(/\/+$/, "")}/v1/chat/completions`
}

// piecesOf: a Chat message's words — a string, or content parts joined
function piecesOf(c: any): string {
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("") : ""
}

// contentOf: a whole Chat reply's words, read from one piece of JSON
function contentOf(data: any): string {
  return piecesOf(data?.choices?.[0]?.message?.content).trim()
}

// streamed: a streamed Chat reply's words. The answer comes as server-sent
// events — one data line a chunk, its choices[0].delta.content the piece it
// adds — because magpie times a model's output on the stream it passes on:
// a routing group ordered by speed can only be ordered by what it measured.
// The usage chunk the stream ends with (stream_options.include_usage) has
// empty choices and adds no words. alive is called with every event the
// stream carries — a model thinking (reasoning deltas) or writing — and is
// what the timeout counts from: silence, not the whole answer.
async function streamed(res: Response, alive: () => void): Promise<string> {
  if (!String(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return contentOf(await res.json().catch(() => null))
  }
  const reader = res.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let buf = ""
  let said = ""
  // take: a line's piece of the answer; true when the stream says [DONE]
  const take = (line: string): boolean => {
    if (!line.startsWith("data:")) return false
    const data = line.slice(5).trim()
    if (data === "[DONE]") return true
    let c: any
    try { c = JSON.parse(data)?.choices?.[0] } catch { return false } // a comment or a keep-alive: nothing to read
    alive()
    said += piecesOf(c?.delta?.content) || piecesOf(c?.message?.content)
    return false
  }
  let over = false
  read: for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "")
      buf = buf.slice(nl + 1)
      if (take(line)) { over = true; break read }
    }
  }
  if (over) await reader.cancel().catch(() => {})
  else if (buf) take(buf)
  return said.trim()
}

// translateText: text in Simplified Chinese, through the model the user
// picked. On any failure the text comes back as it was — a stream never
// loses a message to a translation.
export async function translateText(o: Options, text: string): Promise<string> {
  const model = o.translateModel
  if (!model || !text.trim()) return text
  // the timer counts silence, not the whole answer: every event the stream
  // carries restarts it, so a model that thinks or writes is never cut,
  // while one that goes quiet is. An explicit controller rather than
  // AbortSignal.timeout, so nothing is left pending behind the call.
  const limit = o.translateTimeout * 1000
  const ctl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => ctl.abort(), limit)
  const alive = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => ctl.abort(), limit)
  }
  try {
    const res = await fetch(route(), {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "user-agent": UA, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: o.translatePrompt },
          { role: "user", content: text },
        ],
        stream: true,
        // the output tokens as the reply ends: a relayed Chat stream carries
        // them only when asked (OpenAI's spec), and magpie times a model's
        // output by them — a speed-ordered group is ordered by that time
        stream_options: { include_usage: true },
      }),
      signal: ctl.signal,
    })
    const said = res.ok ? await streamed(res, alive) : ""
    if (!said) {
      log(o, "translate", { model, chars: text.length, limit, status: res.status, ok: false })
      return text
    }
    log(o, "translate", { model, chars: text.length, out: said.length, ok: true })
    return said
  } catch (e) {
    log(o, "translate", { model, chars: text.length, limit, ok: false, error: String((e as Error)?.message ?? e) })
    return text
  } finally {
    if (timer) clearTimeout(timer)
    timer = null
  }
}
