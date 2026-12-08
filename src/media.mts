// media.mts — images as the APIs carry them inline: a base64 data: URL, or
// bare base64 whose type is sniffed from its head. Shared by the request
// side (a tool result's pictures: a Responses output list, a Gemini
// functionResponse part) and the reply side (a picture a model made).
import type { ImagePart } from "./types.mts"

// dataImage reads an image carried as a base64 data: URL, the only form
// that embeds without a fetch; any other URL is left out.
export function dataImage(url: unknown): ImagePart | null {
  if (typeof url !== "string" || !url.startsWith("data:")) return null
  const comma = url.indexOf(",")
  if (comma < 0) return null
  const meta = url.slice(5, comma)
  if (!meta.includes("base64")) return null
  const mediaType = meta.split(";")[0] ?? ""
  if (!mediaType.startsWith("image/")) return null
  const data = url.slice(comma + 1).replace(/\s+/g, "")
  return data ? { mediaType, data } : null
}

// sniffImage names an image by its base64 head, for one whose carrier
// doesn't say (an image_generation_call usually has no output_format)
export function sniffImage(data: string): string {
  const head = data.slice(0, 12)
  if (head.startsWith("iVBORw0KGgo")) return "image/png"
  if (head.startsWith("/9j/")) return "image/jpeg"
  if (head.startsWith("R0lGOD")) return "image/gif"
  if (head.startsWith("UklGR")) return "image/webp"
  return "image/png"
}
