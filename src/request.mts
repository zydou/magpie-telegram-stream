// request.mts — reading a request in each API's own shape (ctx.protocol:
// chat, responses, anthropic, gemini): does it open a turn (the user typed
// something, rather than a tool result going back), what tool results does
// it carry, and is it one of the agent's own side calls that must not touch
// the stream at all.
import { dataImage, sniffImage } from "./media.mts"
import type { ImagePart } from "./types.mts"

type Body = Record<string, any>
const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object"

// tools: the request offers the model tools. Side calls an agent makes on
// its own (a title, a topic, a quota probe) usually offer none, and must
// neither open nor close a turn.
export function hasTools(body: unknown, protocol?: string): boolean {
  if (!isObj(body)) return false
  if (protocol === "gemini") {
    // tools: [{functionDeclarations: [...]}, {googleSearch: {}}]: a tool
    // object counts by what it holds, not by having any key at all — an
    // empty functionDeclarations is no tool
    const filled = (v: unknown): boolean => Array.isArray(v) ? v.length > 0 : v != null
    return Array.isArray(body.tools) && body.tools.some((t: unknown) => isObj(t) && Object.values(t).some(filled))
  }
  return Array.isArray(body.tools) && body.tools.length > 0
}

// opensTurn: the newest input is the user's own words, not a tool's result.
export function opensTurn(body: unknown, protocol?: string): boolean {
  if (!isObj(body)) return false
  switch (protocol) {
    case "responses": {
      if (typeof body.input === "string") return body.input.trim() !== ""
      if (!Array.isArray(body.input)) return false
      const last = body.input.at(-1)
      if (!isObj(last)) return false
      if (last.type != null && last.type !== "message") return false
      // Codex sends some blocks of its own as user messages (a subagent's
      // notification, the environment), and a compaction summary after one
      return last.role === "user" && !codexContext(last.content) && !holds(last.content, [CODEX_SUMMARY])
    }
    case "anthropic": {
      // the newest user message, not the last one: a client may append a
      // system message after it (captured: a system role last in messages)
      const last = lastUser(body)
      if (!isObj(last) || last.role !== "user") return false
      if (notificationOnly(body, protocol)) return false
      if (typeof last.content === "string") return true
      return Array.isArray(last.content) && !last.content.some((p: unknown) => isObj(p) && p.type === "tool_result")
    }
    case "gemini": {
      const last = Array.isArray(body.contents) ? body.contents.at(-1) : undefined
      if (!isObj(last) || (last.role != null && last.role !== "user")) return false
      return Array.isArray(last.parts) && !last.parts.some((p: unknown) => isObj(p) && p.functionResponse)
    }
    default: { // chat
      // the newest message, not the newest user message: a tool's answer is
      // a message of role "tool", so a request ending with one continues a
      // turn instead of opening one (the newest user message would always
      // be found and always say "user")
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const last = [...msgs].reverse().find((m: unknown) => isObj(m) && m.role !== "system" && m.role !== "developer")
      return isObj(last) && last.role === "user"
    }
  }
}

// Codex's own blocks, sent with role "user" (from the codex binary). Its
// first user message is always <environment_context>, the same for every
// conversation in a folder, a subagent's too.
const CODEX_CONTEXT = ["<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<INSTRUCTIONS>", "<subagent_notification>",
  "<turn_aborted>", "<user_shell_command>", "<skill>", "<model_switch>", "<personality_spec>", "<collaboration_mode>", "<apps_instructions>"]
const codexContext = (c: unknown): boolean => { const t = texts(c); return t.length > 0 && t.every((x) => CODEX_CONTEXT.some((p) => x.trimStart().startsWith(p))) }

