// debug.mjs — where a debug event goes, htb's shape: one JSON object a line,
// {"ts", "msg", …context}, timestamps UTC RFC 3339 with milliseconds.
//
// Events append to options.debugFile as JSONL, and only there — nothing goes
// to the host's stderr, so docker logs stay clean. The file is truncated to
// nothing once it passes 10 MiB (htb's cap), so a forgotten debug switch
// cannot fill a VPS disk; the newest slice is what stays. A relative path
// lands where the host runs, magpie's config folder beside settings.json.
// A file that cannot be written says so once on stderr — the only line this
// module ever sends there — and then stays quiet.
import fs from "node:fs"

const FILE_MOST = 10 * 1024 * 1024

const sizes = new Map() // file -> bytes written (seeded from disk once)
const queues = new Map() // file -> the last append, so lines keep their order
const broken = new Set() // files that failed; their events are dropped

export function emit(cfg, msg, data) {
  if (cfg?.debug !== true) return
  const file = typeof cfg.debugFile === "string" ? cfg.debugFile.trim() : ""
  if (!file || broken.has(file)) return
  append(file, serialize({ ts: new Date().toISOString(), msg, ...data }))
}

// trace: the shape telegram.mjs calls — null unless debug is on.
export function trace(cfg) {
  if (cfg?.debug !== true) return null
  return (msg, data) => emit(cfg, msg, data)
}

// flush: for tests — resolves once every queued append has settled.
export async function flush() {
  await Promise.all([...queues.values()])
}

function serialize(v) {
  try { return JSON.stringify(v) } catch { return JSON.stringify({ ts: new Date().toISOString(), msg: "error", error: "unserializable event" }) }
}

function append(file, line) {
  const bytes = Buffer.byteLength(line) + 1
  let size = sizes.get(file)
  if (size === undefined) {
    try { size = fs.statSync(file).size } catch { size = 0 }
  }
  if (size + bytes > FILE_MOST) {
    // htb's cap, htb's move: start the file over rather than rotate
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