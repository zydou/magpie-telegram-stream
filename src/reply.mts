// reply.mts — reading a reply in each API's own shape: its content blocks
// (one message each), its token counts, whether it ends the turn or asks
// for a tool, whether it was cut off, and why it failed.

type Body = Record<string, any>
const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object"

export type BlockKind = "thinking" | "text" | "tool_use"
export interface ReplyBlock { kind: BlockKind; text?: string; name?: string; input?: unknown }

// blocks: the reply's content blocks, in the reply's own API shape (the same
// reply the client got, streamed replies assembled by magpie). Each block is
// its own event; tool_use carries its arguments whole.
export function blocks(reply: unknown, protocol?: string): ReplyBlock[] {
  if (!isObj(reply)) return []
  switch (protocol) {
    case "anthropic": {
      if (reply.type === "error") return []
      const parts = Array.isArray(reply.content) ? reply.content : []
      return parts.filter((p: unknown) => isObj(p) && ["thinking", "text", "tool_use"].includes(p.type))
        .map((p: Body): ReplyBlock => p.type === "thinking" ? { kind: "thinking", text: String(p.thinking ?? "") }
          : p.type === "text" ? { kind: "text", text: String(p.text ?? "") }
          : { kind: "tool_use", name: String(p.name ?? ""), input: p.input })
    }
    case "gemini": {
      const c = Array.isArray(reply.candidates) ? reply.candidates[0] : undefined
      const parts = c?.content && Array.isArray(c.content.parts) ? c.content.parts : []
      return parts.map((p: unknown): ReplyBlock | null => {
        if (!isObj(p)) return null
        if (p.functionCall) return { kind: "tool_use", name: String(p.functionCall.name ?? ""), input: p.functionCall.args }
        if (typeof p.text !== "string") return null
        return p.thought !== true ? { kind: "text", text: p.text } : { kind: "thinking", text: p.text }
      }).filter((b: ReplyBlock | null): b is ReplyBlock => b !== null)
    }
    case "responses": {
      const out = Array.isArray(reply.output) ? reply.output : []
      return out.map((i: unknown): ReplyBlock | null => {
        if (!isObj(i)) return null
        if (i.type === "message" && Array.isArray(i.content))
          return { kind: "text", text: i.content.filter((c: unknown) => isObj(c) && typeof c.text === "string").map((c: Record<string, any>) => c.text).join("\n") }
        if (i.type === "reasoning")
          return { kind: "thinking", text: (Array.isArray(i.summary) ? i.summary : []).map((s: unknown) => isObj(s) && typeof s.text === "string" ? s.text : "").join("\n") }
        if (typeof i.type === "string" && i.type.endsWith("_call") && i.name)
          return { kind: "tool_use", name: i.name, input: safeJson(i.arguments ?? i.input) }
        return null
      }).filter((b: ReplyBlock | null): b is ReplyBlock => b !== null)
    }
    default: { // chat
      const choice = Array.isArray(reply.choices) ? reply.choices[0] : undefined
      const m = choice?.message
      if (!isObj(m)) return []
      const out: ReplyBlock[] = []
      if (typeof m.content === "string" && m.content) out.push({ kind: "text", text: m.content })
      else if (Array.isArray(m.content)) for (const p of m.content) if (isObj(p) && typeof p.text === "string") out.push({ kind: "text", text: p.text })
      if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) if (isObj(c) && c.function)
        out.push({ kind: "tool_use", name: String(c.function.name ?? ""), input: safeJson(c.function.arguments) })
      return out
    }
  }
}

const safeJson = (v: unknown): unknown => {
  if (v && typeof v === "object") return v
  if (typeof v === "string") { try { return JSON.parse(v) } catch { return v } }
  return {}
}

// usageOf: the reply's token counts, in each API's shape.
export function usageOf(reply: unknown, protocol?: string): Record<string, number | undefined> {
  const u = isObj(reply) && isObj(reply.usage) ? reply.usage as Record<string, any> : {}
  if (protocol === "anthropic" || protocol === "responses") return u
  if (protocol === "gemini") {
    return { input_tokens: u.promptTokenCount, output_tokens: u.candidatesTokenCount, thoughtsTokenCount: u.thoughtsTokenCount }
  }
  // chat: prompt_tokens / completion_tokens, details may hold the cache
  const d = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {}
  return { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, cache_read_input_tokens: d.cached_tokens }
}