// Compaction. When an agent runs out of context it asks the model for a
// summary, then goes on in a conversation that starts from that summary.
// Both requests were captured from the real claude 2.1.316 (the fixtures in
// fixtures/), which is why these look inside every text part rather than at
// the start of one:
//   Claude Code: the conversation's own messages and tools, and a last user
//     message whose text holds the summary instructions after a
//     "CRITICAL: Respond with TEXT ONLY…" preamble (merged into the last
//     tool_result's message when compaction is automatic). The binary carries
//     several wordings, picked by a server flag: CLAUDE_COMPACT. The reply is
//     plain text and end_turn, which reads like a finished turn. It then goes
//     on with a first user message that holds CLAUDE_CONTINUED, either as the
//     whole string or as one text part after <system-reminder> blocks.
//   Codex: local compaction sends no tools; remote compaction ends its input
//     with a compaction_trigger item. Either asks with CODEX_COMPACT. It goes
//     on with a compaction item in its input, or a user message holding
//     CODEX_SUMMARY. (From openai/codex's source; not captured.)
const CLAUDE_COMPACT = [
  "Your task is to create a detailed summary of the conversation so far",
  "Your task is to create a detailed summary of the RECENT portion of the conversation",
  "Your task is to create a detailed summary of this conversation",
  "Summarize the transcript inside <summary></summary> tags",
]
const CLAUDE_CONTINUED = "This session is being continued from a previous conversation"
const CODEX_COMPACT = ["You are performing a CONTEXT CHECKPOINT COMPACTION"]
const CODEX_SUMMARY = "Another language model started to solve this problem"

const texts = (c: unknown): string[] => typeof c === "string" ? [c]
  : Array.isArray(c) ? c.flatMap((p: unknown) => typeof p === "string" ? [p] : isObj(p) && typeof p.text === "string" && p.type !== "tool_result" ? [p.text] : [])
  : []
const holds = (c: unknown, needles: string[]): boolean => texts(c).some((t) => needles.some((n) => t.includes(n)))

// compacting: the request asks for the summary; it neither opens nor closes a turn
export function compacting(body: unknown, protocol?: string): boolean {
  if (!isObj(body)) return false
  if (protocol === "responses") {
    if (!Array.isArray(body.input)) return false
    const last = body.input.at(-1)
    if (isObj(last) && last.type === "compaction_trigger") return true
    const user = body.input.findLast((i: unknown) => isObj(i) && (i.type == null || i.type === "message") && i.role === "user")
    return !!user && holds(user.content, CODEX_COMPACT)
  }
  if (protocol === "gemini") return false
  const user = Array.isArray(body.messages) ? body.messages.findLast((m: unknown) => isObj(m) && m.role === "user") : undefined
  return !!user && holds(user.content, CLAUDE_COMPACT)
}

// continuedText: this text is a compaction summary, not the user's own
// words — a continued session's first message holds one, and it must not
// become the session's title.
export function continuedText(s: unknown): boolean {
  return typeof s === "string" && (s.includes(CLAUDE_CONTINUED) || s.includes(CODEX_SUMMARY))
}

// Claude Code 2.1.318+ keeps a one-line progress label for each running
// subagent (anthropics/claude-code#86879; off with
// CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES): about every 30 seconds it
// forks the subagent's transcript, tools and all, and asks with PROGRESS as
// the newest user text, folded into the last user message (beside its
// tool_result, or into the first message while the first tool runs). The
// reply is plain text and end_turn, which reads like the subagent's end
// (captured from the real claude 2.1.325, fixtures/claude-2.1.325). A
// server flag can pick a writer that is sent short notes instead, with no
// tools: hasTools already leaves that one out.
const PROGRESS = "Describe your most recent action in 3-5 words"

// progressSummary: the request asks for a subagent's progress label; it
// neither opens nor closes a turn, and leaves the subagent's own turn alone
export function progressSummary(body: unknown, protocol?: string): boolean {
  if (protocol !== "anthropic") return false
  const last = lastUser(body)
  if (!isObj(last) || last.role !== "user") return false
  const t = texts(last.content)
  return t.length > 0 && t.at(-1)!.trimStart().startsWith(PROGRESS)
}

// Claude Code's background agents. The Agent tool can return at once ("Async
// agent launched successfully"), and the Workflow tool always does ("Workflow
// launched in background"): LAUNCHED, by the tool that answers so. SendMessage
// to an agent that has stopped resumes it in the background: its result is
// JSON with "resumedAgentId" (RESUMED; left out when the call waits for the
// agent and its report comes back in the result instead). The main
// conversation may then end its turn while the agents work. When one stops,
// Claude Code resumes the main conversation with a user message that is only
// a notification (NOTIFICATION, wrapping a <task-notification>), not the
// user's words. Background Bash commands notify the same way but don't hold
// the turn: a dev server never stops.
const LAUNCHED: Record<string, string> = { Agent: "Async agent launched successfully", Task: "Async agent launched successfully", Workflow: "Workflow launched in background" }
const NOTIFICATION = "[SYSTEM NOTIFICATION - NOT USER INPUT]"
const RESUMED = /"resumedAgentId"\s*:\s*"([^"\\]+)"/
const AGENT_ID = /^agentId:\s*([\w-]+)/m
// A "completed" notification that says the agent will notify again (from the
// claude binary, both captured): it stopped with background work of its own
// still running, or messages sent to it came too late and it is being resumed
// with them. Either way the turn isn't over yet.
const INTERIM = [
  "This agent stopped with background work of its own still running",
  "The agent is being resumed with them and will notify again",
]

