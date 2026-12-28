import { test, afterEach } from "bun:test"
import { isEnglish, isTranslationCall, translateText } from "../src/translate.mts"
import { normalize } from "../src/options.mts"

const real_fetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = real_fetch
  delete process.env.MAGPIE_ADDR
})

const opts = (over = {}) => normalize({ translateModel: "openai/gpt-5.5", ...over })

test("English prose is English, Chinese prose is not", () => {
  if (!isEnglish("The parser fails when the input is empty, because the context window overflows.")) throw new Error("English missed")
  if (isEnglish("这是一个中文句子，用来测试语言检测。")) throw new Error("Chinese taken for English")
  if (isEnglish("これはテストです。よろしくお願いします。")) throw new Error("Japanese taken for English")
  if (isEnglish("OK")) throw new Error("two letters taken for prose")
})

test("English that carries Chinese terms is still English", () => {
  // the terms do not settle it: the English words do
  if (!isEnglish("Use 上下文 to 压缩 the prompt, and check the 解析器 first.")) throw new Error("English with Chinese terms missed")
  if (!isEnglish("The 解析器 fails when the input is empty, because the 上下文 is lost.")) throw new Error("a Chinese noun inside English prose stopped it")
})

test("Chinese prose that carries English identifiers is not English", () => {
  if (isEnglish("把 getUserById 改成 loadUserById，并更新调用点。")) throw new Error("a Chinese sentence with identifiers was translated")
  if (isEnglish("请把 parser 的代码修好，然后运行 build 脚本。")) throw new Error("Chinese with an English word was translated")
})

test("code, URLs and short blocks carry no prose to translate", () => {
  if (isEnglish("```bash\nnpm install express cors\n```")) throw new Error("a fenced command was translated")
  if (isEnglish("https://example.com/a/very/long/path/to/a/page")) throw new Error("a URL was translated")
  if (isEnglish("`npm run build`")) throw new Error("inline code alone was translated")
})

test("the translation timeout is one value for every block, from the settings", () => {
  if (normalize({}).translateTimeout !== 60) throw new Error("the default timeout is not 60 s")
  if (normalize({ translateTimeout: 300 }).translateTimeout !== 300) throw new Error("a configured timeout was lost")
  if (normalize({ translateTimeout: "300" }).translateTimeout !== 300) throw new Error("a numeric string was not read")
  for (const bad of [0, -5, "abc", "", null, undefined]) {
    if (normalize({ translateTimeout: bad }).translateTimeout !== 60) throw new Error(`an unusable timeout (${bad}) was taken`)
  }
})

test("the translation prompt is the user's, or the built-in one when blank", () => {
  const builtin = normalize({}).translatePrompt
  if (!builtin.includes("Simplified Chinese")) throw new Error("the built-in prompt is missing")
  if (normalize({ translatePrompt: "   " }).translatePrompt !== builtin) throw new Error("a blank prompt was taken")
  if (normalize({ translatePrompt: "  Say it in Chinese.  " }).translatePrompt !== "Say it in Chinese.") throw new Error("a custom prompt was not trimmed")
})

