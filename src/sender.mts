// sender.mts — turning one event into one queued message: the footer, the
// token it goes out with, and the chat's paced lane (queue.mts). It owns the
// live queue and the per-key, per-chat rotation, so a settings change to the
// pacing rebuilds the queue but never the stream's turn state.
import { render as renderFooter } from "./footer.mts"
import { makeJob, makeQueue, type Job, type Queue } from "./queue.mts"
import { splitRich } from "./split.mts"
import { pickToken, tokensOf } from "./targets.mts"
import type { Bot, HookKey, Live, MediaPart, Options, SendContext, SentMessage, Target } from "./types.mts"

// Translator: the body as it should read — a translation through the
// gateway. It runs after the message went out, editing it in place, so a
// slow model never holds the lane.
export type Translator = (body: string) => Promise<string>

export interface Sender {
  deliver(o: Options, ctx: SendContext, to: Target, emoji: string, body: string, mergeKey?: string | null, media?: MediaPart[], translate?: Translator | null): Promise<SentMessage | null>
  enqueue(o: Options, to: Target, job: Job<any>): void
  post(cfg: Options & { token: string }, to: Target, body: string, footer: string, emoji: string): Promise<SentMessage | null>
  flip(o: Options, to: Target, sent: SentMessage, footer: string): Promise<unknown>
  pick(o: Options, key: HookKey | undefined, chat: number | string): string
  settled(): Promise<void>
  reset(): void
}

