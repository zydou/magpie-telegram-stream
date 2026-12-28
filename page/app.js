// The stream's page: the plugin's options, edited without touching a file.
// Everything is drawn from the saved options and written back whole, so a
// field this page has no box for (the footer format, when left default) is
// kept as it was. The top switch is the `enabled` option; it saves at once,
// only itself.
(function () {
  "use strict"
  var root = document.getElementById("root")

  var DEFAULTS = {
    enabled: true, debug: false, debugFile: "magpie-telegram-stream.jsonl", debugFileMax: 10, debugFileKeep: 5, server: "https://api.telegram.org", proxy: "",
    chat: { chatId: 0, topicId: 0 }, tokens: [], keys: {},
    details: ["prompt", "thinking", "text", "tool_use", "tool_result", "error", "truncated", "turn_done"],
    toolUseDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "others"],
    toolResultDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"],
    subagentDetails: [],
    subagentToolUseDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "others"],
    subagentToolResultDetails: ["read", "bash", "edit", "write", "glob", "grep", "web", "agent", "skill", "toolsearch", "mcp", "image", "others"],
    minInterval: 1000, globalInterval: 33,
    footerFormat: "📝{title}\n{status}{key_name} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}",
    titleChars: 30,
    translateModel: "", translateGuardModel: "", translateTimeout: 60,
    translatePrompt: "Translate the message into Simplified Chinese. Keep Markdown, code blocks, inline code, URLs, file paths, command lines and identifiers exactly as they are. Reply with the translation alone, with no explanation and no quotes around it.",
  }
  // the subagent section reuses these, leaving "subagent" out: it has no
  // meaning there (that list is what a subagent sends)
  var DETAILS = [
    ["prompt", "用户提问"],
    ["thinking", "思考过程"],
    ["text", "回答文本"],
    ["tool_use", "工具调用"],
    ["tool_result", "工具结果"],
    ["error", "错误信息"],
    ["truncated", "截断提示"],
    ["turn_done", "完成提示"],
  ]
  // the tool-call and tool-result sub-options, each a family of tool names:
  // "image" is not a name — it matches any result carrying pictures,
  // whichever tool made it, so calls have no such kind
  var TOOL_KINDS = [
    ["read", "Read"],
    ["bash", "Bash"],
    ["edit", "编辑文件"],
    ["write", "写入文件"],
    ["glob", "文件匹配"],
    ["grep", "内容搜索"],
    ["web", "网页"],
    ["agent", "Agent 工具"],
    ["skill", "技能"],
    ["toolsearch", "工具搜索"],
    ["mcp", "MCP"],
    ["image", "图片"],
    ["others", "其他工具"],
  ]
  var CALL_KINDS = TOOL_KINDS.filter(function (k) { return k[0] !== "image" })
  // normKinds: a kind list as the page shows it — the known kinds only; a
  // missing list means all of them (older configs)
  function normKinds(v, list) {
    var all = list.map(function (k) { return k[0] })
    if (!Array.isArray(v)) return all
    return all.filter(function (k) { return v.map(String).indexOf(k) >= 0 })
  }

  var saved = null // the options as the plugin has them
  var draft = null // what the page shows
  var note = ["", false]
  var busy = false

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  var same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b) }
  var dirty = function () { return !same(draft, saved) }
  function change() { note = ["", false]; renderBar() }

  function fill(o) {
    var r = Object.assign({}, DEFAULTS, o && typeof o === "object" ? o : {})
    r.chat = normTarget(r.chat)
    r.tokens = Array.isArray(r.tokens) ? r.tokens.map(String).map(function (x) { return x.trim() }).filter(Boolean) : []
    r.keys = normKeys(r.keys)
    r.details = Array.isArray(r.details) ? r.details.map(String) : []
    r.toolUseDetails = normKinds(o && o.toolUseDetails, CALL_KINDS)
    r.toolResultDetails = normKinds(o && o.toolResultDetails, TOOL_KINDS)
    r.subagentDetails = Array.isArray(r.subagentDetails) ? r.subagentDetails.map(String) : []
    r.subagentToolUseDetails = normKinds(o && o.subagentToolUseDetails, CALL_KINDS)
    r.subagentToolResultDetails = normKinds(o && o.subagentToolResultDetails, TOOL_KINDS)
    r.minInterval = Number(r.minInterval) >= 0 ? Number(r.minInterval) : 1000
    r.globalInterval = Number(r.globalInterval) >= 0 ? Number(r.globalInterval) : 33
    r.titleChars = Number(r.titleChars) >= 0 ? Math.floor(Number(r.titleChars)) : 30
    r.translateModel = typeof r.translateModel === "string" ? r.translateModel.trim() : ""
    r.translateGuardModel = typeof r.translateGuardModel === "string" ? r.translateGuardModel.trim() : ""
    r.translateTimeout = Number(r.translateTimeout) > 0 ? Number(r.translateTimeout) : 60
    r.translatePrompt = typeof r.translatePrompt === "string" && r.translatePrompt.trim() ? r.translatePrompt.trim() : DEFAULTS.translatePrompt
    return r
  }
  function normTarget(c) {
    c = c && typeof c === "object" && !Array.isArray(c) ? c : {}
    var chatId = c.chatId
    if (typeof chatId === "string") { chatId = chatId.trim(); if (/^-?\d+$/.test(chatId)) chatId = Number(chatId) }
    else chatId = Number(chatId) || 0
    return { chatId: chatId === "" ? 0 : chatId, topicId: Number(c.topicId) || 0 }
  }
  function normKeys(k) {
    var out = {}
    if (!k || typeof k !== "object" || Array.isArray(k)) return out
    Object.keys(k).forEach(function (name) {
      var v = k[name] && typeof k[name] === "object" ? k[name] : {}
      var e = {}
      if (v.chat) e.chat = normTarget(v.chat)
      if (Array.isArray(v.tokens)) e.tokens = v.tokens.map(String).map(function (x) { return x.trim() }).filter(Boolean)
      out[name] = e
    })
    return out
  }

  function toggle(on, label, fn) {
    var b = el("button", "switch")
    b.type = "button"
    b.setAttribute("role", "switch")
    b.setAttribute("aria-checked", on ? "true" : "false")
    b.setAttribute("aria-label", label)
    b.addEventListener("click", function () {
      var next = b.getAttribute("aria-checked") !== "true"
      b.setAttribute("aria-checked", next ? "true" : "false")
      fn(next)
    })
    return b
  }

  function textRow(label, key, kind, placeholder) {
    var row = el("div", "row")
    var id = "f" + key
    var lab = el("label", "", label)
    lab.htmlFor = id
    var inp = el("input")
    inp.id = id
    inp.type = kind === "secret" ? "password" : kind === "number" ? "number" : "text"
    inp.autocomplete = "off"
    inp.spellcheck = false
    if (placeholder) inp.placeholder = placeholder
    if (kind === "number") inp.min = "0"
    inp.value = draft[key] == null ? "" : String(draft[key])
    inp.addEventListener("input", function () {
      var v = inp.value.trim()
      if (v === "") draft[key] = kind === "number" ? 0 : ""
      else if (kind === "number") draft[key] = Number(v) || 0
      else draft[key] = v
      change()
    })
    row.append(lab, inp)
    return row
  }
  function areaRow(label, key, placeholder) {
    var row = el("div", "row col")
    var id = "f" + key
    var lab = el("label", "", label)
    lab.htmlFor = id
    var inp = el("textarea")
    inp.id = id
    inp.rows = 3
    inp.spellcheck = false
    if (placeholder) inp.placeholder = placeholder
    inp.value = draft[key] == null ? "" : String(draft[key])
    inp.addEventListener("input", function () { draft[key] = inp.value; change() })
    row.append(lab, inp)
    return row
  }
  function checkRow(label, on, fn) {
    var row = el("div", "row")
    row.append(el("span", "name", label), toggle(on, label, fn))
    return row
  }

  // tool calls and results are groups: the master switch, then the kinds to
  // stream beneath it. The kinds stay editable while the master is off,
  // dimmed.
  function kindRows(detailsKey, detail, kindsKey, label, kinds, hint) {
    var wrap = el("div")
    var sub = el("div", "subgroup")
    var on = function () { return draft[detailsKey].includes(detail) }
    var mark = function () { sub.classList.toggle("off", !on()) }
    wrap.appendChild(checkRow(label, on(), function (v) {
      draft[detailsKey] = v ? draft[detailsKey].concat(detail) : draft[detailsKey].filter(function (x) { return x !== detail })
      mark(); change()
    }))
    kinds.forEach(function (k) {
      var row = el("div", "row sub")
      row.append(el("span", "name", k[1]), toggle(draft[kindsKey].includes(k[0]), k[1], function (v) {
        draft[kindsKey] = v
          ? draft[kindsKey].concat(k[0]).filter(function (x, i, a) { return a.indexOf(x) === i })
          : draft[kindsKey].filter(function (x) { return x !== k[0] })
        change()
      }))
      sub.appendChild(row)
    })
    mark()
    wrap.appendChild(sub)
    wrap.appendChild(el("div", "row hint", hint))
    return wrap
  }

  // a token pool, one masked token a row: each row is a password input with
  // its own Remove, and Add token appends one. Rows live in the draft as
  // typed, empty ones included, so clearing a field never drops its row;
  // save trims the empties out.
  function tokensRow(label, list, fn, placeholder) {
    var row = el("div", "row col")
    row.appendChild(el("label", "", label))
    var box = el("div", "tokens")
    row.appendChild(box)
    var vals = list.slice()
    function draw(focusLast) {
      box.textContent = ""
      vals.forEach(function (v, i) {
        var line = el("div", "token")
        var inp = el("input")
        inp.type = "password"
        inp.autocomplete = "off"
        inp.spellcheck = false
        if (placeholder) inp.placeholder = placeholder
        inp.value = v
        inp.addEventListener("input", function () { vals[i] = inp.value; fn(vals); change() })
        var rm = el("button", "quiet", "删除")
        rm.type = "button"
        rm.addEventListener("click", function () { vals.splice(i, 1); fn(vals); change(); draw() })
        line.append(inp, rm)
        box.appendChild(line)
      })
      var add = el("button", "quiet add", "+ " + "添加令牌")
      add.type = "button"
      add.addEventListener("click", function () { vals.push(""); fn(vals); change(); draw(true) })
      box.appendChild(add)
      if (focusLast) {
        var ins = box.querySelectorAll("input")
        if (ins.length) ins[ins.length - 1].focus()
      }
    }
    draw()
    return row
  }

  // the target (a user, a channel, or a group, optionally a topic), as three
  // fields: chat id / @name, topic id, and a label
  // targetFields: a chat ID and a topic. `present` shows an explicit 0 as 0
  // instead of a blank field, so a key can tell "0 = drop this key" from
  // "blank = use the default".
  function targetFields(target, onChange, present) {
    var wrap = el("div", "row trow")
    var cid = el("input")
    cid.type = "text"
    cid.autocomplete = "off"
    cid.spellcheck = false
    cid.placeholder = "聊天 ID 或 @频道"
    cid.value = target.chatId === 0 && !present ? "" : String(target.chatId)
    var tid = el("input")
    tid.type = "number"
    tid.min = "0"
    tid.placeholder = "话题 ID（0/1 = 默认话题）"
    tid.value = String(target.topicId || "")
    cid.addEventListener("input", function () {
      var v = cid.value.trim()
      target.chatId = v === "" ? 0 : (/^-?\d+$/.test(v) ? Number(v) : v)
      onChange(v)
    })
    tid.addEventListener("input", function () { target.topicId = Number(tid.value) || 0; onChange(cid.value.trim()) })
    wrap.append(cid, tid)
    return wrap
  }

  // one gateway key's override row: a name, an optional own target, optional
  // own tokens. Blank fields fall back to the defaults.
  function keyRow(name) {
    var row = el("div", "row col keyrow")
    var head = el("div", "row")
    var name0 = el("input")
    name0.type = "text"
    name0.autocomplete = "off"
    name0.spellcheck = false
    name0.placeholder = "4090"
    name0.value = name
    var rm = el("button", "quiet", "删除")
    rm.type = "button"
    rm.addEventListener("click", function () { delete draft.keys[name]; change(); render() })
    head.append(el("span", "name", "网关密钥"), name0, rm)
    var entry = draft.keys[name] || {}
    var body = el("div", "col")
    body.appendChild(el("div", "row hint", "留空即使用默认值。目标填 0 表示这个密钥不发送。"))
    var chat = normTarget(entry.chat || { chatId: 0, topicId: 0 })
    body.appendChild(el("span", "name", "发送目标（可选）"))
    body.appendChild(targetFields(chat, function (raw) {
      if (raw === "") delete draft.keys[name].chat
      else draft.keys[name] = Object.assign({}, draft.keys[name], { chat: normTarget(chat) })
      change()
    }, entry.chat != null))
    body.appendChild(tokensRow("令牌（可选）", Array.isArray(entry.tokens) ? entry.tokens : [], function (list) {
      draft.keys[name] = Object.assign({}, draft.keys[name], { tokens: list })
    }, "123456:ABC…"))
    name0.addEventListener("input", function () {
      var old = draft.keys
      var v = name0.value.trim()
      if (v !== name) { old[v] = old[name]; delete old[name]; name = v; change() }
    })
    row.append(head, body)
    return row
  }

  var bar = el("div", "bar")
  function renderBar() {
    bar.textContent = ""
    var d = dirty()
    var s = el("span", "status" + (note[1] ? " error" : ""), note[0] || (d ? "有未保存的更改" : ""))
    var b = el("button", "primary", "保存")
    b.type = "button"
    b.disabled = !d || busy
    b.addEventListener("click", function () { save(draft, true) })
    bar.append(s, b)
  }

  // trim: token rows are kept as typed while editing; empty ones must not
  // reach the plugin
  function trim(o) {
    var r = Object.assign({}, o)
    r.tokens = (Array.isArray(r.tokens) ? r.tokens : []).map(function (x) { return String(x).trim() }).filter(Boolean)
    var keys = {}
    Object.keys(r.keys || {}).forEach(function (n) {
      var k = Object.assign({}, r.keys[n])
      var t = (Array.isArray(k.tokens) ? k.tokens : []).map(function (x) { return String(x).trim() }).filter(Boolean)
      if (t.length) k.tokens = t
      else delete k.tokens
      keys[n] = k
    })
    r.keys = keys
    return r
  }

  function save(next, full) {
    next = trim(next)
    busy = true; renderBar()
    return window.magpie.options.set(next).then(function (got) {
      saved = fill(got)
      if (full) draft = fill(got)
      note = ["已保存", false]
    }).catch(function () {
      note = ["保存失败", true]
    }).then(function () { busy = false; if (full) render(); else renderBar() })
  }

  function render() {
    root.textContent = ""
    var head = el("header")
    head.appendChild(el("h1", "", "Telegram 实时流"))
    head.appendChild(toggle(draft.enabled !== false, "开启推送", function (v) {
      draft.enabled = v
      save(Object.assign({}, saved, { enabled: v }), false)
    }))
    root.appendChild(head)

    var conn = el("section")
    var ch = el("div", "head")
    ch.appendChild(el("h2", "", "Telegram"))
    conn.appendChild(ch)
    var box = el("div", "box")
    box.appendChild(textRow("API 服务器", "server", "text", "https://api.telegram.org"))
    box.appendChild(textRow("代理", "proxy", "text", "socks5://127.0.0.1:1080"))
    box.appendChild(el("div", "row hint", "留空 = 跟随网关的代理（网关没设则直连）。填 http/https/socks5 地址，或填 direct 强制直连（忽略网关代理）。账号密码写成 user:pass@host。"))
    box.appendChild(el("span", "name", "默认发送目标（可以是用户、频道或群组。群组若开启话题，再填话题 ID。）"))
    // the fields mutate this object in place; the draft takes a normalized
    // copy each time, so keep handing them the same one (a fresh
    // draft.chat would orphan them after the first keystroke)
    var chat = draft.chat
    box.appendChild(targetFields(chat, function () { draft.chat = normTarget(chat); change() }))
    box.appendChild(el("div", "row hint", "聊天 ID 填 0 时，没有单独目标的密钥不发送。"))
    box.appendChild(tokensRow("Bot 令牌", draft.tokens, function (list) { draft.tokens = list }, "123456:ABC…"))
    if (!draft.tokens.length) box.appendChild(el("div", "row", "还没填 token，不会推送任何消息。"))
    conn.appendChild(box)
    root.appendChild(conn)

    var tp = el("section")
    var th = el("div", "head")
    th.appendChild(el("h2", "", "按密钥覆盖"))
    var add = el("button", "primary", "添加密钥")
    add.type = "button"
    add.addEventListener("click", function () {
      var n = 1
      while (draft.keys["key" + n]) n++
      draft.keys["key" + n] = {}
      change(); render()
    })
    th.appendChild(add)
    tp.appendChild(th)
    var tbox = el("div", "box")
    tbox.appendChild(el("div", "row hint", "没有覆盖的密钥使用默认的目标和令牌。"))
    var names = Object.keys(draft.keys)
    names.forEach(function (n) { tbox.appendChild(keyRow(n)) })
    tp.appendChild(tbox)
    root.appendChild(tp)

    var st = el("section")
    var sh = el("div", "head")
    sh.appendChild(el("h2", "", "主代理"))
    st.appendChild(sh)
    var sbox = el("div", "box")
    DETAILS.forEach(function (d) {
      if (d[0] === "tool_use") { sbox.appendChild(kindRows("details", "tool_use", "toolUseDetails", "工具调用", CALL_KINDS, "只推送勾选的类别。")); return }
      if (d[0] === "tool_result") { sbox.appendChild(kindRows("details", "tool_result", "toolResultDetails", "工具结果", TOOL_KINDS, "只推送勾选的类别。「图片」指任何携带图片的工具结果，不限于某个工具。")); return }
      sbox.appendChild(checkRow(d[1], draft.details.includes(d[0]), function (v) {
        draft.details = v ? draft.details.concat(d[0]) : draft.details.filter(function (x) { return x !== d[0] })
        change()
      }))
    })
    st.appendChild(sbox)
    root.appendChild(st)

    var ss = el("section")
    var ssh = el("div", "head")
    ssh.appendChild(el("h2", "", "子代理"))
    ss.appendChild(ssh)
    var ssbox = el("div", "box")
    ssbox.appendChild(el("div", "row hint", "子代理的事件落在同一话题里，带 [sub] 前缀。全不勾 = 子代理什么都不发。"))
    DETAILS.forEach(function (d) {
      if (d[0] === "tool_use") { ssbox.appendChild(kindRows("subagentDetails", "tool_use", "subagentToolUseDetails", "工具调用", CALL_KINDS, "只推送勾选的类别。")); return }
      if (d[0] === "tool_result") { ssbox.appendChild(kindRows("subagentDetails", "tool_result", "subagentToolResultDetails", "工具结果", TOOL_KINDS, "只推送勾选的类别。「图片」指任何携带图片的工具结果，不限于某个工具。")); return }
      ssbox.appendChild(checkRow(d[1], draft.subagentDetails.includes(d[0]), function (v) {
        draft.subagentDetails = v ? draft.subagentDetails.concat(d[0]) : draft.subagentDetails.filter(function (x) { return x !== d[0] })
        change()
      }))
    })
    ss.appendChild(ssbox)
    root.appendChild(ss)

    var tr = el("section")
    var trh = el("div", "head")
    trh.appendChild(el("h2", "", "翻译"))
    tr.appendChild(trh)
    var trbox = el("div", "box")
    trbox.appendChild(textRow("翻译模型（留空 = 关闭）", "translateModel", "text", "openai/gpt-5.5"))
    trbox.appendChild(textRow("敏感信息检查模型（决策模型 ID，留空 = 不检查）", "translateGuardModel", "text", "group/decision"))
    trbox.appendChild(el("div", "row hint", "填一个可信、零数据留存的决策模型（经网关 /v1/systemone 调用）。待翻译的文本先问它是否含真实、可用的密钥等凭证（占位符、示例、fake 值不算）：概率 ≥ 0.5、检查失败或超时都不发给翻译模型，保持原文。"))
    trbox.appendChild(textRow("翻译空闲超时（秒）", "translateTimeout", "number", "60"))
    trbox.appendChild(areaRow("翻译系统提示词（留空 = 默认）", "translatePrompt", DEFAULTS.translatePrompt))
    trbox.appendChild(el("div", "row hint", "每次翻译随请求发送的系统提示词；留空使用内置默认。"))
    trbox.appendChild(el("div", "row hint", "英文的思考和回答先以原文立即发出，网关翻译完成后原地改成简体中文；工具调用和工具结果不翻译。模型写网关里的 ID，例如 provider/model 或路由组名。超时是空闲超时：只要流里还有输出（思考、正文都算），就不算卡住；连续这么多秒没有任何输出才放弃，保持原文。"))
    tr.appendChild(trbox)
    root.appendChild(tr)

    var ft = el("section")
    var fh = el("div", "head")
    fh.appendChild(el("h2", "", "页脚"))
    ft.appendChild(fh)
    var fbox = el("div", "box")
    fbox.appendChild(areaRow("页脚格式", "footerFormat", DEFAULTS.footerFormat))
    fbox.appendChild(textRow("标题长度（字符数，0 = 不显示）", "titleChars", "number", "30"))
    fbox.appendChild(el("div", "row hint", "{title} 是最新一条用户输入的开头，按这里设定的字符数截取；0 表示留空。"))
    fbox.appendChild(el("div", "row hint", "可用字段：{status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}。整行字段全空时该行消失（连同一行的 emoji）。"))
    ft.appendChild(fbox)
    root.appendChild(ft)

    var sq = el("section")
    var sqh = el("div", "head")
    sqh.appendChild(el("h2", "", "发送节奏"))
    sq.appendChild(sqh)
    var sqbox = el("div", "box")
    sqbox.appendChild(textRow("单聊天间隔（毫秒，0 = 关闭）", "minInterval", "number", "1000"))
    sqbox.appendChild(textRow("所有聊天总间隔（毫秒，0 = 关闭）", "globalInterval", "number", "33"))
    sqbox.appendChild(el("div", "row hint", "Telegram 限制每个 bot 在每个聊天约每秒 1 条；话题共享聊天的配额，但每个令牌各有各的配额。一个聊天用 N 个令牌时，实际间隔为「单聊天间隔 ÷ N」。同一聊天的消息按序发出；所有聊天共享第二个间隔。积压的聊天会把连续的工具调用合并成一条消息。"))
    sq.appendChild(sqbox)
    root.appendChild(sq)

    var dg = el("section")
    var dh = el("div", "head")
    dh.appendChild(el("h2", "", "调试"))
    dg.appendChild(dh)
    var dbox = el("div", "box")
    dbox.appendChild(checkRow("调试日志", draft.debug === true, function (v) { draft.debug = v; change() }))
    dbox.appendChild(textRow("调试日志文件", "debugFile", "text", "magpie-telegram-stream.jsonl"))
    dbox.appendChild(textRow("文件大小上限（MiB）", "debugFileMax", "number", "10"))
    dbox.appendChild(textRow("保留文件数", "debugFileKeep", "number", "5"))
    dbox.appendChild(el("div", "row hint", "JSONL，每行一个 {ts, type, …} 对象；超过上面的上限时文件变成 .1，更早的分片依次后移，超出上面文件数的那个被删除。相对路径落在 magpie 配置目录。"))
    dg.appendChild(dbox)
    root.appendChild(dg)

    root.appendChild(bar)
    renderBar()
  }

  window.magpie.ready.then(function () { return window.magpie.options.get() }).then(function (o) {
    saved = fill(o); draft = fill(o); render()
  }).catch(function () {
    root.textContent = "读取设置失败"
  })
})()
