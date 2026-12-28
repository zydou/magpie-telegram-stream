# magpie-telegram-stream

把 magpie 网关背后的每个 agent 会话**实时**流到 Telegram 话题里——每条 thinking、每条回答、每次工具调用都是一条消息，`magpie` 网关插件形态，跑在网关侧，客户端零部署。

## 它做什么

magpie 的异步网关钩子（`onRequest` / `onResponse`）看到每个请求和它的完整回复，按 htb 的流式形态推送：

```text
💭 hush…（思考中）
⏳ 我先看一下 parser 的代码
🔧 **Bash**
   ```json
   { "cmd": "grep -n parse src/*.ts" }
```

（轮次结束不发新消息：最后那条 ⏳ 被原地编辑成 ✅，页脚加上用时 —— 老版 htb 的「翻转」）

```text

- **按 chat 串行发送，按 bot 分摊节奏**：Telegram 的限流是按 **bot 在每个 chat** 算的——同一超级群的所有话题共享这个 bot 在该 chat 的「约 1 条/秒」配额，但每个 token 各有独立配额。同一 chat 的消息按产出顺序排队发出，`minInterval` 是**每个 bot** 的间隔：一个 chat 用 N 个令牌时，实际每条间隔为 `minInterval / N`（默认 1000ms、2 个令牌 = 0.5s 一条）。所有 chat 再共享 `globalInterval` 的全局节奏（默认 ≈30 条/秒）。一条被 429 卡住时，同 chat 后面的不会超车；不同 chat 并行；
- **积压时合并**：某个 chat 排队积压时，同一话题连续的 `tool_use`（或 `tool_result`）会合并成一条消息（上限 32000 字 / 64000 字节 / 100 个代码块——rich message 的上限是 32768 字 / 65536 字节 / 500 block / 50 个媒体附件），而不是一条条慢慢发——高峰期这是比任何限流算法都有效的减负；
- **每个事件一条消息**：💭 thinking、⏳ 回答、🔧 工具调用（参数全量 JSON 围栏，绝不截断）；超出 rich message 上限时**自动拆成多条**（优先在空行分段处切，段内按行切，超长单行硬切；代码围栏在切口处闭合重开，图片按每条 50 个分组）——按字符、UTF-8 字节、block、媒体四项上限计算，页脚的成本也预留出来，内容一条不丢；
- **英文的思考和回答自动翻成中文**：设置 `translateModel`（填一个网关里的模型 ID）后，💭 思考和 ⏳ 回答文本经**网关自己的** `/v1/chat/completions` 翻成简体中文——用的是用户已有的模型、密钥和路由，翻译调用在 Usage 里记成 `telegram-stream` 这个 agent。是否英文按**字母占比**判定，而不是"有没有汉字"：英文里夹着中文术语（"Use 上下文 to 压缩 the prompt"）照样翻译，中文句子里夹着英文标识符（"把 getUserById 改成 loadUserById"）不翻译；纯代码块、命令、URL 没有可翻的正文，不翻译。**只翻思考和回答文本**：工具调用（🔧）、工具结果（📤）、用户提问（💬）一律不翻；也只翻**文本对话**的请求——图像生成模型（OpenRouter 的 `gemini-*-image`、`gpt-5-image` 经 chat completions，Google 的 `gemini-3-pro-image` 经 `generateContent`）虽然也会经过插件，但请求里 `modalities` / `responseModalities` 要了图像，它们的文本照常流出、不翻译；图像 / 视频 / 语音的专用路由（`/v1/images`、`/v1/videos`、`/v1/audio`）本来就不经过插件，也就无从翻译。翻译在**发送队列里**异步进行，消息**先以原文立即发出**（队列不等翻译，后一条不会被前一条的翻译卡住），译文到达后再用 `editMessageText` 原地把这条消息改成译文（沿用发送它的那个 bot 令牌）；✅ 收尾和译文谁先到都能正确组合——译文晚到时会带着 ✅ 页脚落地。翻译不占网关钩子的超时、不拖住请求路径；失败或卡住就保持原文——超时是**空闲超时**：只要流里还有输出（模型在思考、在回复都算），就不算卡住，连续这么多秒没有任何输出才放弃，统一一个值，默认 60 秒，可在插件页面配置；翻译用的系统提示词也能在页面自定义；翻译请求以**流式**发出（`stream: true`），并带上 `stream_options.include_usage`（直通的 Chat 流只有在请求 usage 时才会在结尾报出输出 token 数）——magpie 由此测得每个模型的首 token 时间和输出速度，专门给翻译建的路由组才能按「速度优先」排序；翻译请求带 `magpie-telegram-stream` 标记，插件自己的钩子会跳过它——不会出现"翻译触发新轮次、再翻译自己"的循环；还可以设置 `translateGuardModel`（填一个可信、零数据留存的决策模型 ID）：每段待翻译文本会先经网关 `/v1/systemone` 问它是否含有**真实、可用的**密钥、密码、令牌、私钥等凭证（占位符、示例、`fake`/`demo` 值和打码值不算，正文里只是提到"密钥""密码"也不算），返回的 `noul` 概率 ≥ 0.5 就视为「有」，这段文本就不再发给翻译模型、保持原文；检查失败、超时或回答无法解析也按「有」处理（失败关闭），同样不翻译；
- **工具读取的图片内嵌在 rich message 里**：`Read` 读到截图/图片、或 MCP 工具返回图片时，工具结果里的图片（Anthropic 的 image block、Responses output 列表的 `input_image`、Gemini `functionResponse.parts` 的 `inlineData`，均为 base64）作为 rich message 的**媒体附件**内嵌——正文用 `tg://photo?id=…` / `tg://document?id=…` 引用，`rich_message.media` 里以 `attach://` 随消息 multipart 上传，一条消息可带多张图（rich message 上限 50 个媒体附件）；jpg/png 以 photo 渲染，其他格式以 document 渲染。积压合并时多张图会一起折进同一条消息；重试请求按调用 id 去重，同一张图不会重复发；调试日志只记 `{id, kind, media_type, bytes}`，**不记 base64**。图片随「工具结果」事件走：总开关下的「图片」子选项（`toolResultDetails` 里的 `image`）只放行带图的结果，关掉「工具结果」则连图片也不发；
- **回复里内嵌的图片也会发**：图像模型把图片直接放在回复里时——Gemini 的 `inlineData` parts、Chat 的 `image_url` / `images` / `multi_mod_content`（data: URL）、Responses 的 `image_generation_call`——每段连续的图片作为一条 `🖼️` 消息发送，同样用 `tg://photo` / `tg://document` + `attach://` 内嵌（连续多张合在一条里，上限 50）；受 `text` 这个 details 控制，页脚照常带用量。这类消息**不参与 ✅ 原地编辑**（编辑不重传图片）；超过 Telegram 上传限制的图会降级：photo 上限 10 MB（超了转 document），document 上限 50 MB（超了跳过）。只内嵌 base64；指向 http(s) 的图片链接不下载、不发送；`thought` 图片（模型的思考产物）不发；
- **完成 = 原地编辑**：回复不再要工具即一轮结束（`src/request.mts` / `src/reply.mts` 的判定——压缩、后台 agent、进度标签都不误判），本轮最后一条 ⏳ 消息被 `editMessageText` 原地改成 ✅——emoji 翻转、页脚刷新为最终 token 数并附上用时，**手机上不多一条通知**；编辑被拒（消息已删、超 48h）才补发一条 ✅。失败轮次（❌）没有 ⏳ 可翻，直接发 ❌ 消息；
- **footer 带本轮 token 用量**（回复原生 usage，精确值）：`⬆️1.2K ⚡️45 ⬇️340`，完成编辑时刷新为最终值并附用时（`📁proj · 12 分钟`）；零值连标签一起消失，≥1000 缩写 K 去掉 .0；
- **发送目标与令牌**：`chat` 是默认目标（用户 / 频道 / 群组，群组可带话题 `topicId`（0 或 1 = 默认的 General 话题，发送时不传 thread），`chatId` 支持数字或 `@channel`）；`tokens` 是 Bot 令牌池，发送时轮转取用（多个 bot 分摊限流）。每条消息记下是哪个令牌发的，✅ 原地编辑用同一个令牌——`editMessageText` 只能改自己发的消息。任一 gateway key 可在 `keys` 里单独覆盖目标或令牌，没覆盖的用默认；**`chatId` 填 0 = 跳过**：默认目标填 0 时，没有单独目标的 key 全部不发送；某个 key 自己的目标填 0 时只丢这个 key（即使默认目标有效）；
- **中途接入的会话也能推**：插件在网关重启后（内存轮次清空）或一轮工具循环中途才看到某个会话时，用网关给的 `ctx.query`（最新用户原话）懒开启这一轮——提问补发一次、后续工具结果照常，最终回答同样 ✅；
- **子代理（`ctx.kind === "subagent"`）默认不进流**——它们的事件属于主对话；勾了「子代理」分区的类型后，它们用自己的 `subagentDetails` 过滤（与主代理独立），消息带 `[sub]` 前缀，轮次也独立；
- 每条消息 rich 优先（Telegram 原生 `sendRichMessage`，markdown 渲染 + `<footer>` 块），被拒降级 plain——这是唯一安全的重试（Telegram 可能已受理 rich）。