export interface Ending { done: boolean; text: string }

// ending: what a reply says about the turn.
//   { done: true, text }   the model answered and asks for nothing more
//   { done: false }        it asked for a tool, was cut short, or can't be read
export function ending(reply: unknown, protocol?: string): Ending {
  if (!isObj(reply) || reply.error) return { done: false, text: "" }
  switch (protocol) {
    case "responses": {
      if (reply.status != null && reply.status !== "completed") return { done: false, text: "" }
      if (!Array.isArray(reply.output)) return { done: false, text: "" }
      if (reply.output.some((i: unknown) => isObj(i) && typeof i.type === "string" && i.type.endsWith("_call"))) return { done: false, text: "" }
      const text = reply.output
        .filter((i: unknown) => isObj(i) && i.type === "message" && Array.isArray(i.content))
        .flatMap((i: Record<string, any>) => i.content.filter((c: unknown) => isObj(c) && typeof c.text === "string" && c.type !== "reasoning").map((c: Record<string, any>) => c.text))
        .join("\n")
      return { done: true, text }
    }
    case "anthropic": {
      if (reply.type === "error") return { done: false, text: "" }
      if (reply.stop_reason != null && !["end_turn", "stop_sequence"].includes(reply.stop_reason)) return { done: false, text: "" }
      const parts = Array.isArray(reply.content) ? reply.content : []
      if (parts.some((p: unknown) => isObj(p) && (p.type === "tool_use" || p.type === "server_tool_use"))) return { done: false, text: "" }
      return { done: true, text: parts.filter((p: unknown) => isObj(p) && p.type === "text").map((p: Record<string, any>) => p.text).join("\n") }
    }
    case "gemini": {
      const c = Array.isArray(reply.candidates) ? reply.candidates[0] : undefined
      if (!isObj(c)) return { done: false, text: "" }
      if (c.finishReason != null && c.finishReason !== "STOP") return { done: false, text: "" }
      const parts = Array.isArray(c.content?.parts) ? c.content.parts : []
      if (parts.some((p: unknown) => isObj(p) && p.functionCall)) return { done: false, text: "" }
      return { done: true, text: parts.filter((p: unknown) => isObj(p) && typeof p.text === "string" && p.thought !== true).map((p: Record<string, any>) => p.text).join("\n") }
    }
    default: { // chat
      const choice = Array.isArray(reply.choices) ? reply.choices[0] : undefined
      if (!isObj(choice)) return { done: false, text: "" }
      if (choice.finish_reason != null && choice.finish_reason !== "stop") return { done: false, text: "" }
      const m = isObj(choice.message) ? choice.message : {}
      if ((Array.isArray(m.tool_calls) && m.tool_calls.length > 0) || m.function_call) return { done: false, text: "" }
      return { done: true, text: typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p?.text ?? "").join("") : "" }
    }
  }
}

// truncated: the reply stopped because it ran out of room, not because it
// finished — the client shows a cut-off answer and the stream should say so.
export function truncated(reply: unknown, protocol?: string): boolean {
  if (!isObj(reply)) return false
  switch (protocol) {
    case "anthropic": return reply.stop_reason === "max_tokens"
    case "chat": {
      const c = Array.isArray(reply.choices) ? reply.choices[0] : undefined
      return c?.finish_reason === "length"
    }
    case "responses": return reply.status === "incomplete" && reply.incomplete_details?.reason === "max_output_tokens"
    case "gemini": {
      const c = Array.isArray(reply.candidates) ? reply.candidates[0] : undefined
      return c?.finishReason === "MAX_TOKENS"
    }
    default: return false
  }
}

// errorText: what a failed reply says went wrong, in each API's shape.
export function errorText(reply: unknown, protocol?: string): string {
  if (!isObj(reply)) return ""
  const pick = (v: unknown): string => typeof v === "string" ? v : isObj(v) && typeof v.message === "string" ? v.message : ""
  if (protocol === "anthropic" || protocol === "chat") return pick(reply.error)
  if (protocol === "responses") return pick(reply.error) || pick(reply.incomplete_details?.reason)
  const c = Array.isArray(reply.candidates) ? reply.candidates[0] : undefined
  return pick(c?.finishReason) || pick(reply.error)
}