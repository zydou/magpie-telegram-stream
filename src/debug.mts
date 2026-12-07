// debug.mts — the debug trace, a packet capture rather than a story.
//
// One JSON object a line: {"ts", "type", …}. `type` is what the line is —
//
//   "hook"      something a gateway hook was handed: {hook, ctx, body}
//   "call"      a Telegram Bot API call going out: {method, params}
//   "reply"     Telegram's answer to one: {method, status, body}
//   "skip"      the plugin decided to send nothing: {where, why}
//   "error"     an exception a hook swallowed: {where, error}
//
// The bodies, contexts and params are embedded as they came — nothing is
// summarized or renamed — so a reader sees exactly what the plugin saw and
// sent, and retries show up as repeated call/reply pairs. Events append to
// options.debugFile as JSONL; the file restarts from empty once it passes
// options.debugFileMax MiB (10 by default), so a forgotten switch cannot
// fill a disk. A relative path lands where the host runs, magpie's config
// folder beside settings.json. Nothing goes to stderr except one warn when
// the file cannot be written.
import fs from "node:fs"

const MOST_DEFAULT = 10 // MiB

export interface DebugConfig {
  debug?: boolean
  debugFile?: string
  debugFileMax?: number
}

const sizes = new Map<string, number>() // file -> bytes written (seeded from disk once)
const queues = new Map<string, Promise<void>>() // file -> the last append, so lines keep their order
const broken = new Set<string>() // files that failed; their events are dropped

export function emit(cfg: DebugConfig | null | undefined, type: string, data: Record<string, unknown>): void {
  if (cfg?.debug !== true) return
  const file = typeof cfg.debugFile === "string" ? cfg.debugFile.trim() : ""
  if (!file || broken.has(file)) return
  const most = (Number(cfg.debugFileMax) > 0 ? Number(cfg.debugFileMax) : MOST_DEFAULT) * 1024 * 1024
  append(file, most, serialize({ ts: new Date().toISOString(), type, ...data }))
}

// trace: the shape telegram.mts calls — null unless debug is on.
export function trace(cfg: DebugConfig | null | undefined): ((type: string, data: Record<string, unknown>) => void) | null {
  if (cfg?.debug !== true) return null
  return (type, data) => emit(cfg, type, data)
}

// flush: for tests — resolves once every queued append has settled.
export async function flush(): Promise<void> {
  await Promise.all([...queues.values()])
}

function serialize(v: unknown): string {
  try { return JSON.stringify(v) } catch { return JSON.stringify({ ts: new Date().toISOString(), type: "error", error: "unserializable event" }) }
}

function append(file: string, most: number, line: string): void {
  const bytes = Buffer.byteLength(line) + 1
  let size = sizes.get(file)
  if (size === undefined) {
    try { size = fs.statSync(file).size } catch { size = 0 }
  }
  if (size + bytes > most) {
    // start the file over rather than rotate: the newest slice is what stays
    try { fs.truncateSync(file, 0) } catch {}
    size = 0
  }
  sizes.set(file, size + bytes)
  const prev = queues.get(file) ?? Promise.resolve()
  const next = prev.then(() => fs.promises.appendFile(file, line + "\n")).catch((e: unknown) => {
    if (!broken.has(file)) {
      broken.add(file)
      try { console.warn(`[stream] debug file ${file} unwritable (${(e as Error)?.message ?? e}); debug events are dropped`) } catch {}
    }
  })
  queues.set(file, next)
}