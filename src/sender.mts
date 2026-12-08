// sender.mts — turning one event into one queued message: the footer, the
// token it goes out with, and the chat's paced lane (queue.mts). It owns the
// live queue and the per-key, per-chat rotation, so a settings change to the
// pacing rebuilds the queue but never the stream's turn state.
import { render as renderFooter } from "./footer.mts"
import { makeJob, makeQueue, type Job, type Queue } from "./queue.mts"
import { split_text } from "./telegram.mts"
import { pickToken, tokensOf } from "./targets.mts"
import type { Bot, HookKey, ImagePart, Options, SendContext, SentMessage, Target } from "./types.mts"

const RICH_CHARS = 32000

export interface Sender {
  deliver(o: Options, ctx: SendContext, to: Target, emoji: string, body: string, mergeKey?: string | null): Promise<SentMessage | null>
  photo(o: Options, ctx: SendContext, to: Target, emoji: string, image: ImagePart, caption: string): void
  enqueue(o: Options, to: Target, job: Job<any>): void
  post(cfg: Options & { token: string }, to: Target, pieces: string[], footer: string, emoji: string): Promise<SentMessage | null>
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

  // post: the pieces of one message, sent in order, answering the last id.
  // Callers inside a queue job use it directly; enqueuing from inside a job
  // would wait on itself.
  async function post(cfg: Options & { token: string }, to: Target, pieces: string[], footer: string, emoji: string): Promise<SentMessage | null> {
    let id: number | null = null
    for (const piece of pieces) {
      const r = await bot.send(cfg, to, piece, footer)
      if (r.ok && r.id) id = r.id
    }
    // the sent message's id and the bot that sent it: the turn-end flips the
    // ⏳ one in place, and only the same bot may edit it
    return emoji === "⏳" && id ? { id, body: pieces.at(-1)!, token: cfg.token } : null
  }

  // send: queue one message for its chat, in order. mergeKey lets a backed-up
  // queue fold consecutive same-topic tool events into one message.
  function send(o: Options, ctx: SendContext, to: Target, emoji: string, body: string, mergeKey: string | null = null): Promise<SentMessage | null> {
    const footer = renderFooter({ ...o, status: emoji, key_name: o.key_name ?? ctx.key?.name ?? "" }, ctx.target, ctx.usage)
    // the token is chosen when the job runs, not when it is queued: a long
    // backlog should still spread across the pool
    const job = makeJob<SentMessage | null>({
      topic: to.topicId, mergeKey, body, footer, emoji,
      pool: tokensOf(o, { key: ctx.key }).length, // the lane paces per bot: gap / pool
      run: (j) => post({ ...o, token: pick(o, ctx.key, to.chatId) }, to, split_text(j.body, RICH_CHARS), j.footer, emoji),
    })
    enqueue(o, to, job)
    return job.promise
  }

  // photo: an image rides the chat's lane like any message — same order, same
  // pacing, same token rotation. Nothing to flip later, so no message comes
  // back.
  function photo(o: Options, ctx: SendContext, to: Target, emoji: string, image: ImagePart, caption: string): void {
    const job = makeJob<void>({
      topic: to.topicId, mergeKey: null, body: caption, footer: "", emoji,
      pool: tokensOf(o, { key: ctx.key }).length,
      run: async () => { await bot.photo({ ...o, token: pick(o, ctx.key, to.chatId) }, to, image, caption) },
    })
    enqueue(o, to, job)
  }

  function enqueue(o: Options, to: Target, job: Job<any>): void {
    dispatch(queueFor(o).enqueue(String(to.chatId), job))
  }

  function deliver(o: Options, ctx: SendContext, to: Target, emoji: string, body: string, mergeKey: string | null = null): Promise<SentMessage | null> {
    return send(o, ctx, to, emoji, body, mergeKey)
  }

  // settled waits for every queued send and flip. A flip is queued behind
  // its topic's lane, so the loop re-checks after each batch until nothing
  // is pending: a flip enqueued while a send was still running is not in the
  // first snapshot.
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

  return { deliver, photo, enqueue, post, pick, settled, reset }
}