export interface Background {
  launched: string[]
  stopped: string[]
  interim: string[]
  agents: Record<string, string>
}

// background: the background agents the newest user message launched (the
// tool_use_id of each "launched" result of an Agent, Task or Workflow call,
// or "resumed" result of a SendMessage call, the previous reply made), the
// agent id each of those names (agents: tool_use_id -> agent id), and the id
// each notification that says a task has stopped names: its <tool-use-id>,
// or its <task-id> (the agent id) when it has none. A notification is left
// out while "running"; one whose <note> says the agent will notify again
// (INTERIM) goes in interim instead of stopped. The notification of an agent
// that resumed on its own carries only its <task-id>, and one resumed by
// SendMessage carries that call's tool-use id (both captured); a tool-use id
// names one run, so an older run's notification can't end a newer one. A
// notification that arrives while the main conversation is still working
// rides inside a tool_result (as captured), so tool results are read too.
// Ids, not counts: a retried request carries the same launch again, and the
// same agent may notify more than once.
export function background(body: unknown, protocol?: string): Background {
  const none: Background = { launched: [], stopped: [], interim: [], agents: {} }
  if (protocol !== "anthropic" || !isObj(body) || !Array.isArray(body.messages)) return none
  const i = body.messages.findLastIndex((m: unknown) => isObj(m) && m.role === "user")
  if (i < 0) return none
  const last = body.messages[i]
  const prev = body.messages[i - 1]
  const calls = new Map<string, string>(isObj(prev) && prev.role === "assistant" && Array.isArray(prev.content)
    ? prev.content.filter((p: unknown) => isObj(p) && p.type === "tool_use" && (Object.hasOwn(LAUNCHED, p.name) || p.name === "SendMessage")).map((p: Record<string, any>) => [p.id, p.name])
    : [])
  const launched: string[] = [], agents: Record<string, string> = {}
  for (const p of Array.isArray(last.content) ? last.content : []) {
    if (!isObj(p) || p.type !== "tool_result" || !calls.has(p.tool_use_id) || p.is_error) continue
    const t = texts(p.content), name = calls.get(p.tool_use_id)!
    const agent = name === "SendMessage" ? t.map((x) => x.match(RESUMED)?.[1]).find(Boolean)
      : t.some((x) => x.includes(LAUNCHED[name]!)) ? t.map((x) => x.match(AGENT_ID)?.[1]).find(Boolean) ?? "" : undefined
    if (agent === undefined) continue
    launched.push(p.tool_use_id)
    if (agent) agents[p.tool_use_id] = agent
  }
  const stopped: string[] = [], interim: string[] = []
  for (const t of [...texts(last.content), ...resultTexts(last.content)]) for (const m of t.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const status = m[1]!.match(/<status>\s*(\w+)\s*<\/status>/)?.[1]
    if (!status || status === "running") continue
    const id = m[1]!.match(/<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/)?.[1] ?? m[1]!.match(/<task-id>\s*([^<\s]+)\s*<\/task-id>/)?.[1]
    if (!id) continue
    // only the <note> says it's interim: <result> is the agent's own text,
    // unescaped, and may quote the same words
    const note = m[1]!.match(/<note>([\s\S]*?)<\/note>/)?.[1] ?? ""
    ;(INTERIM.some((s) => note.includes(s)) ? interim : stopped).push(id)
  }
  return { launched, stopped: [...new Set(stopped)], interim: [...new Set(interim)], agents }
}

// lastUser: the newest user-role message, wherever it sits. Not simply the
// last message: some clients (anthropic protocol) append a system message
// after it, and a tool result is a user message too.
const lastUser = (body: unknown): any => isObj(body) && Array.isArray(body.messages) ? body.messages.findLast((m: unknown) => isObj(m) && m.role === "user") : undefined
const resultTexts = (c: unknown): string[] => Array.isArray(c) ? c.flatMap((p: unknown) => isObj(p) && p.type === "tool_result" ? texts(p.content) : []) : []