test("translateText asks the gateway's chat route as the plugin's own agent", async () => {
  process.env.MAGPIE_ADDR = "127.0.0.1:3999"
  let seen: any = null
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), init }
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "  译文  " } }] })}\n\ndata: [DONE]\n\n`
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const out = await translateText(opts(), "Hello world, this is English.")
  if (out !== "译文") throw new Error(`unexpected translation: ${out}`)
  if (seen.url !== "http://127.0.0.1:3999/v1/chat/completions") throw new Error(`wrong route: ${seen.url}`)
  const h = seen.init.headers
  if (h.authorization !== "Bearer magpie-telegram-stream") throw new Error(`wrong token: ${h.authorization}`)
  if (h["user-agent"] !== "magpie-telegram-stream/1.0") throw new Error(`wrong UA: ${h["user-agent"]}`)
  const body = JSON.parse(seen.init.body)
  // streamed, so magpie can time the model's output for the routing, and
  // asking for usage, so a relayed stream tells the tokens it is timed by
  if (body.model !== "openai/gpt-5.5" || body.stream !== true) throw new Error("wrong body")
  if (body.stream_options?.include_usage !== true) throw new Error("the usage chunk was not asked for")
  if (!String(body.messages[0].content).includes("Simplified Chinese")) throw new Error("prompt missing")
  if (body.messages.at(-1).content !== "Hello world, this is English.") throw new Error("input lost")
})

test("a streamed answer is read chunk by chunk, to [DONE] or the close", async () => {
  // the shapes the OpenAI docs' example stream has: a role chunk, content
  // chunks, a finish chunk whose delta is empty, then [DONE]
  const say = "解析器现在修好了。"
  const chunk = (delta: any, finish: string | null = null) => `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1694268190, model: "m", choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }] })}\n\n`
  const lines = [
    ": keep-alive\n\n",
    chunk({ role: "assistant", content: "" }),
    chunk({ content: say.slice(0, 3) }).replace("\n\n", "\r\n\r\n"),
    chunk({ content: say.slice(3) }),
    chunk({}, "stop"),
    // the usage chunk: empty choices, no words of its own
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1694268190, model: "m", choices: [], usage: { prompt_tokens: 9, completion_tokens: 9, total_tokens: 18 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("")
  const bytes = new TextEncoder().encode(lines)
  const sse = (chunk: number) => new ReadableStream({
    start(ctl) {
      // the bytes arrive a few at a time, a character split across two reads
      for (let i = 0; i < bytes.length; i += chunk) ctl.enqueue(bytes.slice(i, i + chunk))
      ctl.close()
    },
  })
  globalThis.fetch = async () => new Response(sse(7), { status: 200, headers: { "content-type": "text/event-stream" } })
  if (await translateText(opts(), "Some English prose that is long enough.") !== say) throw new Error("a streamed answer was misread")

  // a stream that ends without [DONE]: its last line counts all the same
  const tail = new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "译文" } }] })}\n`)
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(ctl) { ctl.enqueue(tail); ctl.close() },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  if (await translateText(opts(), "Some English prose that is long enough.") !== "译文") throw new Error("a stream closed without [DONE] lost its words")
})

test("the translation is asked with the configured system prompt", async () => {
  let body: any = null
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(String(init.body))
    return new Response(JSON.stringify({ choices: [{ message: { content: "译文" } }] }), { status: 200 })
  }
  await translateText(opts({ translatePrompt: "  翻成简体中文。  " }), "Hello there, this is English.")
  if (body.messages[0].role !== "system") throw new Error("the prompt is not the system message")
  if (body.messages[0].content !== "翻成简体中文。") throw new Error(`the custom prompt was not sent: ${body.messages[0].content}`)
  await translateText(opts(), "Hello there, this is English.")
  if (body.messages[0].content !== normalize({}).translatePrompt) throw new Error("the built-in prompt was not sent")
})

test("a translation that fails, times out or is unreadable leaves the text as it was", async () => {
  const text = "Some English that should survive."
  globalThis.fetch = async () => new Response("nope", { status: 500 })
  if (await translateText(opts(), text) !== text) throw new Error("a 500 lost the text")
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "   " } }] }), { status: 200 })
  if (await translateText(opts(), text) !== text) throw new Error("an empty answer lost the text")
  globalThis.fetch = async () => { throw new Error("offline") }
  if (await translateText(opts(), text) !== text) throw new Error("a throw lost the text")
})

test("a translation that never starts is cut at the timeout", async () => {
  // a call that never answers, aborted the way fetch aborts one
  globalThis.fetch = (_url, init: any) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")))
  })
  const text = "Some English that takes too long to say again."
  const started = Date.now()
  const out = await translateText(opts({ translateTimeout: 0.05 }), text)
  if (out !== text) throw new Error("a timed-out translation lost the text")
  if (Date.now() - started > 1000) throw new Error("the timeout did not cut the call")
})

