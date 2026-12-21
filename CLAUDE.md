# CLAUDE.md

magpie-telegram-stream — a magpie gateway plugin that streams every agent turn behind the gateway into Telegram, live. Public repo: zydou/magpie-telegram-stream. User-facing docs live in README.md (Chinese); keep it in sync with behavior changes.

## Commands

- `bun run test` — the whole gate: `bun test && tsc --noEmit`.
- `bun test test/queue.test.mts` — one file.
- Release: bump `package.json` version → commit → `git tag vX.Y.Z` → `git push && git push --tags`.

## Architecture

magpie loads `src/hooks.mts` (package.json `magpie.hooks`). Bun runs TypeScript directly — no build step; `tsc --noEmit` type-checks `src/` only (tests are behavior specs, not type-checked).

    hooks.mts    entry; one createStream() instance
    stream.mts   turn state: open/close, titles, prompt/tool_result, the ✅ flip
    sender.mts   send layer: queue lifecycle, token rotation, footer
    queue.mts    per-chat FIFO, per-bot pacing, backlog merging
    telegram.mts Bot API client: retries, 429, rich→plain
    split.mts    rich message caps: chars, source bytes, blocks, media
    request.mts  request-side protocol reading (chat/responses/anthropic/gemini); tool kinds
    reply.mts    reply-side reading: blocks (images too), usage, ending, truncation
    media.mts    inline image reading: data: URLs, base64 sniffing
    translate.mts English detection and translation through the gateway
    options.mts  defaults + normalization
    targets.mts  default/per-key target and token-pool selection
    footer.mts   footer rendering
    debug.mts    JSONL packet capture, rotating slices
    types.mts    shared types

## Invariants

