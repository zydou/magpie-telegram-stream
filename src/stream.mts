// stream.mts — the live stream of what the agents behind the gateway are
// doing, into Telegram.
//
// magpie calls the entry (hooks.mts) as asynchronous gateway hooks: onRequest
// as a request comes in, onResponse once the reply the client got is whole.
// Nothing here is awaited on the request's path and nothing throws: a broken
// Telegram must never touch a request.
//
// The stream is one message per event, htb's shape: every thinking block
// (💭), every text block (⏳), every tool call (🔧, its arguments whole) is
// its own message, split when oversized, each carrying a footer (title, key,
// folder, this reply's token usage). A turn's end flips the last ⏳ message
// to ✅ in place (or adds one small note when no ⏳ went out); subagents
// (ctx.kind) follow their own type filter, and their events say [sub].
//
// This module owns the turn state: which conversations are open, the title
// each session earned, and the flip each turn closes with. Sending is the
// sender's (sender.mts).
import { render as renderFooter } from "./footer.mts"
import { normalize, usable } from "./options.mts"
import { makeJob } from "./queue.mts"
import { blocks, ending, errorText, truncated, usageOf } from "./reply.mts"
import { background, compacting, continuedText, hasTools, newestUserText, notificationOnly, opensTurn, progressSummary, toolKind, toolResults } from "./request.mts"
import { createSender } from "./sender.mts"
import { isEnglish, isTranslationCall, translateText } from "./translate.mts"
import { emit as log } from "./debug.mts"
import { targetOf } from "./targets.mts"
import type { Bot, FooterTarget, HookContext, ImagePart, MediaPart, Options, SentMessage, Target, Turn, Usage } from "./types.mts"

const STALE = 24 * 3600 * 1000
// a multipart photo may be 10 MB, any other file 50 MB (bots/api.md); a
// picture past the photo limit still goes, as a document
const PHOTO_MOST = 10_000_000
const MEDIA_MOST = 50_000_000

const names: Record<string, string> = {
  claude: "Claude Code", "claude-desktop": "Claude Desktop", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode",
  qwen: "Qwen Code", crush: "Crush", goose: "Goose", cursor: "Cursor", kimi: "Kimi Code", pi: "Pi", droid: "Droid",
}

interface Words { done: string; failed: string; truncated: string; took: string; h: string; min: string; s: string }
const words = (lang?: string): Words => lang === "zh"
  ? { done: "完成", failed: "失败", truncated: "回答被截断", took: "用时", h: "小时", min: "分钟", s: "秒" }
  : { done: "done", failed: "failed", truncated: "reply truncated", took: "took", h: "h", min: "min", s: "s" }

