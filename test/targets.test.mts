import { test } from "bun:test"
import { targetOf, tokensOf, pickToken } from "../src/targets.mts"

const key = (name) => ({ key: { id: "id-" + name, name } })

test("targetOf: a key's own target wins; otherwise the default", () => {
  const o = { chat: { chatId: -100, topicId: 7 }, keys: { "4090": { chat: { chatId: -200, topicId: 3 } } } }
  if (targetOf(o, key("4090")).chatId !== -200 || targetOf(o, key("4090")).topicId !== 3) throw new Error("own target ignored")
  if (targetOf(o, key("other")).chatId !== -100 || targetOf(o, key("other")).topicId !== 7) throw new Error("default target not used")
})

test("targetOf: a user, a channel by @name, a group with no topic, a topic", () => {
  const cases = [
    [{ chatId: 12345 }, { chatId: 12345, topicId: 0 }],          // a user
    [{ chatId: "@mychannel" }, { chatId: "@mychannel", topicId: 0 }], // a channel by username
    [{ chatId: -100987 }, { chatId: -100987, topicId: 0 }],      // a group, no topic
    [{ chatId: -100987, topicId: 42 }, { chatId: -100987, topicId: 42 }], // a forum topic
    [{ chatId: "-100987", topicId: "42" }, { chatId: -100987, topicId: 42 }], // strings parse
  ]
  for (const [chat, want] of cases) {
    const got = targetOf({ chat, keys: {} }, key("k"))
    if (!got || got.chatId !== want.chatId || got.topicId !== want.topicId) throw new Error(`${JSON.stringify(chat)} -> ${JSON.stringify(got)}`)
  }
})

test("targetOf: topic 1 is the General topic and becomes no thread", () => {
  const got = targetOf({ chat: { chatId: -100987, topicId: 1 }, keys: {} }, key("k"))
  if (!got || got.topicId !== 0) throw new Error(`topic 1 should mean General: ${JSON.stringify(got)}`)
  if (targetOf({ chat: { chatId: -100987, topicId: 2 }, keys: {} }, key("k")).topicId !== 2) throw new Error("topic 2 should stay")
})

test("targetOf: chatId 0 or empty means no target (drop)", () => {
  if (targetOf({ chat: { chatId: 0 }, keys: {} }, key("k")) !== null) throw new Error("0 should drop")
  if (targetOf({ chat: {}, keys: {} }, key("k")) !== null) throw new Error("empty should drop")
  if (targetOf({}, key("k")) !== null) throw new Error("missing chat should drop")
})

test("tokensOf: a key's own tokens win; otherwise the defaults", () => {
  const o = { tokens: ["d1", "d2"], keys: { "4090": { tokens: ["own"] } } }
  if (tokensOf(o, key("4090")).join() !== "own") throw new Error("own tokens ignored")
  if (tokensOf(o, key("other")).join() !== "d1,d2") throw new Error("default tokens not used")
  // a key with no tokens falls back to the defaults even if it has a chat
  const o2 = { tokens: ["d1"], keys: { "4090": { chat: { chatId: -1 } } } }
  if (tokensOf(o2, key("4090")).join() !== "d1") throw new Error("should fall back to default tokens")
})

test("pickToken rotates the pool", () => {
  const pool = ["a", "b", "c"]
  const seen = [0, 1, 2, 3, 4].map((n) => pickToken(pool, n))
  if (seen.join("") !== "abcab") throw new Error(`rotation wrong: ${seen}`)
  if (pickToken([], 0) !== "") throw new Error("empty pool should answer empty")
})
