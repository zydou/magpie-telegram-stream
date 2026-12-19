// targets.mts — where a message goes and which bot sends it.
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
import type { HookContext, KeyOverride, Options, Target } from "./types.mts"

type TargetOptions = Pick<Options, "chat" | "keys">

const keyName = (ctx?: HookContext): string => ctx?.key?.name ?? ctx?.key?.id ?? ""
const ownOf = (o: Pick<Options, "keys">, ctx?: HookContext): KeyOverride | null => {
  const key = keyName(ctx)
  const own = key && o.keys && typeof o.keys === "object" ? o.keys[key] : null
  return own && typeof own === "object" ? own : null
}

// targetOf: the { chatId, topicId } a key's messages go to, or null when the
// stream is dropped. A key's own target is authoritative — 0 in it drops that
// key even when a default target exists; without one the default applies.
export function targetOf(o: TargetOptions, ctx?: HookContext): Target | null {
  const own = ownOf(o, ctx)?.chat
  if (own && typeof own === "object") return pickTarget(own)
  return pickTarget(o.chat)
}

// tokensOf: the bot tokens a key may send with, its own if it named any,
// else the defaults. Round-robin is applied by the caller (pickToken).
export function tokensOf(o: Pick<Options, "tokens" | "keys">, ctx?: HookContext): string[] {
  const own = ownOf(o, ctx)
  const ownTokens = pickTokens(own?.tokens)
  if (ownTokens.length) return ownTokens
  return pickTokens(o.tokens)
}

// pickToken: one token from the pool, rotating — a send is spread across the
// pool so one bot's per-chat budget is not the only ceiling. The rotation
// lives per key per chat in the sender; an edit reuses the sending token.
export function pickToken(pool: string[], n: number): string {
  if (!pool.length) return ""
  return pool[((n % pool.length) + pool.length) % pool.length]!
}

function pickTarget(v: unknown): Target | null {
  if (!v || typeof v !== "object") return null
  const t = v as Record<string, unknown>
  const chatId = normChat(t.chatId)
  if (chatId === null) return null
  // topic 1 is the forum's General topic, and Telegram rejects an explicit
  // message_thread_id=1 ("message thread not found"): 0 and 1 both mean
  // "no thread" here
  const topicId = Number(t.topicId)
  return { chatId, topicId: topicId > 1 ? topicId : 0 }
}

function pickTokens(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.map((t) => String(t ?? "").trim()).filter(Boolean)
}

// normChat: a numeric id (as a number or numeric string) or an @username.
function normChat(v: unknown): number | string | null {
  if (typeof v === "number" && Number.isFinite(v) && v !== 0) return v
  if (typeof v === "string") {
    const s = v.trim()
    if (!s) return null
    if (/^-?\d+$/.test(s)) { const n = Number(s); return n !== 0 ? n : null }
    if (s.startsWith("@")) return s
  }
  return null
}