// notificationOnly: the newest user message is Claude Code's notification
// that a background task stopped, with nothing the user typed. Other
// <system-reminder> blocks may ride along (a captured one carries
// <tools-used-before-summary> as a text part of its own).
const REMINDER_ONLY = /^\s*(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+$/
const isNotification = (x: string): boolean => x.includes(NOTIFICATION) || x.trimStart().startsWith("<task-notification>")
export function notificationOnly(body: unknown, protocol?: string): boolean {
  if (protocol !== "anthropic" || !isObj(body)) return false
  const last = lastUser(body)
  if (!isObj(last) || last.role !== "user") return false
  const t = texts(last.content)
  return t.some(isNotification) && resultTexts(last.content).length === 0 && t.every((x) => isNotification(x) || REMINDER_ONLY.test(x))
}

// newestUserText: the newest user message's own text, for a title or a
// prompt when the host gave no ctx.query. "" when there is none.
export function newestUserText(body: unknown): string {
  if (!isObj(body)) return ""
  const msgs = Array.isArray(body.messages) ? body.messages : []
  for (const m of [...msgs].reverse()) {
    if (!isObj(m) || m.role !== "user") continue
    const c = m.content
    const texts = typeof c === "string" ? [c]
      : Array.isArray(c) ? c.flatMap((p: unknown) => typeof p === "string" ? [p] : isObj(p) && p.type === "text" && typeof p.text === "string" ? [p.text] : [])
      : []
    const said = texts.find((t: string) => t.trim() && !t.trimStart().startsWith("<") && !t.includes("tool_result"))
    if (said) return said
  }
  return ""
}

// toolResults: the tool results this request carries — the answers to the
// previous reply's tool calls — in each API's shape. {name, text, images}
// each; the name comes from the matching call in the previous assistant
// message when the shape doesn't carry it (anthropic names the call by id).
// Images are anthropic-shaped content blocks (a Read of a file), base64.
export interface ToolResult { id: string; name: string; text: string; images: ImagePart[] }

export type ToolKind = "read" | "bash" | "edit" | "write" | "glob" | "grep" | "web" | "agent" | "skill" | "toolsearch" | "mcp" | "image" | "others"

// toolKind: the sub-option a tool call or result belongs to, by its tool's
// name — each agent names its tools its own way, so each kind holds a family
// of names. MCP tools are named mcp__server__tool (Claude Code) or
// extension__tool (Goose's extensions are MCP servers); an MCP Read is an
// MCP tool, not a Read, so MCP comes first. Anything else is "others";
// "image" is not a name — stream.mts matches it on the result's pictures
// instead.
export function toolKind(name: unknown): ToolKind {
  const n = String(name ?? "").trim().toLowerCase()
  if (n.startsWith("mcp") || n.includes("__")) return "mcp"
  if (n === "read" || n.startsWith("read") || n === "view_file" || n === "view_image") return "read"
  if (n === "bash" || n.startsWith("bash") || n === "shell" || n.startsWith("shell") ||
      n === "run_shell_command" || n === "run_terminal_cmd" || n === "run_command" ||
      n === "execute_command" || n === "exec_command" || n === "local_shell" || n === "terminal") return "bash"
  if (n === "edit" || n.startsWith("edit") || n === "multi_edit" || n === "multiedit" ||
      n.startsWith("str_replace") || n === "replace" || n.startsWith("replace_") ||
      n === "apply_patch" || n === "patch" || n === "notebookedit" || n === "notebook_edit") return "edit"
  if (n === "write" || n.startsWith("write") || n === "create_file" || n === "create_new_file" || n === "save_file") return "write"
  if (n === "glob" || n.startsWith("glob") || n === "list_files" || n === "list_dir" || n === "list_directory" || n === "ls") return "glob"
  if (n === "grep" || n.startsWith("grep") || n === "ripgrep" || n === "rg" ||
      n === "search_file_content" || n === "search_files" || n === "search_content" ||
      n === "search_codebase" || n === "codebase_search") return "grep"
  if (n === "webfetch" || n === "web_fetch" || n === "websearch" || n === "web_search" ||
      n === "google_web_search" || n === "fetch" || n === "fetch_url" || n === "browse" ||
      n.startsWith("browser")) return "web"
  if (n === "agent" || n.startsWith("agent") || n === "task" || n.startsWith("task") ||
      n === "workflow" || n === "sendmessage" || n === "send_message" || n === "spawn_agent") return "agent"
  if (n === "skill" || n.startsWith("skill_")) return "skill"
  if (n === "toolsearch" || n === "tool_search" || n === "search_tools") return "toolsearch"
  return "others"
}

export function toolResults(body: unknown, protocol?: string): ToolResult[] {
  if (!isObj(body)) return []
  const out: ToolResult[] = []
  switch (protocol) {
    case "responses": {
      if (!Array.isArray(body.input)) return []
      // only the trailing run of results: the history's older ones were
      // streamed when they came, and a retried request must not repeat them
      for (let i = body.input.length - 1; i >= 0; i--) {
        const it = body.input[i]
        if (!isObj(it)) break
        // an output item's words: `output` for a call's answer, `result`
        // for a program's; a tool_search_output holds tools, not words
        const raw = it.output !== undefined ? it.output : it.result
        if (!(typeof it.type === "string" && it.type.endsWith("_output") && raw !== undefined)) break
        const said = toolOutput(raw)
        out.push({ id: String(it.call_id ?? ""), name: String(it.name || callNameInInput(body.input, it.call_id)), text: said.text, images: said.images })
      }
      return out.reverse().filter((r) => r.text.trim() !== "" || r.images.length > 0)
    }
    case "gemini": {
      const last = Array.isArray(body.contents) ? body.contents.at(-1) : undefined
      const parts = isObj(last) && Array.isArray(last.parts) ? last.parts : []
      for (const p of parts) {
        if (!isObj(p) || !isObj(p.functionResponse)) continue
        const fr = p.functionResponse
        const said = geminiToolOutput(fr.response, fr.parts)
        out.push({ id: String(fr.id ?? ""), name: String(fr.name ?? ""), text: said.text, images: said.images })
      }
      return out.filter((r) => r.text.trim() !== "" || r.images.length > 0)
    }
    case "anthropic": {
      const last = lastUser(body)
      const parts = isObj(last) && Array.isArray(last.content) ? last.content : []
      for (const p of parts) if (isObj(p) && p.type === "tool_result") {
        const blocks = Array.isArray(p.content) ? p.content : []
        const own = typeof p.content === "string" ? p.content
          : blocks.filter((c: unknown) => isObj(c) && typeof c.text === "string").map((c: Record<string, any>) => c.text).join("\n")
        // ToolSearch loads a deferred tool by naming it in a tool_reference
        // block: the result's content carries no text of its own
        const refs = blocks.filter((c: unknown) => isObj(c) && c.type === "tool_reference" && typeof c.tool_name === "string")
          .map((c: Record<string, any>) => `Tool ${c.tool_name} is loaded and can be called now.`)
        const text = [own, ...refs].filter((s: string) => s.trim() !== "").join("\n")
        // a Read of an image answers with an image block, not text
        const images: ImagePart[] = blocks.flatMap((c: unknown) => {
          if (!isObj(c) || c.type !== "image" || !isObj(c.source)) return []
          const src = c.source as Record<string, any>
          if (src.type !== "base64" || typeof src.data !== "string" || typeof src.media_type !== "string") return []
          return [{ mediaType: src.media_type, data: src.data }]
        })
        out.push({ id: String(p.tool_use_id ?? ""), name: String(p.name ?? callNameById(prevAssistant(body), p.tool_use_id) ?? ""), text, images })
      }
      return out.filter((r) => r.text.trim() !== "" || r.images.length > 0)
    }
    default: { // chat
      const msgs = Array.isArray(body.messages) ? body.messages : []
      // only the trailing run of tool messages (see responses above)
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]
        if (!isObj(m) || m.role !== "tool") break
        const id = String(m.tool_call_id ?? "")
        const said = toolOutput(m.content)
        out.push({ id, name: String(m.name || chatCallName(msgs, id)), text: said.text, images: said.images })
      }
      return out.reverse().filter((r) => r.text.trim() !== "" || r.images.length > 0)
    }
  }
}