- A hook never throws and never blocks the request path: `request()` and `response()` catch everything, log it, and answer undefined.
- One FIFO per chat (`chatId`), never per topic: Telegram's flood control is per bot per chat. Ordering within a chat is strict — a 429-held message is never overtaken.
- Pacing: `minInterval` is per bot per chat. The lane starts a job every `minInterval / pool`; each bot still sends at most once per `minInterval`.
- Token rotation is per key per chat. A sent message keeps the token that sent it (`Live.token`); every edit of it — the ✅ flip and a translation alike — MUST reuse that token: `editMessageText` only edits a bot's own messages.
- `topicId` 0 or 1 = the forum's General topic: `message_thread_id` must be omitted (an explicit 1 is rejected with "message thread not found"). `targets.mts` normalizes 1 → 0.
- A target `chatId` of 0 drops the stream: the default target's 0 drops every key without its own target, and a key's own target 0 drops that key even when the default exists. A key that names no target uses the default.
- Request reading follows each API's actual shapes: a Chat tool result is a message of role `tool`, so a request ending with one continues a turn — never judge by "a user message exists". A Responses tool result names its call via the matching `function_call` / `custom_tool_call` item (the output's own `name` is optional), and its `output` may be a content list (text, `input_image`) rather than a string. A Gemini `functionResponse` carries its pictures in its own `parts[].inlineData`, and its words in `response` (`{output}` / `{error}` / JSON).
- A refusal is a terminal answer, and its text is part of the reply: Anthropic `stop_reason: "refusal"` ends the turn, a Chat `message.refusal` (or a refusal content part) and a Responses output `refusal` part stream as text. Anthropic `model_context_window_exceeded` counts as a truncated reply, as `max_tokens` does.
- Tool calls and tool results are filtered while their `tool_use` / `tool_result` detail is on: `toolUseDetails` / `toolResultDetails` name the kinds kept, and a subagent's own `subagentToolUseDetails` / `subagentToolResultDetails` are independent of the main lists (`stream.mts` picks by `isSub`). `toolKind` names a call or result by its tool's name — read, bash, edit, write, glob, grep, web, agent (Agent/Task/Workflow/SendMessage), skill, toolsearch, mcp (names starting `mcp` or holding `__`, checked first), others. `image` is not a name and is results-only — any result carrying pictures also matches it; `CALL_KINDS` is `TOOL_KINDS` without it. The page's `TOOL_KINDS`/`CALL_KINDS`, the defaults and `options.mts`'s lists must stay in step; a missing kind list means all kinds (older configs).
- Rich first (`sendRichMessage`), plain on rejection; that fallback is the only safe retry (Telegram may have taken the rich one). Never retry after a 200 without `result`, nor after an API-level 4xx.
- A body over any rich message cap — 32768 characters, 65536 bytes of markdown source (past it the server answers `RICH_MESSAGE_MARKDOWN_TOO_LARGE`), 500 blocks, 50 media — is split into several messages by `split.mts` before sending, never truncated: cuts land at blank-line paragraphs first, then lines, then inside a line. A code fence a cut lands inside is closed and re-opened, media spread ≤ 50 per message, and every piece reserves the footer's own cost (the ✅ flip adds the duration to it).
- Outbound proxy (`proxy` option): `""` = the global fetch, so the gateway's global dispatcher applies (and tests patch that fetch). `http(s)://` rides fetch's `proxy` option. SOCKS and `"direct"` use `rawFetch` — a hand-dialed socket (SOCKS4/5 handshake; names always passed to a SOCKS5 proxy, since some proxies/edges reset IP-literal tunnels) plus a minimal HTTP/1.1 POST reading the whole reply — because Bun's fetch rejects SOCKS proxies and ignores undici dispatchers (verified empirically; do not reintroduce undici here). Neither transport logs proxy credentials: the call trace carries the proxy host only, or `direct`.
- Debug output goes to the JSONL file only — never stderr (the host drops plugin stderr after one 4 MiB line). At `debugFileMax` MiB the file rotates: it becomes `<file>.1`, older slices shift back, and the one past `debugFileKeep` files (the current one included, default 5) is deleted; `debugFileKeep` 1 restarts in place, as the plugin once did.
- Merging: same chat + topic + mergeKey, only into a not-yet-started tail, and only while there is a backlog.
- The footer (`footer.mts`) drops a line whose fields all render empty — its decoration with it, so `📝{title}` with no title is no line at all; a line of literal text with no fields is the user's own and stays. `{title}` is the newest user prompt's first `titleChars` code points (default 30, set in the page; 0 leaves it empty), whitespace flattened — it follows the latest prompt, never the session's first.
- Translation (`translateModel`, empty = off) touches thinking and text blocks only — never prompts, tool calls or tool results — and only of a chat model's words: an image, video or speech route never reaches a hook (magpie runs them only in `serveAgent`), but a chat image model (OpenRouter's `gemini-*-image`, `gpt-5-image`) stays on chat completions with `modalities`, and a Gemini one on `generateContent` with `generationConfig.responseModalities` — `textRequest` (stream.mts) reads those, the flag rides `ctx.state.stream.text` from `request()` to `response()`, and such a model's words still stream — they are just not translated. `isEnglish` (translate.mts) counts letters outside fenced code, inline code, URLs and tags: a CJK share past half the letters is Chinese prose, and one with no English function words whose CJK share is past a tenth is too — so English with Chinese terms is translated and Chinese with English identifiers is not. The call is the gateway's own `/v1/chat/completions` at `MAGPIE_ADDR`, asked with `stream: true` — magpie times a model's output on the stream it passes on, which is what a routing group ordered by speed is ordered by — and `stream_options: {include_usage: true}`, a relayed Chat stream carrying the output tokens that time is measured by only when asked — its answer read from the SSE `data:` lines' `choices[0].delta.content` until `[DONE]` (a non-SSE JSON reply is read as the whole answer), marked with the `magpie-telegram-stream` token (agent `telegram-stream`) and a UA naming the same agent; `stream.mts` skips every request whose `ctx.agent` or `ctx.caller.agent` is one of them, so a translation never opens a turn or translates itself. The message goes out at once in its original words — the lane never waits on the model — and the translation follows the send, editing the message in place with the bot that sent it (never in the hook, so the gateway's hook timeout, default 1 s, bounds nothing here). A body split into several messages is translated one message at a time, and the `[sub]` mark never reaches the translator. Each sent message is a `Live` record (types.mts: the body it shows now, its footer, its bot, and the edits queued on its `chain`); the ✅ flip and a late translation both read the live body and footer when their own edit runs, so either order ends translated and ✅. A failure, timeout or unreadable answer leaves the original text. `translateTimeout` (seconds, default 60, set in the page) is an idle limit — the longest the stream may stay silent: every event the stream carries (reasoning deltas of a model thinking included) restarts it, so a slow model is never cut, while one that goes quiet is aborted and the message keeps its original words. The system message is `translatePrompt` (empty = the built-in `TRANSLATE_PROMPT` in options.mts), so the wording can be retargeted without code.
- `ctx.state.stream` carries the turn from onRequest to onResponse; a response with no open turn is skipped.
- A tool result may carry images: Anthropic image blocks, a Responses output list's `input_image` parts, a Gemini `functionResponse`'s `parts` (`inlineData`). They embed in the tool result's own rich message: the body links them as `tg://photo?id=…` (or `tg://document?id=…`), the `rich_message.media` array names the `attach://` part, and sendRichMessage goes multipart. JPEG/PNG render as photo, everything else as document; one message carries up to 50 media. Merging folds media too, so ids must be unique across results — they come from one stream counter. Never call sendPhoto for these, and never log their base64 (the trace holds `{id, kind, media_type, bytes}`).
- A reply may carry images of its own: Gemini `inlineData` parts, Chat `image_url` content parts and `images` / `multi_mod_content` (data: URLs only), Responses `image_generation_call.result`. `reply.mts` makes them blocks of kind `image` (consecutive ones folded), the `text` detail gates them, and `stream.mts` sends each run as its own `🖼️` rich message with media. They are never edited by the ✅ flip (the flip re-uploads nothing). Photo > 10 MB goes as document, > 50 MB is skipped; remote http(s) image URLs are not fetched; `thought` images are skipped. A Responses `image_generation_call` is not a client-run tool call — `ending()` must not hold the turn for it.

## Testing

- Tests fake the network by patching `globalThis.fetch` (the default transport reads it at call time); `reset()` / `settled()` from `src/hooks.mts` between and after cases.
- A test never reads a file from the machine it runs on (the project is developed across machines): fixtures are inlined, e.g. the picture the image tests upload is a base64 PNG in the test. Only `os.tmpdir()` scratch files are written.
- Queue tests use real timers with tiny gaps; assert spacing bounds loosely (a few ms of slack) or they flake.

## Conventions

- Conventional Commits; every commit ends with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- `docs:` commits must end the subject with `[skip ci]`; the rumdl pre-commit hook may rewrite README tables — re-add and re-commit.
- `page/` is plain JS with no build; its strings are Simplified Chinese, written in place in `page/app.js`.
- Settings options are normalized once in `options.mts`; the rest of the code may assume every field has a value and the right type.