## 安装

```sh
magpie plugin add github:zydou/magpie-telegram-stream
```

或从本地目录：

```sh
magpie plugin add /path/to/magpie-telegram-stream
```

## 配置

```jsonc
{
  "enabled": true,
  "debug": false,                          // true = 详细日志写进 debugFile（见下）
  "debugFile": "magpie-telegram-stream.jsonl",
  "debugFileMax": 10,                      // 每个文件的大小上限（MiB）
  "debugFileKeep": 5,                      // 保留的文件数（含当前文件）
  "server": "https://api.telegram.org",   // 自定义端点，如本地 Bot API server
  "proxy": "",                            // 本插件的出站代理（见下；留空 = 跟随网关，全局没设则直连）
  "chat": { "chatId": 0, "topicId": 0 },  // 默认发送目标：用户 / 频道 / 群组（topicId 0/1 = General，>1 = 指定话题；chatId 0 = 不发送）
  "tokens": [],                            // Bot 令牌池，发送时轮转取用；✅ 编辑复用发送它的令牌
  "keys": {                                // 按网关密钥覆盖（都可省略，省略则用默认）
    "4090": { "chat": { "chatId": -1001234567890, "topicId": 3 }, "tokens": ["789:XYZ…"] }
  },
  "details": ["prompt", "thinking", "text", "tool_use", "tool_result", "error", "truncated", "turn_done"],
  "toolUseDetails": ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "others"],  // 「工具调用」子选项
  "toolResultDetails": ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"],  // 「工具结果」子选项
  "subagentDetails": [],
  "subagentToolUseDetails": ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "others"],  // 子代理「工具调用」子选项
  "subagentToolResultDetails": ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"],  // 子代理「工具结果」子选项
  "minInterval": 1000,
  "globalInterval": 33,
  "footerFormat": "📝{title}\n{status}{key_name} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}",
  "titleChars": 30,                        // {title} 截取的用户输入字符数；0 = 不显示
  "translateModel": "",                    // 翻译模型：网关里的模型 ID；留空 = 不翻译
  "translateGuardModel": "",               // 翻译前敏感信息检查：可信决策模型 ID（System One）；留空 = 不检查
  "translatePrompt": "",                   // 翻译用的系统提示词；留空 = 内置默认
  "translateTimeout": 60                   // 翻译空闲超时：秒，连续没有任何输出的上限
}
```

