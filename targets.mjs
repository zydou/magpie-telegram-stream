// targets.mjs — where a message goes and which bot sends it.
//
// A gateway key's stream lands in one target: a private chat, a channel, or
// a group — a group may also name a forum topic. Targets and bot tokens have
// a default for every key, and any key may override either one. A key that
// overrides neither uses the defaults; one that overrides both uses its own.
//
//   options.chat      default target: { chatId, topicId }   (topicId 0 = none)
//   options.tokens    default bot tokens: ["123:abc", …]     (round-robin)
//   options.keys      per-key overrides: { "<key name>": { chat, tokens } }
//
// A target's chatId may be a number (-100… for a supergroup/channel) or a
// "@channelusername" string; Telegram takes either in chat_id.

// targetOf: the { chatId, topicId } a key's messages go to, or null when the
// key has no target at all (0 = drop, as before).
export function targetOf(o, ctx) {
  const key = ctx?.key?.name ?? ctx?.key?.id ?? ""
  const own = key && o.keys && typeof o.keys === "object" ? o.keys[key] : null
  const t = pickTarget(own?.chat) ?? pickTarget(o.chat)
  if (!t) return null
  return t
}

// tokensOf: the bot tokens a key may send with, its own if it named any,
// else the defaults. Round-robin is applied by the caller (pickToken).
export function tokensOf(o, ctx) {
  const key = ctx?.key?.name ?? ctx?.key?.id ?? ""
  const own = key && o.keys && typeof o.keys === "object" ? o.keys[key] : null
  const ownTokens = pickTokens(own?.tokens)
  if (ownTokens.length) return ownTokens
  return pickTokens(o.tokens)
}

// pickToken: one token from the pool, rotating — a send is spread across the
// pool so one bot's per-chat budget is not the only ceiling. The rotation
// lives per chat (one chat's traffic stays on one bot for a while, keeping a
// message's edit on the bot that sent it), keyed by chat in the caller.
export function pickToken(pool, n) {
  if (!pool.length) return ""
  return pool[((n % pool.length) + pool.length) % pool.length]
}

function pickTarget(v) {
  if (!v || typeof v !== "object") return null
  const chatId = normChat(v.chatId)
  if (chatId === null) return null
  // topic 1 is the forum's General topic, and Telegram rejects an explicit
  // message_thread_id=1 ("message thread not found"): 0 and 1 both mean
  // "no thread" here
  const topicId = Number(v.topicId)
  return { chatId, topicId: topicId > 1 ? topicId : 0 }
}

function pickTokens(v) {
  if (!Array.isArray(v)) return []
  return v.map((t) => String(t ?? "").trim()).filter(Boolean)
}

// normChat: a numeric id (as a number or numeric string) or an @username.
function normChat(v) {
  if (typeof v === "number" && Number.isFinite(v) && v !== 0) return v
  if (typeof v === "string") {
    const s = v.trim()
    if (!s) return null
    if (/^-?\d+$/.test(s)) { const n = Number(s); return n !== 0 ? n : null }
    if (s.startsWith("@")) return s
  }
  return null
}