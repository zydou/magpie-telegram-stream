// hooks.mts — the gateway entry magpie loads (package.json magpie.hooks).
// It owns the one live stream; the hook functions are thin adapters, so the
// host never sees a throw and the test helpers speak to the same instance.
import { edit, photo, send } from "./telegram.mts"
import { createStream } from "./stream.mts"
import type { HookContext } from "./types.mts"

const stream = createStream({ bot: { send, photo, edit } })

export function onRequest(rawBody: unknown, ctx?: HookContext): undefined {
  return stream.request(rawBody, ctx)
}

export function onResponse(rawReply: unknown, ctx?: HookContext): undefined {
  return stream.response(rawReply, ctx)
}

// reset: for tests — forget every open turn, title and queued send.
export function reset(): void {
  stream.reset()
}

// settled: for tests — wait for every queued send and flip.
export function settled(): Promise<void> {
  return stream.settled()
}