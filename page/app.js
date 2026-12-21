// The stream's page: the plugin's options, edited without touching a file.
// Everything is drawn from the saved options and written back whole, so a
// field this page has no box for (the footer format, when left default) is
// kept as it was. The top switch is the `enabled` option; it saves at once,
// only itself.
(function () {
  "use strict"
  var t = window.NotifyI18n.t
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
    translateModel: "", translateTimeout: 60,
    translatePrompt: "Translate the message into Simplified Chinese. Keep Markdown, code blocks, inline code, URLs, file paths, command lines and identifiers exactly as they are. Reply with the translation alone, with no explanation and no quotes around it.",
  }
  // the subagent section reuses these, leaving "subagent" out: it has no
  // meaning there (that list is what a subagent sends)
  var DETAILS = [
    ["prompt", "Prompt"],
    ["thinking", "Thinking"],
    ["text", "Text"],
    ["tool_use", "Tool calls"],
    ["tool_result", "Tool results"],
    ["error", "Errors"],
    ["truncated", "Truncation"],
    ["turn_done", "Done note"],
  ]
  // the tool-call and tool-result sub-options, each a family of tool names:
  // "image" is not a name — it matches any result carrying pictures,
  // whichever tool made it, so calls have no such kind
  var TOOL_KINDS = [
    ["read", "Read"],
    ["bash", "Bash"],
    ["edit", "Edit"],
    ["write", "Write"],
    ["glob", "Glob"],
    ["grep", "Grep"],
    ["web", "Web"],
    ["agent", "Agent"],
    ["skill", "Skill"],
    ["toolsearch", "ToolSearch"],
    ["mcp", "MCP"],
    ["image", "Images"],
    ["others", "Other tools"],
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
    var lab = el("label", "", t(label))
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
    var lab = el("label", "", t(label))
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
    row.append(el("span", "name", t(label)), toggle(on, t(label), fn))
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
      row.append(el("span", "name", t(k[1])), toggle(draft[kindsKey].includes(k[0]), t(k[1]), function (v) {
        draft[kindsKey] = v
          ? draft[kindsKey].concat(k[0]).filter(function (x, i, a) { return a.indexOf(x) === i })
          : draft[kindsKey].filter(function (x) { return x !== k[0] })
        change()
      }))
      sub.appendChild(row)
    })
    mark()
    wrap.appendChild(sub)
    wrap.appendChild(el("div", "row hint", t(hint)))
    return wrap
  }

  // a token pool, one masked token a row: each row is a password input with
  // its own Remove, and Add token appends one. Rows live in the draft as
  // typed, empty ones included, so clearing a field never drops its row;
  // save trims the empties out.
  function tokensRow(label, list, fn, placeholder) {
    var row = el("div", "row col")
    row.appendChild(el("label", "", t(label)))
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
        var rm = el("button", "quiet", t("Remove"))
        rm.type = "button"
        rm.addEventListener("click", function () { vals.splice(i, 1); fn(vals); change(); draw() })
        line.append(inp, rm)
        box.appendChild(line)
      })
      var add = el("button", "quiet add", "+ " + t("Add token"))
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
    cid.placeholder = t("Chat ID or @channel")
    cid.value = target.chatId === 0 && !present ? "" : String(target.chatId)
    var tid = el("input")
    tid.type = "number"
    tid.min = "0"
    tid.placeholder = t("Topic ID (0/1 = General)")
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
    var rm = el("button", "quiet", t("Remove"))
    rm.type = "button"
    rm.addEventListener("click", function () { delete draft.keys[name]; change(); render() })
    head.append(el("span", "name", t("Gateway key")), name0, rm)
    var entry = draft.keys[name] || {}
    var body = el("div", "col")
    body.appendChild(el("div", "row hint", t("Leave a field blank to use the default. A target of 0 drops this key's stream.")))
    var chat = normTarget(entry.chat || { chatId: 0, topicId: 0 })
    body.appendChild(el("span", "name", t("Target (optional)")))
    body.appendChild(targetFields(chat, function (raw) {
      if (raw === "") delete draft.keys[name].chat
      else draft.keys[name] = Object.assign({}, draft.keys[name], { chat: normTarget(chat) })
      change()
    }, entry.chat != null))
    body.appendChild(tokensRow("Tokens (optional)", Array.isArray(entry.tokens) ? entry.tokens : [], function (list) {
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
    var s = el("span", "status" + (note[1] ? " error" : ""), note[0] || (d ? t("Unsaved changes") : ""))
    var b = el("button", "primary", t("Save"))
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
      note = [t("Saved"), false]
    }).catch(function () {
      note = [t("Could not save"), true]
    }).then(function () { busy = false; if (full) render(); else renderBar() })
  }

  function render() {
    root.textContent = ""
    var head = el("header")
    head.appendChild(el("h1", "", t("Telegram Stream")))
    head.appendChild(toggle(draft.enabled !== false, t("Stream on"), function (v) {
      draft.enabled = v
      save(Object.assign({}, saved, { enabled: v }), false)
    }))
    root.appendChild(head)

    var conn = el("section")
    var ch = el("div", "head")
    ch.appendChild(el("h2", "", t("Telegram")))
    conn.appendChild(ch)
    var box = el("div", "box")
    box.appendChild(textRow("API server", "server", "text", "https://api.telegram.org"))
    box.appendChild(textRow("Proxy", "proxy", "text", "socks5://127.0.0.1:1080"))
    box.appendChild(el("div", "row hint", t("Blank = the gateway's proxy (or direct if none). An http/https/socks5 URL, or \"direct\" to always go direct. Credentials: user:pass@host.")))
    box.appendChild(el("span", "name", t("Default target (a user, a channel, or a group; for a forum group, set the topic too)")))
    // the fields mutate this object in place; the draft takes a normalized
    // copy each time, so keep handing them the same one (a fresh
    // draft.chat would orphan them after the first keystroke)
    var chat = draft.chat
    box.appendChild(targetFields(chat, function () { draft.chat = normTarget(chat); change() }))
    box.appendChild(el("div", "row hint", t("Chat ID 0 sends nothing for keys without their own target.")))
    box.appendChild(tokensRow("Bot tokens", draft.tokens, function (list) { draft.tokens = list }, "123456:ABC…"))
    if (!draft.tokens.length) box.appendChild(el("div", "row", t("No token yet. Nothing is streamed.")))
    conn.appendChild(box)
    root.appendChild(conn)

    var tp = el("section")
    var th = el("div", "head")
    th.appendChild(el("h2", "", t("Per-key overrides")))
    var add = el("button", "primary", t("Add key"))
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
    tbox.appendChild(el("div", "row hint", t("A key with no override uses the default target and tokens.")))
    var names = Object.keys(draft.keys)
    names.forEach(function (n) { tbox.appendChild(keyRow(n)) })
    tp.appendChild(tbox)
    root.appendChild(tp)

    var st = el("section")
    var sh = el("div", "head")
    sh.appendChild(el("h2", "", t("Main agent")))
    st.appendChild(sh)
    var sbox = el("div", "box")
    DETAILS.forEach(function (d) {
      if (d[0] === "tool_use") { sbox.appendChild(kindRows("details", "tool_use", "toolUseDetails", "Tool calls", CALL_KINDS, "Only the checked kinds are streamed.")); return }
      if (d[0] === "tool_result") { sbox.appendChild(kindRows("details", "tool_result", "toolResultDetails", "Tool results", TOOL_KINDS, "Only the checked kinds are streamed. \"Images\" means any tool result carrying pictures, whichever tool made it.")); return }
      sbox.appendChild(checkRow(d[1], draft.details.includes(d[0]), function (v) {
        draft.details = v ? draft.details.concat(d[0]) : draft.details.filter(function (x) { return x !== d[0] })
        change()
      }))
    })
    st.appendChild(sbox)
    root.appendChild(st)

    var ss = el("section")
    var ssh = el("div", "head")
    ssh.appendChild(el("h2", "", t("Subagents")))
    ss.appendChild(ssh)
    var ssbox = el("div", "box")
    ssbox.appendChild(el("div", "row hint", t("A subagent's events share the conversation's topic and carry a [sub] tag. All off = subagents send nothing.")))
    DETAILS.forEach(function (d) {
      if (d[0] === "tool_use") { ssbox.appendChild(kindRows("subagentDetails", "tool_use", "subagentToolUseDetails", "Tool calls", CALL_KINDS, "Only the checked kinds are streamed.")); return }
      if (d[0] === "tool_result") { ssbox.appendChild(kindRows("subagentDetails", "tool_result", "subagentToolResultDetails", "Tool results", TOOL_KINDS, "Only the checked kinds are streamed. \"Images\" means any tool result carrying pictures, whichever tool made it.")); return }
      ssbox.appendChild(checkRow(d[1], draft.subagentDetails.includes(d[0]), function (v) {
        draft.subagentDetails = v ? draft.subagentDetails.concat(d[0]) : draft.subagentDetails.filter(function (x) { return x !== d[0] })
        change()
      }))
    })
    ss.appendChild(ssbox)
    root.appendChild(ss)

    var tr = el("section")
    var trh = el("div", "head")
    trh.appendChild(el("h2", "", t("Translation")))
    tr.appendChild(trh)
    var trbox = el("div", "box")
    trbox.appendChild(textRow("Translation model (empty = off)", "translateModel", "text", "openai/gpt-5.5"))
    trbox.appendChild(textRow("Translation idle timeout (s)", "translateTimeout", "number", "60"))
    trbox.appendChild(areaRow("Translation prompt (empty = default)", "translatePrompt", DEFAULTS.translatePrompt))
    trbox.appendChild(el("div", "row hint", t("The system message sent with every translation; empty uses the built-in default.")))
    trbox.appendChild(el("div", "row hint", t("English thinking and reply text go out at once in their original words, then are edited in place once the gateway's translation is ready; tool calls and results are never translated. The model is one of the gateway's, such as provider/model or a routing group's name. A translation that fails, or stays silent for longer than the timeout, leaves the original.")))
    tr.appendChild(trbox)
    root.appendChild(tr)

    var ft = el("section")
    var fh = el("div", "head")
    fh.appendChild(el("h2", "", t("Footer")))
    ft.appendChild(fh)
    var fbox = el("div", "box")
    fbox.appendChild(areaRow("Footer format", "footerFormat", DEFAULTS.footerFormat))
    fbox.appendChild(textRow("Title length (chars, 0 = no title)", "titleChars", "number", "30"))
    fbox.appendChild(el("div", "row hint", t("The {title} field is the newest user message's first words, cut at this many characters; 0 leaves it empty.")))
    fbox.appendChild(el("div", "row hint", t("Fields: {status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}. A line whose fields all render empty disappears, its emoji included.")))
    ft.appendChild(fbox)
    root.appendChild(ft)

    var sq = el("section")
    var sqh = el("div", "head")
    sqh.appendChild(el("h2", "", t("Sending")))
    sq.appendChild(sqh)
    var sqbox = el("div", "box")
    sqbox.appendChild(textRow("Gap per chat (ms, 0 = off)", "minInterval", "number", "1000"))
    sqbox.appendChild(textRow("Gap across all chats (ms, 0 = off)", "globalInterval", "number", "33"))
    sqbox.appendChild(el("div", "row hint", t("Telegram limits a chat to about 1 message a second; topics share the chat's budget. Messages of one chat go out in order, at least the first gap apart; all chats share the second. A backed-up chat merges consecutive tool calls into one message.")))
    sq.appendChild(sqbox)
    root.appendChild(sq)

    var dg = el("section")
    var dh = el("div", "head")
    dh.appendChild(el("h2", "", t("Debug")))
    dg.appendChild(dh)
    var dbox = el("div", "box")
    dbox.appendChild(checkRow("Debug log", draft.debug === true, function (v) { draft.debug = v; change() }))
    dbox.appendChild(textRow("Debug log file", "debugFile", "text", "magpie-telegram-stream.jsonl"))
    dbox.appendChild(textRow("Max size (MiB)", "debugFileMax", "number", "10"))
    dbox.appendChild(textRow("Keep files", "debugFileKeep", "number", "5"))
    dbox.appendChild(el("div", "row hint", t("JSONL, one {ts, type, …} object a line; once the file passes the size above it becomes .1, older slices shift back, and the one past the count above is deleted. Relative paths land in magpie's config folder.")))
    dg.appendChild(dbox)
    root.appendChild(dg)

    root.appendChild(bar)
    renderBar()
  }

  window.NotifyI18n.onChange(function () { if (draft) render() })
  window.magpie.ready.then(function () { return window.magpie.options.get() }).then(function (o) {
    saved = fill(o); draft = fill(o); render()
  }).catch(function () {
    root.textContent = t("Could not read the settings")
  })
})()
