// reply.mts — reading a reply in each API's own shape: its content blocks
// (one message each), its token counts, whether it ends the turn or asks
// for a tool, whether it was cut off, and why it failed.
//
// A reply may carry pictures: Gemini's inlineData parts, a Chat model's
// image_url parts (a data: URL, where OpenRouter and AIHubMix put them),
// Responses' image_generation_call items. They are blocks of their own,
// like text — stream.mts sends each run as one rich message with the
// pictures embedded.
import { dataImage, sniffImage } from "./media.mts"
import type { ImagePart } from "./types.mts"

type Body = Record<string, any>
const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object"

export type BlockKind = "thinking" | "text" | "tool_use" | "image"
export interface ReplyBlock { kind: BlockKind; text?: string; name?: string; input?: unknown; images?: ImagePart[] }

// put appends b, folding a run of images into the one block they share: a
// reply's several pictures ride one message, with text still between them
// splitting the run.
function put(out: ReplyBlock[], b: ReplyBlock | null): void {
  if (!b) return
  if (b.kind === "image") {
    const last = out.at(-1)
    if (last && last.kind === "image") { last.images!.push(...b.images!); return }
  }
  out.push(b)
}

// imageFormat: an image_generation_call's output_format as a media type
function imageFormat(f: unknown): string {
  switch (typeof f === "string" ? f.toLowerCase() : "") {
    case "png": return "image/png"
    case "jpeg": case "jpg": return "image/jpeg"
    case "webp": return "image/webp"
    case "gif": return "image/gif"
    default: return ""
  }
}

// blocks: the reply's content blocks, in the reply's own API shape (the same
// reply the client got, streamed replies assembled by magpie). Each block is
// its own event; tool_use carries its arguments whole; an image block carries
// pictures as base64, grouped in the order the reply gives them.
export function blocks(reply: unknown, protocol?: string): ReplyBlock[] {
  if (!isObj(reply)) return []
  const out: ReplyBlock[] = []
  switch (protocol) {
    case "anthropic": {
      if (reply.type === "error") return []
      const parts = Array.isArray(reply.content) ? reply.content : []
      for (const p of parts) {
        if (!isObj(p)) continue
        if (p.type === "thinking") put(out, { kind: "thinking", text: String(p.thinking ?? "") })
        else if (p.type === "text") put(out, { kind: "text", text: String(p.text ?? "") })
        else if (p.type === "tool_use") put(out, { kind: "tool_use", name: String(p.name ?? ""), input: p.input })
      }
      return out
    }
    case "gemini": {
      const c = Array.isArray(reply.candidates) ? reply.candidates[0] : undefined
      const parts = c?.content && Array.isArray(c.content.parts) ? c.content.parts : []
      for (const p of parts) {
        if (!isObj(p)) continue
        const inl = isObj(p.inlineData) ? p.inlineData : isObj(p.inline_data) ? p.inline_data : null
        if (p.functionCall) {
          put(out, { kind: "tool_use", name: String(p.functionCall.name ?? ""), input: p.functionCall.args })
        } else if (inl) {
          // a picture the model made; a thought picture is the model's own
          // working, as its thought text is
          if (p.thought === true) continue
          const data = typeof inl.data === "string" ? inl.data.replace(/\s+/g, "") : ""
          if (!data) continue
          put(out, { kind: "image", images: [{ mediaType: String(inl.mimeType ?? inl.mime_type ?? "") || sniffImage(data), data }] })
        } else if (typeof p.text === "string") {
          put(out, p.thought === true ? { kind: "thinking", text: p.text } : { kind: "text", text: p.text })
        }
      }
      return out
    }
    case "responses": {
      const items = Array.isArray(reply.output) ? reply.output : []
      for (const i of items) {
        if (!isObj(i)) continue
        if (i.type === "image_generation_call") {
          const data = typeof i.result === "string" ? i.result.replace(/\s+/g, "") : ""
          if (data) put(out, { kind: "image", images: [{ mediaType: imageFormat(i.output_format) || sniffImage(data), data }] })
        } else if (i.type === "message" && Array.isArray(i.content)) {
          // a refusal is the model's words too (output_text or refusal part)
          put(out, { kind: "text", text: i.content.map((c: unknown) => isObj(c) && typeof c.text === "string" ? c.text
            : isObj(c) && c.type === "refusal" && typeof c.refusal === "string" ? c.refusal : "").join("\n") })
        } else if (i.type === "reasoning") {
          put(out, { kind: "thinking", text: (Array.isArray(i.summary) ? i.summary : []).map((s: unknown) => isObj(s) && typeof s.text === "string" ? s.text : "").join("\n") })
        } else if (typeof i.type === "string" && i.type.endsWith("_call") && i.name) {
          put(out, { kind: "tool_use", name: i.name, input: safeJson(i.arguments ?? i.input) })
        }
      }
      return out
    }
    default: { // chat
      const choice = Array.isArray(reply.choices) ? reply.choices[0] : undefined
      const m = choice?.message
      if (!isObj(m)) return []
      const refusals = new Set<string>()
      if (typeof m.content === "string" && m.content) {
        put(out, { kind: "text", text: m.content })
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (!isObj(p)) continue
          if (typeof p.text === "string") put(out, { kind: "text", text: p.text })
          else if (p.type === "refusal" && typeof p.refusal === "string" && p.refusal) {
            put(out, { kind: "text", text: p.refusal })
            refusals.add(p.refusal)
          } else if (p.type === "image_url") {
            const img = dataImage(isObj(p.image_url) ? p.image_url.url : undefined)
            if (img) put(out, { kind: "image", images: [img] })
          }
        }
      }
      // the message names the refusal beside the content, or in place of it
      if (typeof m.refusal === "string" && m.refusal && !refusals.has(m.refusal)) put(out, { kind: "text", text: m.refusal })
      // OpenRouter and AIHubMix put the pictures beside the content: an
      // images list of image_url parts, or multi_mod_content inline_data
      if (Array.isArray(m.images))
        for (const im of m.images) {
          if (!isObj(im)) continue
          const img = dataImage(isObj(im.image_url) ? im.image_url.url : im.url)
          if (img) put(out, { kind: "image", images: [img] })
        }
      if (Array.isArray(m.multi_mod_content))
        for (const p of m.multi_mod_content) {
          const inl = isObj(p) && (isObj(p.inline_data) ? p.inline_data : isObj(p.inlineData) ? p.inlineData : null)
          if (!inl || typeof inl.data !== "string") continue
          const data = inl.data.replace(/\s+/g, "")
          if (data) put(out, { kind: "image", images: [{ mediaType: String(inl.mime_type ?? inl.mimeType ?? "") || sniffImage(data), data }] })
        }
      if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) if (isObj(c) && c.function)
        put(out, { kind: "tool_use", name: String(c.function.name ?? ""), input: safeJson(c.function.arguments) })
      return out
    }
  }
}