// toolOutput: a tool result's output, a string or a list of content parts
// (a Responses output list, a Chat tool message's parts some clients send):
// its words and its pictures. An image is a base64 data: URL, or a block
// with a base64 source; one named only by a file id or a remote URL has
// nothing to carry and is left out.
function toolOutput(raw: unknown): { text: string; images: ImagePart[] } {
  if (typeof raw === "string") return { text: raw, images: [] }
  if (!Array.isArray(raw)) return { text: stringify(raw), images: [] }
  const texts: string[] = []
  const images: ImagePart[] = []
  for (const p of raw) {
    if (!isObj(p)) continue
    if (typeof p.text === "string" && (p.type == null || p.type === "text" || p.type === "input_text" || p.type === "output_text")) texts.push(p.text)
    else if (p.type === "input_image") {
      const img = dataImage(p.image_url)
      if (img) images.push(img)
    } else if (p.type === "image_url") {
      const img = dataImage(isObj(p.image_url) ? p.image_url.url : p.image_url)
      if (img) images.push(img)
    } else if (p.type === "image" && isObj(p.source) && p.source.type === "base64" && typeof p.source.data === "string") {
      const data = p.source.data.replace(/\s+/g, "")
      if (data) images.push({ mediaType: String(p.source.media_type ?? p.source.mediaType ?? "") || sniffImage(data), data })
    }
  }
  return { text: texts.join("\n"), images }
}