function duration(ms: number, w: Words): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} ${w.s}`
  const min = Math.round(s / 60)
  if (min < 60) return `${min} ${w.min}`
  const h = Math.floor(min / 60), rest = min % 60
  return rest ? `${h} ${w.h} ${rest} ${w.min}` : `${h} ${w.h}`
}

function shortFolder(cwd: string): string {
  const p = String(cwd ?? "").replace(/[\\/]+$/, "")
  return p.split(/[\\/]/).pop() ?? ""
}

// firstWords: the title — the newest prompt's words, whitespace flattened,
// cut at titleChars code points (0 = no title)
const firstWords = (q: string, chars: number): string => {
  const flat = String(q ?? "").split(/\s+/).filter(Boolean).join(" ")
  return chars > 0 ? [...flat].slice(0, chars).join("") : ""
}

const baseOf = (ctx?: HookContext): string => {
  const b = ctx?.session || (ctx?.agent && ctx?.cwd ? `${ctx.agent}|${ctx.cwd}` : "")
  // a subagent runs its own turn inside the conversation: a bucket of its
  // own, so its end neither flips the parent's ⏳ nor closes its turn
  return b && ctx?.kind === "subagent" ? `${b}|sub` : b
}

// hookCtx: the gateway's context as the hook got it, minus what a log has no
// use for — the abort signal (a live object, unserializable), options (the
// plugin's own settings), state (the plugin's own bookkeeping), and request
// (the request body again; onRequest's own line already carries it).
function hookCtx(ctx?: HookContext): Record<string, unknown> {
  if (!ctx || typeof ctx !== "object") return {}
  // request: the host hands the whole request back on onResponse, and the
  // onRequest line already carries it — logging it twice makes one huge
  // turn's lines fill the debug file, and its restart wipes the evidence
  const { signal, options, state, request, ...rest } = ctx as Record<string, unknown>
  return rest
}

// textRequest: the request asks a chat model for its words, rather than an
// image model for a picture — an image, video or speech route never reaches
// a hook (only serveAgent runs them), but a chat image model (OpenRouter's
// gemini-*-image, gpt-5-image) stays on chat completions with modalities,
// and a Gemini one (gemini-3-pro-image) on generateContent, and both run
// them. Their words stream, but are not translated.
export function textRequest(body: any): boolean {
  const mods = body?.modalities ?? body?.generationConfig?.responseModalities
  return !Array.isArray(mods) || mods.every((m) => String(m).toLowerCase() === "text")
}

export interface Stream {
  request(rawBody: unknown, ctx?: HookContext): undefined
  response(rawReply: unknown, ctx?: HookContext): undefined
  settled(): Promise<void>
  reset(): void
}

export function createStream({ bot }: { bot: Bot }): Stream {
  const sender = createSender({ bot })
  // open conversations: base -> turn
  const turns = new Map<string, Turn>()
  // the titles a session has earned: the newest typed prompt's first words
  const titles = new Map<string, { text: string; seen: number }>()
  const now = (): number => Date.now()
  // unique ids for embedded media: the queue merges several results into one
  // message, and their ids must not collide there
  let mediaSeq = 0

  // embed: the pictures of one event as a rich message's media — a
  // tg://photo (or tg://document) link each, and the attach:// part the link
  // names. JPEG and PNG render as photos; anything else, and a photo too
  // large for Telegram's 10 MB photo limit, goes as a document; past the
  // 50 MB upload limit the picture is left out. Ids come from one counter:
  // a merge folds several events' pictures into one message.
  function embed(images: ImagePart[]): { media: MediaPart[]; links: string } {
    const media: MediaPart[] = []
    const links: string[] = []
    for (const img of images) {
      const data = String(img.data ?? "").replace(/\s+/g, "")
      if (!data) continue
      const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
      if (bytes > MEDIA_MOST) continue
      const photo = (img.mediaType === "image/jpeg" || img.mediaType === "image/png") && bytes <= PHOTO_MOST
      const kind = photo ? "photo" : "document"
      const id = `im${++mediaSeq}`
      media.push({ id, kind, mediaType: img.mediaType || "image/png", data })
      links.push(`![](tg://${kind}?id=${id})`)
    }
    return { media, links: links.join("\n\n") }
  }

  function skip(o: Options, where: string, why: string): undefined {
    log(o, "skip", { where, why })
    return undefined
  }
  function logError(ctx: HookContext | undefined, where: string, e: unknown): void {
    log(normalize(ctx?.options), "error", { where, error: String((e as Error)?.stack ?? e) })
  }

  function prune(t: number): void {
    for (const [k, v] of turns) if (t - v.seen > STALE) turns.delete(k)
    for (const [k, v] of titles) if (t - v.seen > STALE) titles.delete(k)
  }

  // send: apply the null target, then the sender's queue. A block given a
  // translator (see translate.mts) goes out as it is, and the translation
  // edits it in place once the model answers — off the request's path; a
  // subagent's [sub] prefix is the sender's, and a translator never sees it.
  function deliver(o: Options, ctx: HookContext | undefined, to: Target | null, target: FooterTarget, emoji: string, body: string, usage: Usage, mergeKey: string | null = null, media: MediaPart[] = [], translate: ((b: string) => Promise<string>) | null = null): Promise<SentMessage | null> | null {
    if (!to) return null // a key with no target: silently nothing
    return sender.deliver(o, { key: ctx?.key, target, usage }, to, emoji, body, mergeKey, media, translate)
  }

  // translator: the words as they should read — through the translation
  // model when the request is a text conversation, the block reads as
  // English and one is set. The call follows the send (sender.mts), never
  // the hook: the gateway's hook timeout has nothing to do with it, and the
  // message is already out in its original words.
  function translator(o: Options, text: string, translate: boolean): ((b: string) => Promise<string>) | null {
    if (!translate || !o.translateModel || !isEnglish(text)) return null
    return (b) => translateText(o, b)
  }

  function request(rawBody: unknown, ctx?: HookContext): undefined {
    try {
      const body = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody
      const o = normalize(ctx?.options)
      // the plugin's own translation call (translate.mts): never a turn of
      // its own, so a translation can't stream or translate itself
      if (isTranslationCall(ctx)) return skip(o, "request", "translation call")
      log(o, "hook", { hook: "onRequest", ctx: hookCtx(ctx), body })
      if (!usable(o)) return skip(o, "request", !o.enabled ? "disabled" : o.tokens.length === 0 ? "no token" : "no details")
      const to = targetOf(o, ctx)
      if (!to) return skip(o, "request", "no target for this key")
      // a subagent has a type filter of its own (options.subagentDetails),
      // empty by default: its events are its parent's to summarize
      const isSub = ctx?.kind === "subagent"
      const want = isSub ? o.subagentDetails : o.details
      if (isSub && want.length === 0) return skip(o, "request", "subagent off")
      if (compacting(body, ctx?.protocol)) return skip(o, "request", "compacting")
      if (progressSummary(body, ctx?.protocol)) return skip(o, "request", "progress summary")
      const base = baseOf(ctx)
      if (!base) return skip(o, "request", "no session")
      const t = now()
      let turn = turns.get(base)
      const hasT = hasTools(body, ctx?.protocol)
      const notif = notificationOnly(body, ctx?.protocol)
      const opens = hasT && opensTurn(body, ctx?.protocol)
      // lazy open: the plugin met this conversation mid-turn — a gateway
      // restart forgot the open turns, or it was installed while a tool loop
      // ran. The newest user-authored words magpie found (ctx.query) are the
      // turn's title, and they stream once so the topic isn't missing the
      // question the answer replies to. A notification is not those words.
      const lazy = !opens && !turn && hasT && !notif && want.length > 0
      // the user's own words: the title candidate, and the prompt later
      const q = String(ctx?.query || newestUserText(body))
      if (opens || lazy) {
        // a compaction summary is not those words — but it stays in the
        // history of every later request, so only the candidate itself is
        // judged, never the whole session (a continued session used to get
        // no title at all). A subagent's prompt titles its own bucket.
        if (q && !continuedText(q)) titles.set(base, { text: firstWords(q, o.titleChars), seen: t })
        if (turn) turn.start = t
        else turn = { base, start: t, seen: t, sent: new Set() }
        turn.sent = new Set() // tool results already streamed in this turn
        turns.set(base, turn)
        prune(t)
      }
      if (turn) { turn.seen = t; if (ctx?.state) ctx.state.stream = { turn, text: textRequest(body) } }
      if (notif) return undefined
      const bg = background(body, ctx?.protocol)
      if (bg.stopped.length > 0) return undefined // the notification rides in as its own turn's opener
      // The user's question and the tool results ride in with the request, so
      // they stream from here — deduped by content id, because a retried
      // request carries the same prompt and the same results again.
      if (turn && want.length > 0) {
        const target: FooterTarget = {
          session: String(ctx?.session ?? base),
          // a subagent keeps its own bucket, and its own title with it
          title: titles.get(base)?.text ?? "",
          model: String(ctx?.model ?? ""),
          folder: shortFolder(ctx?.cwd ?? ""),
          sub: isSub,
        }
        if ((opens || lazy) && want.includes("prompt")) {
          const said = q.trim()
          if (said && !continuedText(said) && turn.prompt !== said) {
            turn.prompt = said
            deliver(o, ctx, to, target, "💬", said, {}, null)
          }
        }
        if (want.includes("tool_result")) {
          // a subagent's tool results have their own kinds
          const kinds = isSub ? o.subagentToolResultDetails : o.toolResultDetails
          for (const r of toolResults(body, ctx?.protocol)) {
            // the sub-options choose the kinds streamed: the tool's name
            // names one, and a result carrying pictures also matches "image"
            if (!kinds.includes(toolKind(r.name)) && !(r.images.length > 0 && kinds.includes("image"))) continue
            // the call's id names one run; the same call repeated in a retried
            // request is the same result, while two calls with equal output
            // (two `ls`) are two results
            const key = r.id || `${r.name}\u0000${r.text}`
            if (turn.sent.has(key)) continue
            turn.sent.add(key)
            // a Read of an image answers with picture blocks, not text: the
            // pictures embed in the tool result's own rich message (a
            // tg://photo?id= link each, uploaded as a media attachment), so
            // several images and the text ride one message — and the queue
            // may merge several results' pictures into one, up to 50
            const { media, links } = embed(r.images)
            let said = `📤 **${r.name || "result"}**`
            if (r.text.trim()) said += `\n\`\`\`\n${r.text}\n\`\`\``
            if (links) said += `\n\n${links}`
            deliver(o, ctx, to, target, "📤", said, {}, "tool_result", media)
          }
        }
      }
      return undefined
    } catch (e) { logError(ctx, "onRequest", e) }
    return undefined
  }

  function response(rawReply: unknown, ctx?: HookContext): undefined {
    try {
      const reply: any = typeof rawReply === "string" && rawReply !== "null" ? JSON.parse(rawReply) : rawReply
      const o = normalize(ctx?.options)
      if (isTranslationCall(ctx)) return skip(o, "response", "translation call")
      const turn = ctx?.state?.stream?.turn
      if (!turn || turns.get(turn.base) !== turn) return skip(o, "response", "no open turn")
      // the request behind this reply says whether its words are a text
      // conversation worth translating (see textRequest)
      const translate = ctx?.state?.stream?.text !== false
      turn.seen = now()
      log(o, "hook", { hook: "onResponse", ctx: hookCtx(ctx), body: reply ?? rawReply })
      if (!usable(o)) return skip(o, "response", "not usable")
      const to = targetOf(o, ctx)
      if (!to) return skip(o, "response", "no target for this key")
      const isSub = ctx?.kind === "subagent"
      const want = isSub ? o.subagentDetails : o.details
      if (isSub && want.length === 0) return skip(o, "response", "subagent off")
      const failed = ctx?.success === false
      const end = failed ? { done: true, text: "" } : ending(reply, ctx?.protocol)
      const usage = usageOf(reply, ctx?.protocol)
      const title = titles.get(turn.base)?.text ?? ""
      const target: FooterTarget = {
        session: String(ctx?.session ?? turn.base),
        title,
        // the model the client asked for; gemini names it in the URL, not the
        // body, so the reply's modelVersion is the only source there
        // what the reply says it served comes first — the upstream's own
        // name for it (an upstream that names none leaves magpie filling
        // in the request's); the request's model is the fallback
        model: String(reply?.model || reply?.modelVersion || ctx?.model || ""),
        folder: shortFolder(ctx?.cwd ?? ""),
        sub: isSub,
      }
      // the reply's own events, one message each; the last ⏳ send's job is
      // kept so the turn-end can wait for its message id before flipping
      let textJob: Promise<SentMessage | null> | null = null
      if (!failed) {
        for (const b of blocks(reply, ctx?.protocol)) {
          // an image is content of the reply as its text is: the text detail
          // gates it
          const kind = b.kind === "thinking" ? "thinking" : b.kind === "tool_use" ? "tool_use" : "text"
          if (!want.includes(kind)) continue
          if (b.kind === "tool_use") {
            if (!b.name) continue
            // the sub-options choose the kinds of calls streamed, by the
            // tool's name — a subagent's list is its own
            const callKinds = isSub ? o.subagentToolUseDetails : o.toolUseDetails
            if (!callKinds.includes(toolKind(b.name))) continue
            const args = JSON.stringify(b.input, null, 2) || "{}"
            deliver(o, ctx, to, target, "🔧", `🔧 **${b.name}**\n\`\`\`json\n${args}\n\`\`\``, usage, "tool_use")
          } else if (b.kind === "image") {
            // a picture the reply carries (an image model's answer): its own
            // message, embedded as a rich message's media — never edited, so
            // the ✅ flip has no upload to repeat
            const { media, links } = embed(b.images ?? [])
            if (links) deliver(o, ctx, to, target, "🖼️", `🖼️\n\n${links}`, usage, null, media)
          } else {
            const text = String(b.text ?? "").trim()
            if (!text) continue
            const emoji = kind === "thinking" ? "💭" : "⏳"
            const job = deliver(o, ctx, to, target, emoji, text, usage, null, [], translator(o, text, translate))
            if (emoji === "⏳") textJob = job
          }
        }
      }
      // a cut-off or failed reply says why, its own small message — before the
      // turn-end logic, because a reply cut at max_tokens doesn't count as a
      // finished turn at all and would otherwise never be noted
      const agent = names[ctx?.agent ?? ""] ?? (ctx?.agent ? ctx.agent[0]!.toUpperCase() + ctx.agent.slice(1) : "Agent")
      const w = words(o.lang)
      const why = failed ? (errorText(reply, ctx?.protocol) || w.failed) : ""
      let errored = false
      if (want.includes("error") && (failed || why)) {
        deliver(o, ctx, to, target, "❌", `❌ ${agent} ${w.failed}\n\`\`\`\n${why}\n\`\`\``, usage, null)
        errored = true
      }
      if (want.includes("truncated") && !failed && truncated(reply, ctx?.protocol))
        deliver(o, ctx, to, target, "✂️", `✂️ ${agent} ${w.truncated}`, usage, null)
      if (!end.done) return undefined
      // the turn is over. A reply that streamed a text message (⏳) gets that
      // message edited in place — its emoji flips to ✅, the footer's token
      // counts refresh to the final usage, the duration joins the footer —
      // the old htb's trick, so a finished turn is one notification fewer.
      // The flip waits on the send's own job (both run in this tick: the id
      // doesn't exist until Telegram answered). No ⏳ went out (a failed
      // turn, text off in details): a small note, ❌/✅, when turn_done is on.
      // The edit rides the topic's lane too, after every send queued before
      // it, so it can never overtake a message still waiting out a 429, and
      // it queues behind a translation still in flight on the same message.
      const ms = now() - turn.start
      const job = makeJob<void>({
        topic: to.topicId, mergeKey: null, body: "", footer: "",
        emoji: failed ? "❌" : "✅",
        run: async () => {
          const sent = textJob ? await textJob : null
          if (!failed && sent) {
            const dur = duration(ms, w)
            const footer = renderFooter(
              { ...o, status: "✅", key_name: o.key_name ?? ctx?.key?.name ?? "" },
              { ...target, folder: `${target.folder} · ${dur}` },
              usage,
            )
            // the duration rides the footer's own line, not a footer of its
            // own: the footer is the message's last block, so no extra block.
            // The bot that sent the ⏳ message edits it — the pool's rotation
            // is for sends, not edits.
            await sender.flip(o, to, sent, footer)
            return
          }
          if (want.includes("turn_done") && !errored) {
            // a failed turn already said ❌ with its reason; the note would repeat it
            const note = failed ? `❌ ${agent} ${w.failed}` : `✅ ${agent} ${w.done}`
            const footer = renderFooter({ ...o, status: failed ? "❌" : "✅", key_name: o.key_name ?? ctx?.key?.name ?? "" }, target, usage)
            await sender.post({ ...o, token: sender.pick(o, ctx?.key, to.chatId) }, to, `${note}\n${w.took} ${duration(ms, w)}`, footer, failed ? "❌" : "✅")
          }
        },
      })
      sender.enqueue(o, to, job)
      turns.delete(turn.base)
    } catch (e) { logError(ctx, "onResponse", e) }
    return undefined
  }

  return {
    request,
    response,
    settled: () => sender.settled(),
    reset: () => { turns.clear(); titles.clear(); sender.reset() },
  }
}