const safeJson = (v: unknown): unknown => {
  if (v && typeof v === "object") return v
  if (typeof v === "string") { try { return JSON.parse(v) } catch { return v } }
  return {}
}

// usageOf: the reply's token counts, in each API's shape. Gemini carries
// them in usageMetadata, the others in usage.
export function usageOf(reply: unknown, protocol?: string): Record<string, number | undefined> {
  if (!isObj(reply)) return {}
  if (protocol === "gemini") {
    const u = isObj(reply.usageMetadata) ? reply.usageMetadata as Record<string, any> : {}
    return {
      input_tokens: u.promptTokenCount,
      output_tokens: u.candidatesTokenCount,
      cache_read_input_tokens: u.cachedContentTokenCount,
      thoughtsTokenCount: u.thoughtsTokenCount,
    }
  }
  const u = isObj(reply.usage) ? reply.usage as Record<string, any> : {}
  if (protocol === "anthropic" || protocol === "responses") return u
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
      // a call the client still has to run holds the turn; an image one ran
      // server-side and its result is already in the reply
      if (reply.output.some((i: unknown) => isObj(i) && typeof i.type === "string" && i.type.endsWith("_call") && i.type !== "image_generation_call")) return { done: false, text: "" }
      const text = reply.output
        .filter((i: unknown) => isObj(i) && i.type === "message" && Array.isArray(i.content))
        .flatMap((i: Record<string, any>) => i.content.filter((c: unknown) => isObj(c) && typeof c.text === "string" && c.type !== "reasoning").map((c: Record<string, any>) => c.text))
        .join("\n")
      return { done: true, text }
    }
    case "anthropic": {
      if (reply.type === "error") return { done: false, text: "" }
      // a refusal is a terminal answer: Claude declined, it asks for nothing
      // more (a tool call, a paused turn and a cut-off reply are not)
      if (reply.stop_reason != null && !["end_turn", "stop_sequence", "refusal"].includes(reply.stop_reason)) return { done: false, text: "" }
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
    // Anthropic's guide says a context-window stop is a truncated reply
    case "anthropic": return reply.stop_reason === "max_tokens" || reply.stop_reason === "model_context_window_exceeded"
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
