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

- **每个事件一条消息**：💭 thinking、⏳ 回答、🔧 工具调用（参数全量 JSON 围栏，绝不截断）；超长自动在换行处分条；
- **完成 = 原地编辑**：回复不再要工具即一轮结束（`turn.mjs` 的判定——压缩、后台 agent、进度标签都不误判），本轮最后一条 ⏳ 消息被 `editMessageText` 原地改成 ✅——emoji 翻转、页脚刷新为最终 token 数并附上用时，**手机上不多一条通知**；编辑被拒（消息已删、超 48h）才补发一条 ✅。失败轮次（❌）没有 ⏳ 可翻，直接发 ❌ 消息；
- **footer 带本轮 token 用量**（回复原生 usage，精确值）：`⬆️1.2K ⚡️45 ⬇️340`，完成编辑时刷新为最终值并附用时（`📁proj · 12 min`）；零值连标签一起消失，≥1000 缩写 K 去掉 .0；
- **key → 话题绑定**：每个客户端用不同 gateway key，`topics` 表把 key 名映射到超级群的话题 id；没映射的 key 走 `defaultTopic`（0 = 直接丢弃）；
- **子代理（`ctx.kind === "subagent"`）不进流**——它们的事件属于主对话；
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
  "server": "https://api.telegram.org",   // 自定义端点，如本地 Bot API server
  "token": "123456:ABC…",                  // bot token（@BotFather）
  "chatId": -1001234567890,                // 超级群 id（-100 开头，Topics 已开启）
  "topics": { "4090": 3, "mac": 5 },       // gateway key 名 → 话题 id
  "defaultTopic": 0,                       // 没映射的 key：0 = 丢弃
  "details": ["thinking", "text", "tool_use", "turn_done"],
  "footerFormat": "{emoji}【{title}】\n🖥{device} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}"
}
```

- `topics` 的键是 gateway key 的**名字**（Gateway keys 列表里那个，也接受 id）；
- footer 字段：`emoji`、`title`（会话第一条用户消息的前 30 字）、`device`（key 名）、`folder`（cwd 的末段）、`session`、`cwd`，加三个 token 占位符；整行字段全空时该行消失，`【】` 包空值时括号消失；
- `details` 的 `turn_done` 只管「没有 ⏳ 可翻时的 ❌/✅ 兜底消息」；正常完成总是走原地编辑（`text` 关掉时也走兜底）。

## 与 htb 的关系

htb（`~/Projects/herdr/herdr-telegram-bridge`）tail 本机 transcript，覆盖**这台机器上所有** Claude Code 会话（含不走网关的）。本插件跑在网关侧，覆盖**所有走网关的客户端**（包括别的机器），但只看得到经网关的流量。两者可并存；话题绑定本插件靠 key、htb 靠每台设备自己的 `topic_id`。

## 权衡

- **对话标识**：`ctx.session`（Claude Code 的 `X-Magpie-Session`，或 magpie 从对话开头推导的稳定 id）——比 htb 的「文件 = 会话」更准，但 magpie 重启后钩子的内存状态清空（进行中的一轮不发 ✅，下轮恢复）；
- **标题**：网关看不到 transcript 的 `ai-title` 行，用首条用户消息代替；
- **token 在 footer 而非单独字段**：和 htb 相同的观感。

## 测试

```sh
bun test
```

钩子按网关调用方式跑，fetch 全程假造：无网络、无账号。覆盖：每块一条消息、key→topic 映射、无映射 key 丢弃、defaultTopic、子代理跳过、tool 回复不结束轮次、失败 ❌、details 门禁、429 等待重试、footer 零值藏段与 K 缩写、超长分条。

## License

MIT