export function createSender({ bot }: { bot: Bot }): Sender {
  let queue: Queue | null = null
  let queueKey = ""
  const tokenTurn = new Map<string, number>()
  let pending = new Set<Promise<unknown>>()

  // the queue is rebuilt when the pacing changes, because a live queue keeps
  // the gaps it was made with
  function queueFor(o: Options): Queue {
    const gap = Number(o.minInterval) >= 0 ? Number(o.minInterval) : 1000
    const global = Number(o.globalInterval) >= 0 ? Number(o.globalInterval) : 1000 / 30
    const key = `${gap}:${global}`
    if (key !== queueKey) {
      // a chat's lane gap is per bot token: each bot has its own per-chat
      // flood budget, so a job carrying N tokens may start every gap/N
      queue = makeQueue({ gap: (job) => gap / Math.max(1, job.pool), globalGap: () => global })
      queueKey = key
    }
    return queue!
  }

  // pick: the token one send goes out with, rotating through the key's pool
  // so no single bot's per-chat budget is the only ceiling. The rotation is
  // per key per chat; which bot sent a message is remembered on the message
  // (post answers it), and an edit reuses that token — editMessageText only
  // edits a bot's own messages, so the rotation must never decide an edit.
  function pick(o: Options, key: HookKey | undefined, chat: number | string): string {
    const pool = tokensOf(o, { key })
    if (!pool.length) return ""
    const k = `${chat}\u0000${key?.name ?? key?.id ?? ""}`
    const n = tokenTurn.get(k) ?? 0
    tokenTurn.set(k, n + 1)
    return pickToken(pool, n)
  }

  function dispatch(p: Promise<unknown>): void {
    p.catch(() => {}).finally(() => pending.delete(p))
    pending.add(p)
  }

  // sendPieces: one body cut into the messages Telegram takes, sent in
  // order. The cut follows every rich message cap — chars, bytes, blocks,
  // media — and reserves the footer's own cost. Each answer is the live
  // record of what that message shows, for the edits that may follow.
  async function sendPieces(cfg: Options & { token: string }, to: Target, body: string, footer: string, media: MediaPart[] = []): Promise<{ pieces: string[]; lives: (Live | null)[] }> {
    const pieces = splitRich(body, footer)
    const lives: (Live | null)[] = []
    for (const piece of pieces) {
      // an embedded picture travels with the piece that links it (a split
      // body's links stay whole — splitRich cuts at lines). The closing
      // paren keeps im1 from matching im10.
      const mine = media.filter((m) => piece.includes(`tg://${m.kind}?id=${m.id})`))
      const r = await bot.send(cfg, to, piece, footer, mine)
      lives.push(r.ok && r.id ? { id: r.id, token: cfg.token, body: piece, footer, chain: Promise.resolve() } : null)
    }
    return { pieces, lives }
  }

  // editLive: rewrite one message in place, after every edit queued before
  // it. The edit reads the message's footer when it runs, so an edit landing
  // after the ✅ flip carries the ✅; the bot that sent the message edits it —
  // editMessageText only edits a bot's own messages, so the pool's rotation
  // never decides an edit.
  function editLive(cfg: Options & { token: string }, to: Target, live: Live, body: string): Promise<unknown> {
    live.chain = live.chain.then(async () => {
      if (body === live.body) return
      if (await bot.edit({ ...cfg, token: live.token }, to, live.id, body, live.footer)) live.body = body
    })
    return live.chain
  }

  // translateLive: the message as it should read — the model's translation
  // of what was sent (the [sub] mark aside), or the original when the call
  // failed or answered nothing new.
  async function translateLive(cfg: Options & { token: string }, to: Target, live: Live, source: string, mark: string, translate: Translator): Promise<void> {
    const said = await translate(source)
    if (!said || said === source || said === source.trim()) return
    await editLive(cfg, to, live, mark + said)
  }

  // post: one body as messages, answering the last live one. Callers inside
  // a queue job use it directly; enqueuing from inside a job would wait on
  // itself.
  async function post(cfg: Options & { token: string }, to: Target, body: string, footer: string, emoji: string, media: MediaPart[] = []): Promise<SentMessage | null> {
    const { lives } = await sendPieces(cfg, to, body, footer, media)
    const live = lives.at(-1) ?? null
    return emoji === "⏳" && live ? { live } : null
  }

  // flip: the turn-end edit — the ✅ footer, the duration in it, and what the
  // message shows (a translation that landed first stays). It queues behind
  // any translation edit still pending on the message. A message gone
  // (deleted, or past the 48 h window) is replaced by a fresh one, which a
  // later translation edit then follows.
  function flip(o: Options, to: Target, sent: SentMessage, footer: string): Promise<unknown> {
    const live = sent.live
    const cfg = { ...o, token: live.token }
    live.chain = live.chain.then(async () => {
      if (await bot.edit(cfg, to, live.id, live.body, footer)) {
        live.footer = footer
        return
      }
      const r = await bot.send(cfg, to, live.body, footer)
      if (r.ok && r.id) {
        live.id = r.id
        live.footer = footer
      }
    })
    return live.chain
  }

  // send: queue one message for its chat, in order. mergeKey lets a backed-up
  // queue fold consecutive same-topic tool events into one message. A
  // translator, when given, follows each message the send put out: the
  // original goes at once, and the translation edits it in place once the
  // model answers, so the lane never waits on it.
  function send(o: Options, ctx: SendContext, to: Target, emoji: string, body: string, mergeKey: string | null = null, media: MediaPart[] = [], translate: Translator | null = null): Promise<SentMessage | null> {
    const footer = renderFooter({ ...o, status: emoji, key_name: o.key_name ?? ctx.key?.name ?? "" }, ctx.target, ctx.usage)
    // a subagent's events say so at the head of the body. The prefix goes on
    // at send time, and a translator is handed the piece without it, so the
    // mark never reaches the model and a merged body carries it once.
    const prefix = ctx.target.sub ? "[sub] " : ""
    // the token is chosen when the job runs, not when it is queued: a long
    // backlog should still spread across the pool
    const job = makeJob<SentMessage | null>({
      topic: to.topicId, mergeKey, body, footer, emoji, media,
      pool: tokensOf(o, { key: ctx.key }).length, // the lane paces per bot: gap / pool
      run: async (j) => {
        const cfg = { ...o, token: pick(o, ctx.key, to.chatId) }
        const { pieces, lives } = await sendPieces(cfg, to, prefix + j.body, j.footer, j.media)
        if (translate) pieces.forEach((piece, i) => {
          const live = lives[i]
          if (!live) return
          const mark = i === 0 && prefix && piece.startsWith(prefix) ? prefix : ""
          dispatch(translateLive(cfg, to, live, mark ? piece.slice(mark.length) : piece, mark, translate))
        })
        const live = lives.at(-1) ?? null
        return emoji === "⏳" && live ? { live } : null
      },
    })
    enqueue(o, to, job)
    return job.promise
  }

  function enqueue(o: Options, to: Target, job: Job<any>): void {
    dispatch(queueFor(o).enqueue(String(to.chatId), job))
  }

  function deliver(o: Options, ctx: SendContext, to: Target, emoji: string, body: string, mergeKey: string | null = null, media: MediaPart[] = [], translate: Translator | null = null): Promise<SentMessage | null> {
    return send(o, ctx, to, emoji, body, mergeKey, media, translate)
  }

  // settled waits for every queued send, flip and translation. A flip is
  // queued behind its topic's lane, so the loop re-checks after each batch
  // until nothing is pending: a flip enqueued while a send was still running
  // is not in the first snapshot.
  async function settled(): Promise<void> {
    for (;;) {
      while (pending.size) await Promise.all([...pending].map((j) => j.catch(() => {})))
      if (!queue) return
      await queue.settled()
      if (!pending.size) return
    }
  }

  function reset(): void {
    pending = new Set()
    queue = null
    queueKey = ""
    tokenTurn.clear()
  }

  return { deliver, enqueue, post, flip, pick, settled, reset }
}
