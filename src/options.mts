// options.mts — the plugin's settings: every field defaulted and coerced, so
// the rest of the code never sees a missing or mistyped one.
import type { KeyOverride, Options } from "./types.mts"

// TRANSLATE_PROMPT: the built-in system message a translation is asked with;
// the translatePrompt setting replaces it
export const TRANSLATE_PROMPT = "Translate the message into Simplified Chinese. Keep Markdown, code blocks, inline code, URLs, file paths, command lines and identifiers exactly as they are. Reply with the translation alone, with no explanation and no quotes around it."

export const defaults: Options = {
  enabled: true,
  debug: false,
  debugFile: "magpie-telegram-stream.jsonl",
  debugFileMax: 10,
  debugFileKeep: 5, // files kept, the current one included
  server: "https://api.telegram.org",
  // this plugin's own outbound proxy; "" follows the gateway's proxy
  // setting (or goes direct when it has none), "direct" always goes direct:
  // http(s):// or socks4/socks5(+h)://, credentials embedded
  proxy: "",
  // the default send target, and the bot tokens that send to it
  chat: { chatId: 0, topicId: 0 }, // a user, a channel, or a group (topicId = forum topic)
  tokens: [], // bot tokens, round-robin per chat
  // per-key overrides: { "<key name>": { chat: { chatId, topicId }, tokens: [] } }
  keys: {},
  details: ["prompt", "thinking", "text", "tool_use", "tool_result", "error", "truncated", "turn_done"],
  // the kinds of tool calls and results streamed while "tool_use" /
  // "tool_result" is on: by the tool's name, plus "image" for any result
  // carrying pictures
  toolUseDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "others"],
  toolResultDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"],
  // a subagent's own stream: its own type filter, off when empty, and its
  // own tool-call and tool-result kinds
  subagentDetails: [],
  subagentToolUseDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "others"],
  subagentToolResultDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"],
  minInterval: 1000, // ms between one chat's messages, per bot (0 = off)
  globalInterval: 33, // ms across all chats, ~30/s (0 = off)
  footerFormat: "📝{title}\n{status}{key_name} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}",
  // the characters of the newest prompt the footer's {title} shows (0 = none)
  titleChars: 30,
  // the gateway model that translates English thinking and reply text into
  // Simplified Chinese; "" = send the text as it is
  translateModel: "",
  // the trusted decision model (System One) asked before a translation
  // whether the text holds secrets or sensitive information; "" = no check
  translateGuardModel: "",
  // the system message that asks for the translation; "" = the built-in one
  translatePrompt: TRANSLATE_PROMPT,
  // how long a translation may stay silent, in seconds; one value for every block
  translateTimeout: 60,
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}
const ms = (v: unknown, fallback: number): number => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

// TOOL_KINDS are the tool-call and tool-result sub-options, each a family of
// tool names; "image" is not a tool's name — any result carrying pictures
// matches it, so calls have no such kind
export const TOOL_KINDS = ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"]
export const CALL_KINDS = TOOL_KINDS.filter((k) => k !== "image")

// kindsOf: a kind list as the code uses it — the allowed kinds only, no
// duplicates; a missing list means all of them (older configs)
const kindsOf = (v: unknown, allowed: readonly string[]): string[] =>
  Array.isArray(v) ? [...new Set(v.map(String).filter((k) => allowed.includes(k)))] : allowed.slice()

// proxyOf: the configured outbound proxy as the code uses it — a trimmed
// URL with a supported scheme, "direct" (always connect directly, ignoring
// the gateway's proxy), or "" (follow the gateway / direct by default) for
// a missing or unusable one
const PROXY_SCHEMES = ["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"]
const proxyOf = (v: unknown): string => {
  const s = typeof v === "string" ? v.trim() : ""
  if (!s) return ""
  if (s.toLowerCase() === "direct") return "direct"
  try { return PROXY_SCHEMES.includes(new URL(s).protocol) ? s : "" }
  catch { return "" }
}

export function normalize(raw: unknown): Options {
  const r = obj(raw)
  const o = { ...defaults, ...r } as Options
  o.details = Array.isArray(o.details) ? o.details.map(String) : []
  o.toolUseDetails = kindsOf(o.toolUseDetails, CALL_KINDS)
  o.toolResultDetails = kindsOf(o.toolResultDetails, TOOL_KINDS)
  o.subagentDetails = Array.isArray(o.subagentDetails) ? o.subagentDetails.map(String) : []
  o.subagentToolUseDetails = kindsOf(o.subagentToolUseDetails, CALL_KINDS)
  o.subagentToolResultDetails = kindsOf(o.subagentToolResultDetails, TOOL_KINDS)
  o.tokens = strings(o.tokens)
  o.chat = o.chat && typeof o.chat === "object" && !Array.isArray(o.chat) ? o.chat : { chatId: 0, topicId: 0 }
  o.keys = o.keys && typeof o.keys === "object" && !Array.isArray(o.keys) ? o.keys as Record<string, KeyOverride> : {}
  o.enabled = o.enabled !== false
  o.proxy = proxyOf(o.proxy)
  o.debug = o.debug === true
  o.debugFile = typeof o.debugFile === "string" ? o.debugFile.trim() : ""
  o.debugFileMax = Number(o.debugFileMax) > 0 ? Number(o.debugFileMax) : 10
  o.debugFileKeep = Number(o.debugFileKeep) >= 1 ? Math.min(Math.floor(Number(o.debugFileKeep)), 100) : 5
  o.minInterval = ms(o.minInterval, 1000)
  o.globalInterval = ms(o.globalInterval, 33)
  o.titleChars = Number.isFinite(Number(o.titleChars)) && Number(o.titleChars) >= 0 ? Math.floor(Number(o.titleChars)) : 30
  o.translateModel = typeof o.translateModel === "string" ? o.translateModel.trim() : ""
  o.translateGuardModel = typeof o.translateGuardModel === "string" ? o.translateGuardModel.trim() : ""
  o.translatePrompt = typeof o.translatePrompt === "string" && o.translatePrompt.trim() ? o.translatePrompt.trim() : TRANSLATE_PROMPT
  o.translateTimeout = Number.isFinite(Number(o.translateTimeout)) && Number(o.translateTimeout) > 0 ? Number(o.translateTimeout) : 60
  return o
}

// usable: the stream is on, it has a bot to send with, and at least one of
// the two type filters would send something
export const usable = (o: Options): boolean =>
  o.enabled && o.tokens.length > 0 && (o.details.length > 0 || o.subagentDetails.length > 0)