- `keys` 的键是 gateway key 的**名字**（Gateway keys 列表里那个，也接受 id）；每项可只给 `chat` 或只给 `tokens`，缺的用默认；

- `translateModel` 是翻译模型：填网关 `/v1/models` 给出的 ID（`provider/model`，或路由组名），留空 = 不翻译。判定为英文的 💭 思考和 ⏳ 回答会先以原文发出，随后经网关翻译成简体中文并原地改写成译文（工具调用、工具结果、用户提问不翻；图像生成模型经 chat / `generateContent` 路由的请求按 `modalities` 判断也不翻，文本照常流出；图像、视频、语音的专用路由根本不经过插件）；翻译走网关自己的地址（`MAGPIE_ADDR`）并以**流式**请求发出（`stream: true` + `stream_options.include_usage`）——这样 magpie 能测出每个模型的首 token 时间和输出速度，专门给翻译建的路由组才能按「速度优先」排序——在 Usage 里记成 `telegram-stream`，失败或连续无输出超过设定秒数就保持原文（`translateTimeout`，单位秒，默认 60，页面可配置——它是空闲超时，模型思考和回复期间不算卡住）；`translatePrompt` 是每次翻译随请求发送的系统提示词，留空用内置默认（要求保留 Markdown、代码块、URL、路径和标识符，只回译文），可在页面里改成你想要的措辞或目标语言；`translateGuardModel` 是翻译前的敏感信息检查模型：填一个网关里的**决策模型** ID（如 `group/decision`、`provider/model`），每段待翻译文本在发给翻译模型之前，先经网关 `/v1/systemone` 以 `noul` 问题问它是否含有**真实、可用的**凭证值（API key、访问令牌、密码、私钥等）；占位符（`sk-xxxx`、`YOUR_API_KEY`、`{{SECRET}}`、`changeme`、`<token>` 等）、标注为 example/fake/demo/test 的值、打码或脱敏值（`***`、`sk-...abcd`、`[REDACTED]`）以及只是提到"密钥""密码"的普通正文都不算，放行；`noul` 概率 ≥ 0.5 视为「有」，这段就不发给翻译模型、保持原文；检查请求失败、超时（与翻译共用 `translateTimeout`，按整次调用计时）或回答里没有可用的 `noul` 时按「有」处理（失败关闭），同样不翻译；留空 = 不检查。注意检查请求和翻译请求一样走网关自己的地址，因此也受网关脱敏设置影响：若网关开启了脱敏，决策模型收到的可能已是脱敏后的文本；要让决策模型判断原文，请在 magpie 里把该 provider 设为不脱敏（或关闭脱敏）；