// callNameInInput: the name of the call an output item answers, from the
// call item itself — a function_call_output's name is optional, and Codex
// usually leaves it out
function callNameInInput(input: unknown[], id: unknown): string {
  if (id == null || id === "") return ""
  for (const it of input) {
    if (!isObj(it) || typeof it.type !== "string" || !it.type.endsWith("_call")) continue
    if (String(it.call_id ?? it.id ?? "") !== String(id)) continue
    const name = typeof it.name === "string" ? it.name : ""
    if (!name) continue
    return typeof it.namespace === "string" && it.namespace ? `${it.namespace}__${name}` : name
  }
  return ""
}

// chatCallName: the function name a tool message answers, from the
// assistant message's tool_calls — a tool message names only the call id
function chatCallName(msgs: unknown[], id: string): string {
  if (!id) return ""
  for (const m of msgs) {
    if (!isObj(m) || m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue
    for (const c of m.tool_calls) {
      if (!isObj(c) || String(c.id ?? "") !== id || !isObj(c.function)) continue
      if (typeof c.function.name === "string") return c.function.name
    }
  }
  return ""
}

// geminiToolOutput: a functionResponse's words and pictures. Gemini CLI
// wraps what the tool said in {output} or {error}; anything else is the
// response object as JSON. The response's own parts may carry what a tool
// read (Gemini 3's multimodal function responses): inlineData pictures and
// text.
function geminiToolOutput(response: unknown, parts: unknown): { text: string; images: ImagePart[] } {
  let text = ""
  if (isObj(response)) {
    const keys = Object.keys(response)
    if (keys.length === 1 && keys[0] === "error") text = stringify(response.error)
    else if (keys.length === 1 && keys[0] === "output") text = stringify(response.output)
    else text = stringify(response)
  } else text = stringify(response)
  const images: ImagePart[] = []
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!isObj(p)) continue
    const inl = isObj(p.inlineData) ? p.inlineData : isObj(p.inline_data) ? p.inline_data : null
    if (inl && typeof inl.data === "string") {
      const data = inl.data.replace(/\s+/g, "")
      if (data) images.push({ mediaType: String(inl.mimeType ?? inl.mime_type ?? "") || sniffImage(data), data })
    } else if (typeof p.text === "string" && p.thought !== true && p.text.trim()) {
      text = text ? `${text}\n\n${p.text}` : p.text
    }
  }
  return { text, images }
}

const stringify = (v: unknown): string => typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v)
// prevAssistant: the assistant message before the newest user one — the
// reply whose tool calls the newest user message's tool results answer
const prevAssistant = (body: Body): any => {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const i = msgs.findLastIndex((m: unknown) => isObj(m) && m.role === "user")
  return i > 0 ? msgs[i - 1] : undefined
}
const callNameById = (msg: unknown, id: unknown): string => {
  if (!isObj(msg) || id == null) return ""
  const parts = Array.isArray(msg.content) ? msg.content : []
  return parts.find((p: unknown) => isObj(p) && p.id === id)?.name ?? ""
}