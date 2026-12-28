// types.mts — the plugin's own structures. Protocol JSON (a request's body,
// a reply) stays `unknown` at the boundary: four APIs with their own shapes,
// narrowed where each field is read. These types describe what the plugin
// itself builds and passes around.

export type Protocol = "chat" | "responses" | "anthropic" | "gemini"

export interface HookKey { id?: string; name?: string }

export interface HookContext {
  protocol?: Protocol | string
  model?: string
  stream?: boolean
  path?: string
  origin?: string
  key?: HookKey
  agent?: string
  caller?: { agent?: string; name?: string; via?: string }
  session?: string
  cwd?: string
  query?: string
  kind?: string
  options?: unknown
  state?: { stream?: { turn?: Turn; text?: boolean } } & Record<string, unknown>
  success?: boolean
  signal?: AbortSignal
}

// where a message goes: a numeric id or an @username, and a forum topic
// (0 = no thread; topic 1, the General topic, is normalized to 0)
export interface Target { chatId: number | string; topicId: number }

export interface KeyOverride { chat?: unknown; tokens?: unknown }

// the plugin's settings, after normalize() — every field has a value
export interface Options {
  enabled: boolean
  debug: boolean
  debugFile: string
  debugFileMax: number
  debugFileKeep: number
  server: string
  // this plugin's own outbound proxy: "" = the gateway's proxy / direct,
// "direct" = always direct, ignoring the gateway's; an http(s) or
// socks4/socks5 URL, credentials embedded if any
  proxy: string
  chat: unknown
  tokens: string[]
  keys: Record<string, KeyOverride>
  details: string[]
  // which kinds of tool calls and results are streamed while "tool_use" /
  // "tool_result" is on: read, bash, edit, write, glob, grep, web, agent,
  // skill, toolsearch, mcp, others (a result carrying pictures also matches
  // image)
  toolUseDetails: string[]
  toolResultDetails: string[]
  subagentDetails: string[]
  // the same of a subagent's own stream
  subagentToolUseDetails: string[]
  subagentToolResultDetails: string[]
  minInterval: number
  globalInterval: number
  footerFormat: string
  // the characters of the newest prompt the footer's {title} shows; 0 = no title
  titleChars: number
  // the gateway model that turns English thinking and reply text into
  // Simplified Chinese before it goes out; "" = send the text as it is
  translateModel: string
  // the trusted decision model (System One) asked before the translation
  // whether the text holds secrets or sensitive information; "" = no check
  translateGuardModel: string
  // the system message that asks for the translation; "" = the built-in one
  translatePrompt: string
  // the longest a translation may take, in seconds; one value for every block
  translateTimeout: number
  // set per message by the sender; a user may also set them
  status?: string
  key_name?: string
}

export type DetailKind = "prompt" | "thinking" | "text" | "tool_use" | "tool_result" | "error" | "truncated" | "turn_done"

// token counts: an object of counts, or a get() lookup (the footer takes both)
export type Usage = Record<string, number | undefined> | { get(k: string): number | undefined }

// what the footer names about a message beyond its status and usage
export interface FooterTarget {
  session: string
  title: string
  model: string
  folder: string
  cwd?: string
  sub?: boolean
}

// one open conversation, keyed by its base (session, subagent bucket)
export interface Turn {
  base: string
  start: number
  seen: number
  sent: Set<string> // tool results already streamed in this turn
  prompt?: string // the user's question already streamed
}

// a message the Bot API accepted: its id, its last piece's body, and the
// token that sent it (an edit must use the same bot)
// Live: a message that is out and may still be rewritten — what it shows
// now, the footer it carries and the bot that sent it. Edits queue on
// `chain`, so the ✅ flip and a translation landing after it compose.
export interface Live { id: number; token: string; body: string; footer: string; chain: Promise<unknown> }

// SentMessage: a message the turn-end flips, and the live record it flips
export interface SentMessage { live: Live }

export interface SendResult { ok: boolean; status?: number; id?: number; error?: string }

export interface BotConfig {
  token: string
  server: string
  proxy?: string
  debug?: boolean
  debugFile?: string
  debugFileMax?: number
}

// an image a tool returned (Claude Code's Read of a screenshot, an MCP tool's
// picture): base64 as the API carried it, and its media type
export interface ImagePart { mediaType: string; data: string }

// an image embedded in a rich message: the text references it as
// tg://photo?id=<id> (or tg://document?id=<id>), and the id names the
// attach:// part uploaded with the message
export interface MediaPart {
  id: string
  kind: "photo" | "document"
  mediaType: string
  data: string // base64
}

export interface Bot {
  send(cfg: BotConfig, to: Target, body: string, footer: string, media?: MediaPart[]): Promise<SendResult>
  edit(cfg: BotConfig, to: Target, messageId: number, body: string, footer: string): Promise<boolean>
}

// what one send needs from the request context: the key that pays for the
// tokens, and the footer's own facts
export interface SendContext {
  key?: HookKey
  target: FooterTarget
  usage: Usage
}
