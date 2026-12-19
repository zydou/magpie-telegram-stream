// queue.mts — the outbound send queue.
//
// Telegram's flood control is per bot per chat, not per topic: every topic of
// one supergroup spends the same bot's "about 1 message a second" budget (a
// group takes no more than 20 a minute), and each bot token has a budget of
// its own. The queue therefore keeps one FIFO per chat, drained one job at a
// time with a gap between them — the gap divided by the job's token pool, so
// N bots let a chat go N times as fast — and every chat also shares a global
// spacing so a burst across many chats stays under the bot's per-second
// budget. This is the shape grammY's transformer-throttler uses (a per-chat
// Bottleneck.Group chained to a global Bottleneck).
//
// Under a backlog a chat's queue would take one gap per message for minutes,
// so a job may merge into the one queued behind it: consecutive jobs with the
// same mergeKey (a topic's tool calls, say) become one message. Merging never
// reorders — the merged job keeps the earlier position — and only jobs not
// yet started merge. A job with no mergeKey never merges.
//
import type { MediaPart } from "./types.mts"

// A job is { topic, mergeKey, body, footer, emoji, pool, media, run(job) }.
// enqueue answers a promise that settles when the job has run (or been
// merged). Media embeds merge with the text: one backlogged message can
// carry several tool results' pictures.

// A rich message takes up to 32768 UTF-8 characters, 65536 bytes of markdown
// source, 500 blocks and 50 media attachments (bots/api/rich-messages.md). A
// merged body must stay under all of them: split.mts cuts an oversized body,
// but a merge past these caps would just be cut again, so MERGE_MOST and
// MERGE_BYTES keep it whole, and each tool event is one fenced code block, so
// MERGE_JOBS caps how many may fold together.
const MERGE_MOST = 32000 // chars; the rich text limit minus room for the footer
const MERGE_BYTES = 64000 // bytes; the markdown source limit minus room for the footer
const MERGE_JOBS = 100 // fenced blocks; well under the 500-block limit
const MERGE_MEDIA = 50 // the rich message's media attachment limit

export interface Job<T = unknown> {
  topic: number
  mergeKey: string | null
  body: string
  footer: string
  emoji: string
  pool: number
  media: MediaPart[]
  merged: number
  run: (job: Job<T>) => T | Promise<T>
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

export interface QueueOptions {
  pause?: (ms: number) => Promise<void>
  gap?: (job: Job) => number
  globalGap?: () => number
  clock?: () => number
}

export interface Queue {
  enqueue(chat: string, job: Job<any>): Promise<unknown>
  settled(): Promise<void>
}

interface Lane { items: Job<any>[]; busy: boolean; next: number }

export function makeQueue({ pause, gap, globalGap, clock }: QueueOptions = {}): Queue {
  const sleep = pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = clock ?? (() => Date.now())
  const laneGap = gap ?? (() => 1000) // ms between a chat's messages
  const globalSpacing = globalGap ?? (() => 1000 / 30) // ms across all chats
  const lanes = new Map<string, Lane>() // chat -> lane
  let globalNext = 0
  const running = new Set<Promise<unknown>>()

  function enqueue(chat: string, job: Job<any>): Promise<unknown> {
    let lane = lanes.get(chat)
    if (!lane) { lane = { items: [], busy: false, next: 0 }; lanes.set(chat, lane) }
    // merge into the job queued behind the running one, so a burst of tool
    // calls is one message rather than ten; only a job with a mergeKey
    // merges, and only while there is already a backlog
    const tail = lane.items.at(-1)
    if (tail && job.mergeKey && tail.mergeKey === job.mergeKey && tail.topic === job.topic &&
        tail.merged < MERGE_JOBS &&
        tail.media.length + job.media.length <= MERGE_MEDIA &&
        tail.body.length + job.body.length + 2 <= MERGE_MOST &&
        Buffer.byteLength(tail.body) + Buffer.byteLength(job.body) + 2 <= MERGE_BYTES) {
      tail.body = `${tail.body}\n\n${job.body}`
      tail.media.push(...job.media)
      tail.merged += 1
      return tail.promise
    }
    lane.items.push(job)
    drain(chat, lane)
    return job.promise
  }

  async function drain(chat: string, lane: Lane): Promise<void> {
    if (lane.busy) return
    lane.busy = true
    try {
      while (lane.items.length) {
        // reserve the slot before awaiting: two chats draining at once must
        // not both read a stale globalNext and fire together. The gap is
        // read from the job about to run: a job carrying N bot tokens may
        // start every gap/N, because each bot has its own per-chat budget.
        const head = lane.items[0]!
        const start = Math.max(now(), lane.next, globalNext)
        lane.next = start + laneGap(head)
        globalNext = start + globalSpacing()
        if (start > now()) await sleep(start - now())
        const job = lane.items.shift()!
        const p = Promise.resolve().then(() => job.run(job))
        running.add(p)
        try { job.resolve(await p) } catch (e) { job.reject(e) }
        running.delete(p)
      }
    } finally {
      lane.busy = false
      if (!lane.items.length) lanes.delete(chat)
    }
  }

  // settled: every queued and running job has finished — for tests
  async function settled(): Promise<void> {
    for (;;) {
      const busy = running.size > 0 || [...lanes.values()].some((l) => l.busy || l.items.length > 0)
      if (!busy) return
      await sleep(0)
    }
  }

  return { enqueue, settled }
}

// job: the queue's unit, with the promise its caller may await. run(job)
// reads job.body at run time, so a merge reaches the send.
export interface JobInit<T> {
  topic: number
  mergeKey?: string | null
  body: string
  footer: string
  emoji: string
  pool?: number
  media?: MediaPart[]
  run: (job: Job<T>) => T | Promise<T>
}

export function makeJob<T = unknown>({ topic, mergeKey = null, body, footer, emoji, pool = 1, media = [], run }: JobInit<T>): Job<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { topic, mergeKey, body, footer, emoji, pool, media, run, promise, resolve, reject, merged: 1 }
}
