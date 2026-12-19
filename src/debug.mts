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
// options.debugFile as JSONL. Once the file passes options.debugFileMax MiB
// (10 by default) it becomes `<file>.1`, older slices shift back, and the
// one past options.debugFileKeep files (5 by default, the current one
// included) is deleted, so a forgotten switch cannot fill a disk. A relative
// path lands where the host runs, magpie's config folder beside
// settings.json. Nothing goes to stderr except one warn when the file cannot
// be written.
import fs from "node:fs"
import path from "node:path"

const MOST_DEFAULT = 10 // MiB
const KEEP_DEFAULT = 5 // files, the current one included
const KEEP_MOST = 100 // a setting past this is nonsense, and the shift loops over it

export interface DebugConfig {
  debug?: boolean
  debugFile?: string
  debugFileMax?: number
  debugFileKeep?: number
}

const sizes = new Map<string, number>() // file -> bytes written (seeded from disk once)
const queues = new Map<string, Promise<void>>() // file -> the last append, so lines keep their order
const broken = new Set<string>() // files that failed; their events are dropped

export function emit(cfg: DebugConfig | null | undefined, type: string, data: Record<string, unknown>): void {
  if (cfg?.debug !== true) return
  const file = typeof cfg.debugFile === "string" ? cfg.debugFile.trim() : ""
  if (!file || broken.has(file)) return
  const most = (Number(cfg.debugFileMax) > 0 ? Number(cfg.debugFileMax) : MOST_DEFAULT) * 1024 * 1024
  const keep = keepOf(cfg.debugFileKeep)
  append(file, most, keep, serialize({ ts: new Date().toISOString(), type, ...data }))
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

// keepOf: how many files one log keeps, the current one included
function keepOf(v: unknown): number {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= 1 ? Math.min(n, KEEP_MOST) : KEEP_DEFAULT
}

function append(file: string, most: number, keep: number, line: string): void {
  const bytes = Buffer.byteLength(line) + 1
  let size = sizes.get(file)
  if (size === undefined) {
    try { size = fs.statSync(file).size } catch { size = 0 }
  }
  if (size > 0 && size + bytes > most) {
    rotate(file, keep)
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

// rotate: the current file becomes .1, the older slices shift one step back,
// and the one that would pass the keep limit is deleted. keep = 1 leaves the
// single file the plugin always had: there it restarts from empty.
function rotate(file: string, keep: number): void {
  if (keep <= 1) {
    try { fs.truncateSync(file, 0) } catch {}
    return
  }
  // a lowered keep drops the slices it no longer allows
  for (const old of backups(file)) if (suffix(old) >= keep) try { fs.unlinkSync(old) } catch {}
  for (let i = keep - 2; i >= 1; i--) {
    try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`) } catch {}
  }
  try { fs.renameSync(file, `${file}.1`) } catch {}
}

// backups: the rotated slices of one file, wherever they sit beside it
function backups(file: string): string[] {
  const dir = path.dirname(file)
  const base = path.basename(file)
  try {
    return fs.readdirSync(dir)
      .filter((n) => n.startsWith(`${base}.`) && /^\d+$/.test(n.slice(base.length + 1)))
      .map((n) => path.join(dir, n))
  } catch { return [] }
}

const suffix = (p: string): number => Number(p.slice(p.lastIndexOf(".") + 1))