- `proxy` 是本插件自己的出站代理（只管插件发往 Telegram 的请求，不影响网关其他流量）：

  - **留空**：跟随网关的全局代理设置（网关没设则直连）；
  - **`direct`**：强制直连，绕过网关全局代理（网关设了全局代理、只想让这个插件单独直连时用这个）；
  - **`http://` / `https://` 地址**：走 HTTP 代理（可带账号密码 `user:pass@host:port`）；
  - **`socks5://` / `socks5h://` / `socks4://` / `socks4a://` 地址**：走 SOCKS 代理（可带账号密码）；
  - 写错或协议不支持的值按留空处理。调试日志的 call 行会记代理的 host（不记账号密码），填了 `direct` 时记为 `direct`；
  - 实现注记：Bun 的 fetch 不支持 SOCKS 且会忽略 undici dispatcher，所以 SOCKS 与 `direct` 走插件自带的极简 HTTP 客户端（自建 socket + SOCKS 握手），HTTP 代理走 fetch 原生 `proxy` 选项；无依赖（`bun install` 装的只有开发工具）。

- footer 字段：`status`（本条消息的 emoji）、`title`（最新一条用户输入的开头，按 `titleChars` 截取的字符数，默认 30，0 = 不显示）、`model`（优先用回复里报告的 `model` / `modelVersion`——即上游自报的模型名；回复没报时才用客户端请求的 model 名）、`key_name`（网关 key 名）、`folder`（cwd 的末段）、`session`、`cwd`，加五个 token 占位符（`input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`output_tokens`、`thoughts_tokens`）；整行字段全空时该行消失（连同该行的 emoji——模板第一行是 `📝{title}` 而标题为空时，整行都不出现），`【】` 包空值时括号消失，只剩 `{status}` 的行也消失；

- `details` 各项：`prompt` 用户提问（💬，每轮一次）、`thinking` 思考（💭）、`text` 回答（⏳，回复里内嵌的图片 🖼️ 也归它管）、`tool_use` 工具调用（🔧）、`tool_result` 工具结果（📤，按调用 id 去重；携带的图片内嵌在同一条 rich message）、`error` 失败原因（❌，带错误原文）、`truncated` 截断提示（✂️）、`turn_done` 完成提示（✅，正常完成走原地编辑，无 ⏳ 可翻时才发）；

- `toolUseDetails` / `toolResultDetails` 是「工具调用」/「工具结果」的子选项：总开关打开时，只有其中的类别会推送。两者都按**工具名**归入同一组类别（调用与结果同名，一一对应）：

  | kind         | 归入的工具名（示例） |
  | ------------ | -------------------- |
  | `read`       | Read、read_file、read_many_files、view_file、view_image |
  | `bash`       | Bash、BashOutput、shell、run_shell_command、run_terminal_cmd、execute_command、exec_command、local_shell、terminal |
  | `edit`       | Edit、MultiEdit、NotebookEdit、apply_patch、replace、str_replace_editor |
  | `write`      | Write、write_file、create_file、save_file |
  | `glob`       | Glob、list_files、list_dir、list_directory、ls |
  | `grep`       | Grep、grep_search、search_file_content、search_files、codebase_search |
  | `web`        | WebFetch、WebSearch、google_web_search、fetch、fetch_url |
  | `agent`      | Agent、Task、Workflow、SendMessage（起/停/续子代理的工具） |
  | `skill`      | Skill                |
  | `toolsearch` | ToolSearch、search_tools |
  | `mcp`        | `mcp__server__tool`、`extension__tool`（优先于其他归类：MCP 的 read 仍算 `mcp`） |
  | `others`     | 其余工具（TodoWrite 等） |

  `image` 只属于结果侧，不看工具名——**任何携带图片的工具结果都匹配它**（调用没有图片）。所以只想看读到的图片、不想被文本结果刷屏时：总开关「工具结果」打开，子选项只勾「图片」；全不勾 = 工具结果一条都不发；

- `subagentDetails` 是子代理自己的类型过滤（同样的取值，空 = 子代理什么都不发）。子代理的事件落在同一话题里、带 `[sub]` 前缀、独立成轮（它的结束不翻转主对话的 ⏳）；

- `subagentToolUseDetails` / `subagentToolResultDetails` 是子代理「工具调用」/「工具结果」的子选项，与主代理的 `toolUseDetails` / `toolResultDetails` **各自独立**：子代理的 `subagentDetails` 里有对应总开关时，只有这里勾选的类别会随子代理的事件推送（归类规则相同）；缺省（没配过）= 全部类别；

## 代码结构

插件用 TypeScript（`.mts`）写，Bun 直接运行，**没有构建步骤**；`tsc --noEmit` 只做类型检查。

| 文件                | 职责 |
| ------------------- | ---- |
| `src/hooks.mts`     | 网关入口（`magpie.hooks` 指向它），持有唯一的 stream 实例 |
| `src/stream.mts`    | 钩子逻辑：轮次的开启/结束、标题、prompt / tool_result、✅ 原地翻转 |
| `src/sender.mts`    | 发送层：队列生命周期、令牌轮转、原地编辑（译文、✅ 收尾）、footer 组装 |
| `src/queue.mts`     | 每个 chat 一条 FIFO，按令牌池摊薄节奏，积压合并 |
| `src/telegram.mts`  | Bot API 客户端：重试、429、rich→plain、超长分条 |
| `src/request.mts`   | 请求侧协议解析（chat / responses / anthropic / gemini） |
| `src/reply.mts`     | 回复侧解析：内容块（含内嵌图片）、usage、轮次结束判定、截断与错误 |
| `src/translate.mts` | 英文检测与翻译：经网关 `/v1/systemone` 让决策模型先做敏感信息检查，再经 `/v1/chat/completions` 把思考和回答翻成简体中文，译文到后原地编辑消息 |
| `src/media.mts`     | 内嵌图片读取：data: URL、base64 类型嗅探（请求侧与回复侧共用） |
| `src/options.mts`   | 设置的默认值与归一化 |
| `src/targets.mts`   | 发送目标与令牌池的选择（默认 / 按 key 覆盖） |
| `src/footer.mts`    | 页脚渲染 |
| `src/debug.mts`     | JSONL 抓包式调试日志 |
| `page/`             | 设置页（原生 JS，无构建） |

## 调试

打开设置页的「调试日志」（或 `"debug": true`），事件写进 `debugFile`（默认 `magpie-telegram-stream.jsonl`）——**抓包式**，不做加工：原始的东西原样嵌入，不发明事件类型、不转述错误。

每行一个 `{"ts","type",…}`，`type` 只有五种：

| type    | 内容 |
| ------- | ---- |
| `hook`  | 网关交给钩子的东西：`{hook, ctx, body}`——`hook` 是 `onRequest`/`onResponse`，`ctx` 是网关上下文原样，`body` 是请求/回复原样 |
| `call`  | 发给 Telegram 的 Bot API 调用：`{method, params}`——`params` 就是 POST 的 body 原文 |
| `reply` | Telegram 的响应：`{method, status, body}`——失败原因就是 `body.description`，不用另抄 |
| `skip`  | 决定不发：`{where, why}`（`disabled`、`subagent`、`compacting`、`no topic for this key`…） |
| `error` | 钩子吞掉的异常：`{where, error}` |

重试、rich→plain 降级都不需要专门的事件：一次发送就是一组或多组 `call`→`reply`，等了几秒看相邻两行的 `ts` 差，为什么等看上一行 `reply.body.parameters.retry_after`。

- 路径：相对路径落在 magpie 的配置目录（`XDG_CONFIG_HOME/magpie`，host 进程的工作目录，`settings.json` 旁边）。官方 Docker 镜像里 `XDG_CONFIG_HOME=/config`，即容器内 `/config/magpie/`——挂载了 `~/Docker/magpie:/config` 的话，宿主机上就是 `~/Docker/magpie/magpie-telegram-stream.jsonl`，不用额外挂卷；留空 = 不记。**不写 `docker logs`**（唯一的 stderr 输出是文件写不进去时的一行 warn）；
- 上限：`debugFileMax`（MiB，默认 10，设置页可改）与 `debugFileKeep`（保留文件数，默认 5，含当前文件）——文件超过 `debugFileMax` 时改名为 `<文件名>.1`，更早的分片依次后移（`.2`、`.3`…），超出 `debugFileKeep` 的那个自动删除，防止占满 VPS 磁盘；
- 典型查询：

```sh
jq -c 'select(.type=="reply" and .body.ok==false)' stream.jsonl   # 所有失败
jq -c 'select(.status==429)' stream.jsonl                          # 限流
jq -c 'select(.ctx.session=="s1")' stream.jsonl                    # 一个会话的完整来回
jq -c 'select(.type=="skip")' stream.jsonl                         # 为什么没发
```

## 与 htb 的关系

htb（`~/Projects/herdr/herdr-telegram-bridge`）tail 本机 transcript，覆盖**这台机器上所有** Claude Code 会话（含不走网关的）。本插件跑在网关侧，覆盖**所有走网关的客户端**（包括别的机器），但只看得到经网关的流量。两者可并存；话题绑定本插件靠 key、htb 靠每台设备自己的 `topic_id`。

## 权衡

- **对话标识**：`ctx.session`（Claude Code 的 `X-Magpie-Session`，或 magpie 从对话开头推导的稳定 id）——比 htb 的「文件 = 会话」更准，但 magpie 重启后钩子的内存状态清空（进行中的一轮不发 ✅，下轮恢复）；
- **标题**：网关看不到 transcript 的 `ai-title` 行，用首条用户消息代替；
- **token 在 footer 而非单独字段**：和 htb 相同的观感。

## 测试

```sh
bun run test   # bun test && tsc --noEmit
```

钩子按网关调用方式跑，fetch 全程假造：无网络、无账号。覆盖：每块一条消息、默认目标 / 按 key 覆盖、令牌轮转、✅ 编辑复用发送令牌、按令牌池摊薄节奏、无目标丢弃、子代理跳过、tool 回复不结束轮次、失败 ❌、details 门禁、429 独立预算（等满 5 次仍失败才放弃）、debug 开关（关时零输出；开时 hook/call/reply 三类行、ctx 与 params 原样、不写 stderr）、debugFileMax 可配置与超限重写、子代理独立类型过滤与 [sub] 标记、footer 零值藏段与 K 缩写、超长分条、同 chat 保序（429 卡住时不超车）、跨 chat 并行、积压合并、原地翻转、edit 拒绝回退、续接会话标题、只含 emoji 的 footer 行消失、英文思考/回答经网关翻译（中文、代码、工具调用不翻；图像模型的请求按 modalities 不翻；先发原文、译文到后原地编辑；译文晚于 ✅ 收尾也保留 ✅；翻译请求以流式发出、按 SSE 分块读取；翻译失败保持原文；翻译调用被自己的钩子跳过；翻译前的决策模型检查：命中敏感信息或检查失败/超时/回答不可读时不调用翻译模型，放行时才翻译）。

## License

MIT