test("a stream that never says a word is cut at the timeout", async () => {
  // the headers and a role chunk come at once, and the words never do
  globalThis.fetch = (_url, init: any) => {
    const body = new ReadableStream({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`))
        init.signal.addEventListener("abort", () => ctl.error(new Error("The operation was aborted.")))
      },
    })
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  }
  const text = "Some English that never gets a translation."
  const started = Date.now()
  const out = await translateText(opts({ translateTimeout: 0.05 }), text)
  if (out !== text) throw new Error("a wordless stream lost the text")
  if (Date.now() - started > 1000) throw new Error("the first-word timeout did not cut the stream")
})

test("a model thinking or writing is never cut, however long it takes", async () => {
  const say = "解析器现在修好了。"
  globalThis.fetch = async () => {
    const enc = new TextEncoder()
    const event = (delta: any) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`
    const body = new ReadableStream({
      async start(ctl) {
        // thinking, then writing, one event every 30 ms for 300 ms: the
        // call outlasts the timeout several times over, with no silence
        // longer than it
        ctl.enqueue(enc.encode(event({ role: "assistant" })))
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 30))
          ctl.enqueue(enc.encode(event(i < 6 || i > 7 ? { reasoning: "…" } : { content: i === 6 ? say.slice(0, 2) : say.slice(2) })))
        }
        ctl.enqueue(enc.encode("data: [DONE]\n\n"))
        ctl.close()
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const out = await translateText(opts({ translateTimeout: 0.05 }), "Some English prose that is long enough.")
  if (out !== say) throw new Error(`a talking stream was cut: ${out}`)
})

test("a stream that goes silent past the timeout is cut", async () => {
  // the first words come, and then nothing at all
  globalThis.fetch = (_url, init: any) => {
    const body = new ReadableStream({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "解析器" } }] })}\n\n`))
        init.signal.addEventListener("abort", () => ctl.error(new Error("The operation was aborted.")))
      },
    })
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  }
  const text = "Some English that never finishes."
  const started = Date.now()
  const out = await translateText(opts({ translateTimeout: 0.05 }), text)
  if (out !== text) throw new Error("a silent stream lost the text")
  if (Date.now() - started > 1000) throw new Error("the idle timeout did not cut the stream")
})

test("no model set means no call at all", async () => {
  let called = 0
  globalThis.fetch = async () => { called++; return new Response("{}") }
  const text = "Some English."
  if (await translateText(normalize({}), text) !== text) throw new Error("text changed without a model")
  if (called !== 0) throw new Error("a call went out without a model")
})

test("the guard model is the user's, or none when blank", () => {
  if (normalize({}).translateGuardModel !== "") throw new Error("a guard model is on by default")
  if (normalize({ translateGuardModel: "  group/decision  " }).translateGuardModel !== "group/decision") throw new Error("a guard model was not trimmed")
  if (normalize({ translateGuardModel: 5 }).translateGuardModel !== "") throw new Error("a non-string guard model was taken")
})

test("a text the guard calls sensitive is never sent to the translation model", async () => {
  process.env.MAGPIE_ADDR = "127.0.0.1:3999"
  const calls: { url: string; body: any; headers: any }[] = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)), headers: init.headers })
    return new Response(JSON.stringify({ answers: { sensitive: { type: "noul", noul: 0.93 } } }), { status: 200 })
  }
  const text = "My API key is sk-1234567890abcdef and it is in the config."
  const out = await translateText(opts({ translateGuardModel: "group/decision" }), text)
  if (out !== text) throw new Error("a sensitive text was changed")
  if (calls.length !== 1) throw new Error(`the translation model was asked: ${calls.length} calls`)
  const c = calls[0]
  if (c.url !== "http://127.0.0.1:3999/v1/systemone") throw new Error(`wrong guard route: ${c.url}`)
  if (c.headers.authorization !== "Bearer magpie-telegram-stream") throw new Error("wrong guard token")
  if (c.headers["user-agent"] !== "magpie-telegram-stream/1.0") throw new Error("wrong guard UA")
  if (c.body.model !== "group/decision") throw new Error("wrong guard model")
  if (c.body.state !== text) throw new Error("the guard was not given the text")
  if (c.body.questions?.sensitive?.type !== "noul") throw new Error("the guard question is not a noul")
  const q = c.body.questions.sensitive
  if (typeof q.instructions !== "string" || !/placeholder/i.test(q.instructions) || !/fake/i.test(q.instructions)) {
    throw new Error("the guard question does not say that placeholders and fake values are not credentials")
  }
  if (!q.criteria?.true || !q.criteria?.false || !/credential/i.test(q.criteria.true)) throw new Error("the guard criteria are missing")
})

test("a text the guard clears is translated as usual", async () => {
  process.env.MAGPIE_ADDR = "127.0.0.1:3999"
  const urls: string[] = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).endsWith("/v1/systemone")) {
      return new Response(JSON.stringify({ answers: { sensitive: { type: "noul", noul: 0.02 } } }), { status: 200 })
    }
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "译文" } }] })}\n\ndata: [DONE]\n\n`
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const out = await translateText(opts({ translateGuardModel: "group/decision" }), "Hello there, this is English.")
  if (out !== "译文") throw new Error(`the cleared text was not translated: ${out}`)
  if (urls.length !== 2 || !urls[0].endsWith("/v1/systemone") || !urls[1].endsWith("/v1/chat/completions")) {
    throw new Error(`wrong call order: ${urls.join(", ")}`)
  }
})

