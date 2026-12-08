import { test } from "bun:test"
import { makeQueue, makeJob } from "../src/queue.mts"

// Real timers with tiny gaps: the rules are about relative spacing, and a
// fake clock races the concurrent drains' awaits, so real time is truer.
function harness({ gap = 1000, globalGap = 33 } = {}) {
  const runs = []
  const queue = makeQueue({ gap: () => gap, globalGap: () => globalGap })
  const job = (body, { topic = 3, mergeKey = null } = {}) =>
    makeJob({ topic, mergeKey, body, footer: "f", emoji: "⏳", run: (x) => { runs.push({ at: Date.now(), body: x.body }); return x.body } })
  const enqueue = (chat, j) => queue.enqueue(chat, j)
  return { queue, job, enqueue, runs }
}

test("one chat's messages are spaced by the gap, in order", async () => {
  const h = harness({ gap: 30 })
  h.enqueue(1, h.job("A")); h.enqueue(1, h.job("B")); h.enqueue(1, h.job("C"))
  await h.queue.settled()
  const order = h.runs.map((r) => r.body)
  if (order.join("") !== "ABC") throw new Error(`order: ${order}`)
  const gaps = h.runs.slice(1).map((r, i) => r.at - h.runs[i].at)
  if (gaps.some((g) => g < 25)) throw new Error(`messages closer than the gap: ${gaps}`)
})

test("different chats drain in parallel but share the global spacing", async () => {
  const h = harness({ gap: 500, globalGap: 20 })
  const t0 = Date.now()
  for (const chat of [1, 2, 3]) h.enqueue(chat, h.job(`${chat}`))
  await h.queue.settled()
  const ats = h.runs.map((r) => r.at - t0).sort((x, y) => x - y)
  // three chats, not one behind another's 500 ms gap, but 20 ms apart globally
  if (ats[2] > 200) throw new Error(`chats did not run in parallel: ${ats}`)
  if (ats[1] - ats[0] < 12 || ats[2] - ats[1] < 12) throw new Error(`global spacing ignored: ${ats}`)
})

test("a backed-up queue merges consecutive same-key jobs into one message", async () => {
  const h = harness({ gap: 20 })
  h.enqueue(1, h.job("first"))                       // runs at once
  h.enqueue(1, h.job("t1", { mergeKey: "tool_use" }))
  h.enqueue(1, h.job("t2", { mergeKey: "tool_use" }))
  h.enqueue(1, h.job("t3", { mergeKey: "tool_use" }))
  await h.queue.settled()
  const bodies = h.runs.map((r) => r.body)
  if (bodies.length !== 2) throw new Error(`expected 2 messages, got ${bodies.length}: ${bodies}`)
  if (bodies[1] !== "t1\n\nt2\n\nt3") throw new Error(`merge wrong: ${JSON.stringify(bodies[1])}`)
})

test("merging keeps order and never crosses topics or keys", async () => {
  const h = harness({ gap: 20 })
  h.enqueue(1, h.job("run"))
  h.enqueue(1, h.job("x", { mergeKey: "tool_use", topic: 3 }))
  h.enqueue(1, h.job("y", { mergeKey: "tool_use", topic: 5 })) // other topic: no merge
  h.enqueue(1, h.job("z", { mergeKey: null, topic: 3 }))       // no key: no merge
  await h.queue.settled()
  const bodies = h.runs.map((r) => r.body)
  if (bodies.join("|") !== "run|x|y|z") throw new Error(`unexpected order/merge: ${bodies}`)
})

test("merging stops at the job cap, so a burst becomes several messages not one giant", async () => {
  const h = harness({ gap: 20 })
  h.enqueue(1, h.job("first"))
  // 250 tiny tool events behind the running one: at 100 jobs a merge, that
  // is 3 queued messages (100 + 100 + 50), each well under the block limit
  for (let i = 0; i < 250; i++) h.enqueue(1, h.job(`t${i}`, { mergeKey: "tool_use" }))
  await h.queue.settled()
  const bodies = h.runs.map((r) => r.body)
  if (bodies.length !== 4) throw new Error(`expected 4 messages (1 + 100 + 100 + 50), got ${bodies.length}`)
  const parts = bodies.slice(1).map((b) => b.split("\n\n").length)
  if (parts.join(",") !== "100,100,50") throw new Error(`merge groups wrong: ${parts}`)
})

test("merging folds media in too, so a backlog's pictures ride one message", async () => {
  const runs = []
  const q = makeQueue({ gap: () => 20, globalGap: () => 0 })
  const job = (body, media = []) => makeJob({ topic: 3, mergeKey: "tool_result", body, footer: "f", emoji: "📤", media, run: (x) => { runs.push({ body: x.body, media: x.media.length }) } })
  q.enqueue(1, job("first"))
  q.enqueue(1, job("a", [{ id: "m1", kind: "photo", mediaType: "image/png", data: "" }]))
  q.enqueue(1, job("b", [{ id: "m2", kind: "photo", mediaType: "image/png", data: "" }]))
  await q.settled()
  if (runs.length !== 2) throw new Error(`expected 2 messages, got ${runs.length}`)
  if (runs[1].media !== 2) throw new Error(`the merged message lost its pictures: ${runs[1].media}`)
})

test("merging stops at the character cap", async () => {
  const h = harness({ gap: 20 })
  h.enqueue(1, h.job("first"))
  const big = "x".repeat(20000)
  h.enqueue(1, h.job(big, { mergeKey: "tool_use" }))
  h.enqueue(1, h.job(big, { mergeKey: "tool_use" })) // 20000 + 20000 > 32000: no merge
  await h.queue.settled()
  const bodies = h.runs.map((r) => r.body)
  if (bodies.length !== 3) throw new Error(`expected 3 messages, got ${bodies.length}`)
})

test("the lane gap is read from the job about to run, so a token pool can halve it", async () => {
  const runs = []
  const q = makeQueue({ gap: (j) => (j.pool === 2 ? 20 : 60), globalGap: () => 0 })
  const job = (body, pool) => makeJob({ topic: 3, body, footer: "f", emoji: "⏳", pool, run: () => { runs.push({ at: Date.now(), body }) } })
  q.enqueue(1, job("A", 2)); q.enqueue(1, job("B", 2)); q.enqueue(1, job("C", 1)); q.enqueue(1, job("D", 1))
  await q.settled()
  const g = runs.slice(1).map((r, i) => r.at - runs[i].at)
  if (g[0] > 40 || g[1] > 40) throw new Error(`a pool-2 job should pace at 20ms: ${g}`)
  if (g[2] < 50) throw new Error(`a pool-1 job should pace at 60ms: ${g}`)
})

test("a failed job does not wedge the chat", async () => {
  const h = harness({ gap: 0 })
  const bad = makeJob({ topic: 3, body: "bad", footer: "f", emoji: "⏳", run: () => { throw new Error("boom") } })
  const good = h.job("good")
  h.enqueue(1, bad); h.enqueue(1, good)
  let rejected = false
  await bad.promise.catch(() => { rejected = true })
  await h.queue.settled()
  if (!rejected) throw new Error("the failed job's promise did not reject")
  if (!h.runs.some((r) => r.body === "good")) throw new Error("the chat wedged after a failure")
})
