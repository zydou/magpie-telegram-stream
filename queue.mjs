// queue.mjs — the outbound send queue.
//
// Telegram's flood control is per chat, not per topic: every topic of one
// supergroup spends the same "about 1 message a second" budget (a group
// takes no more than 20 a minute), so sending topics in parallel just hits
// 429 sooner. The queue therefore keeps one FIFO per chat, drained one job
// at a time with a gap between them, and every chat also shares a global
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
// A job is { topic, mergeKey, body, footer, emoji, run(job) }. enqueue
// answers a promise that settles when the job has run (or been merged).

// A rich message takes up to 32768 UTF-8 characters and 500 blocks
// (bots/api/rich-messages.md). A merged body must stay under both: RICH_CHARS
// in stream.hooks.mjs is the split limit for one body, and each tool event is
// one fenced code block, so MERGE_JOBS caps how many may fold together.
const MERGE_MOST = 32000 // chars; the rich text limit minus room for the footer
const MERGE_JOBS = 100 // fenced blocks; well under the 500-block limit

export function makeQueue({ pause, gap, globalGap, clock } = {}) {
  const sleep = pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const now = clock ?? (() => Date.now())
  const laneGap = gap ?? (() => 1000) // ms between a chat's messages
  const globalSpacing = globalGap ?? (() => 1000 / 30) // ms across all chats
  const lanes = new Map() // chat -> { items, busy, next }
  let globalNext = 0
  const running = new Set()

  function enqueue(chat, job) {
    let lane = lanes.get(chat)
    if (!lane) { lane = { items: [], busy: false, next: 0 }; lanes.set(chat, lane) }
    // merge into the job queued behind the running one, so a burst of tool
    // calls is one message rather than ten; only a job with a mergeKey
    // merges, and only while there is already a backlog
    const tail = lane.items.at(-1)
    if (tail && job.mergeKey && tail.mergeKey === job.mergeKey && tail.topic === job.topic &&
        tail.merged < MERGE_JOBS &&
        tail.body.length + job.body.length + 2 <= MERGE_MOST) {
      tail.body = `${tail.body}\n\n${job.body}`
      tail.merged += 1
      return tail.promise
    }
    lane.items.push(job)
    drain(chat, lane)
    return job.promise
  }

  async function drain(chat, lane) {
    if (lane.busy) return
    lane.busy = true
    try {
      while (lane.items.length) {
        // reserve the slot before awaiting: two chats draining at once must
        // not both read a stale globalNext and fire together. The gap is
        // read from the job about to run: a job carrying N bot tokens may
        // start every gap/N, because each bot has its own per-chat budget.
        const head = lane.items[0]
        const start = Math.max(now(), lane.next, globalNext)
        lane.next = start + laneGap(head)
        globalNext = start + globalSpacing()
        if (start > now()) await sleep(start - now())
        const job = lane.items.shift()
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
  async function settled() {
    for (;;) {
      const busy = running.size > 0 || [...lanes.values()].some((l) => l.busy || l.items.length)
      if (!busy) return
      await sleep(0)
    }
  }

  return { enqueue, settled }
}

// job: the queue's unit, with the promise its caller may await. run(job)
// reads job.body at run time, so a merge reaches the send.
export function makeJob({ topic, mergeKey = null, body, footer, emoji, pool = 1, run }) {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { topic, mergeKey, body, footer, emoji, pool, run, promise, resolve, reject, merged: 1 }
}