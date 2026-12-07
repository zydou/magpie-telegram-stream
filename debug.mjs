// debug.mjs — the debug trace, a packet capture rather than a story.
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

const sizes = new Map() // file -> bytes written (seeded from disk once)
const queues = new Map() // file -> the last append, so lines keep their order
const broken = new Set() // files that failed; their events are dropped

export function emit(cfg, type, data) {
  if (cfg?.debug !== true) return
  const file = typeof cfg.debugFile === "string" ? cfg.debugFile.trim() : ""
  if (!file || broken.has(file)) return
  const most = (Number(cfg.debugFileMax) > 0 ? Number(cfg.debugFileMax) : MOST_DEFAULT) * 1024 * 1024
  append(file, most, serialize({ ts: new Date().toISOString(), type, ...data }))
}

// trace: the shape telegram.mjs calls — null unless debug is on.
export function trace(cfg) {
  if (cfg?.debug !== true) return null
  return (type, data) => emit(cfg, type, data)
}

// flush: for tests — resolves once every queued append has settled.
export async function flush() {
  await Promise.all([...queues.values()])
}

function serialize(v) {
  try { return JSON.stringify(v) } catch { return JSON.stringify({ ts: new Date().toISOString(), type: "error", error: "unserializable event" }) }
}

function append(file, most, line) {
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
  const next = prev.then(() => fs.promises.appendFile(file, line + "\n")).catch((e) => {
    if (!broken.has(file)) {
      broken.add(file)
      try { console.warn(`[stream] debug file ${file} unwritable (${e?.message ?? e}); debug events are dropped`) } catch {}
    }
  })
  queues.set(file, next)
}