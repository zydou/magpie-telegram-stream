// footer.mts — the footer closing every message. htb's rules, ported:
// a line whose fields all render empty vanishes (its decoration with it); an
// empty field wrapped in literal 【】 loses the pair; a token placeholder with
// no count carries its leading label segment away with it (the label is the
// trailing run of non-space, non-separator characters before the placeholder,
// with the one separator glued to it); counts >= 1000 render as K with the .0
// dropped. Unknown fields render empty; dangling separators are trimmed.
import type { FooterTarget, Usage } from "./types.mts"

const TOKEN_FIELDS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens", "thoughts_tokens"]
const SEP_CHARS = [",", "，", "/", "·", "•"]

function fmt_token(v: number | undefined): string {
  if (!v) return ""
  if (v >= 1000) return `${(v / 1000).toFixed(1)}K`.replace(/\.0K$/, "K")
  return String(v)
}

function count(usage: Usage | undefined, k: string): number | undefined {
  if (!usage) return undefined
  if (typeof (usage as { get?: (k: string) => number | undefined }).get === "function") return (usage as { get(k: string): number | undefined }).get(k)
  return (usage as Record<string, number | undefined>)[k]
}

// fields: the values one message's footer may name.
export function fields(o: { status?: string; key_name?: string }, target: Partial<FooterTarget>, usage?: Usage): Record<string, string> {
  const f: Record<string, string> = {
    status: o.status ?? "",
    key_name: o.key_name ?? "",
    folder: target.folder || target.session || "",
    session: target.session ?? "",
    cwd: target.cwd ?? "",
    title: target.title ?? "",
    model: target.model ?? "",
  }
  for (const k of TOKEN_FIELDS) f[k] = fmt_token(count(usage, k))
  return f
}

const has_token_field = (line: string): boolean => TOKEN_FIELDS.some((k) => line.includes(`{${k}}`))

// one {field} → value, unknown names to empty
function fill(line: string, f: Record<string, string>): string {
  return line.replace(/\{(\w+)\}/g, (_, name: string) => f[name] ?? "")
}

// cut a dropped token's label and its separator off the literal run before it
function drop_token_label(lit: string): string {
  const cut = [...lit].reverse().findIndex((c) => c === " " || SEP_CHARS.includes(c))
  return cut < 0 ? "" : lit.slice(0, lit.length - cut - 1)
}

function render_token_line(line: string, f: Record<string, string>): string {
  // [lit, {tok}, lit, {tok}, …] — tokens are known names, other braces literal
  const parts = line.split(/(\{\w+\})/g)
  let out = ""
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i]!.match(/^\{(\w+)\}$/)
    if (!m) {
      out += fill(parts[i]!, f)
      continue
    }
    const value = f[m[1]!] ?? ""
    const lit = i > 0 ? parts[i - 1]! : ""
    if (!value && lit) {
      // the token vanishes, and takes its label segment with it: re-render
      // the literal without it
      const label = drop_token_label(lit)
      out = out.slice(0, out.length - fill(lit, f).length) + fill(label, f)
    } else {
      out += value
    }
  }
  return out
}

export function render(o: { footerFormat?: string; status?: string; key_name?: string }, target: Partial<FooterTarget>, usage?: Usage): string {
  const f = fields(o, target, usage)
  const lines: string[] = []
  for (const raw of String(o.footerFormat ?? "").split("\n")) {
    // a line whose every field renders empty vanishes, its decoration with
    // it — 📝{title} with no title is no line at all. A line of literal text
    // alone (no fields) is the user's own and stays.
    const names = raw.match(/\{\w+\}/g)
    if (names && names.every((n) => !f[n.slice(1, -1)])) continue
    const line = clean(raw, f)
    if (!line) continue
    // a line holding nothing but {status} (its 【】 title went empty) would
    // just repeat the body's own icon: it vanishes with the title
    if (raw.includes("{status}") && !clean(raw.replaceAll("{status}", ""), f)) continue
    lines.push(line)
  }
  return lines.join("\n")
}

// one line: fill, drop empty 【】 pairs, collapse runs of whitespace, trim
// dangling separators — "" when nothing is left
function clean(raw: string, f: Record<string, string>): string {
  const line = has_token_field(raw) ? render_token_line(raw, f) : fill(raw, f)
  const clean = line.replaceAll("【】", "")
  const collapsed = clean.split(/\s+/).filter(Boolean).join(" ")
  return collapsed.replace(/^[\s·•,，/]+|[\s·•,，/]+$/g, "")
}