test("a guard that fails, times out or is unreadable keeps the text (fail closed)", async () => {
  process.env.MAGPIE_ADDR = "127.0.0.1:3999"
  const text = "Some English that should survive."
  let translated = 0
  const chat = async () => {
    translated++
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "译文" } }] })}\n\ndata: [DONE]\n\n`
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  globalThis.fetch = async (url) => String(url).endsWith("/v1/systemone") ? new Response("nope", { status: 500 }) : chat()
  if (await translateText(opts({ translateGuardModel: "group/decision" }), text) !== text) throw new Error("a 500 guard let the text through")
  globalThis.fetch = async (url) => String(url).endsWith("/v1/systemone") ? new Response(JSON.stringify({ answers: { sensitive: { type: "noul" } } }), { status: 200 }) : chat()
  if (await translateText(opts({ translateGuardModel: "group/decision" }), text) !== text) throw new Error("an unreadable guard answer let the text through")
  globalThis.fetch = async (url) => String(url).endsWith("/v1/systemone") ? new Response(JSON.stringify({ answers: { sensitive: { type: "refusal" } } }), { status: 200 }) : chat()
  if (await translateText(opts({ translateGuardModel: "group/decision" }), text) !== text) throw new Error("a refused guard answer let the text through")
  globalThis.fetch = async (url) => { if (String(url).endsWith("/v1/systemone")) throw new Error("offline"); return chat() }
  if (await translateText(opts({ translateGuardModel: "group/decision" }), text) !== text) throw new Error("a throwing guard let the text through")
  globalThis.fetch = (_url, init: any) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")))
  })
  const started = Date.now()
  if (await translateText(opts({ translateGuardModel: "group/decision", translateTimeout: 0.05 }), text) !== text) throw new Error("a timed-out guard let the text through")
  if (Date.now() - started > 1000) throw new Error("the guard timeout did not cut the call")
  if (translated !== 0) throw new Error("the translation model was asked after a failed guard")
})

test("without a guard model the translation is asked directly", async () => {
  const urls: string[] = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "译文" } }] })}\n\ndata: [DONE]\n\n`
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const out = await translateText(opts(), "Hello there, this is English.")
  if (out !== "译文") throw new Error(`unexpected translation: ${out}`)
  if (urls.length !== 1 || !urls[0].endsWith("/v1/chat/completions")) throw new Error(`an unexpected call: ${urls.join(", ")}`)
})

test("the plugin's own call is told apart from an agent's", () => {
  if (!isTranslationCall({ agent: "telegram-stream" })) throw new Error("token marker missed")
  if (!isTranslationCall({ agent: "magpie-telegram-stream" })) throw new Error("UA marker missed")
  if (!isTranslationCall({ caller: { agent: "telegram-stream" } })) throw new Error("caller marker missed")
  if (isTranslationCall({ agent: "claude" })) throw new Error("an agent's call was taken for the plugin's")
  if (isTranslationCall(undefined)) throw new Error("no context was taken for the plugin's")
})
