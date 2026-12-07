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
    enabled: true, debug: false, debugFile: "magpie-telegram-stream.jsonl", debugFileMax: 10, server: "https://api.telegram.org", token: "", chatId: 0,
    topics: {}, defaultTopic: 0, details: ["prompt", "thinking", "text", "tool_use", "tool_result", "error", "truncated", "turn_done"], subagentDetails: [], minInterval: 1000, globalInterval: 33,
    footerFormat: "📝{title}\n{status}{key_name} 📁{folder}\n⬆️{input_tokens} ⚡️{cache_read_input_tokens} ⬇️{output_tokens}",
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
    r.topics = (r.topics && typeof r.topics === "object" && !Array.isArray(r.topics)) ? Object.assign({}, r.topics) : {}
    r.details = Array.isArray(r.details) ? r.details.map(String) : []
    r.subagentDetails = Array.isArray(r.subagentDetails) ? r.subagentDetails.map(String) : []
    r.chatId = Number(r.chatId) || 0
    r.defaultTopic = Number(r.defaultTopic) || 0
    return r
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

  // one gateway-key → topic mapping, as a row of the table
  function topicRow(name, i) {
    var row = el("div", "row trow")
    var lab = el("label", "", t("Gateway key"))
    var name0 = el("input")
    name0.type = "text"
    name0.autocomplete = "off"
    name0.spellcheck = false
    name0.placeholder = "4090"
    name0.value = name
    var tid = el("input")
    tid.type = "number"
    tid.min = "0"
    tid.placeholder = "3"
    tid.value = String(draft.topics[name] ?? "")
    var rm = el("button", "quiet", t("Remove"))
    rm.type = "button"
    rm.addEventListener("click", function () { delete draft.topics[name]; change(); render() })
    name0.addEventListener("input", function () {
      var old = draft.topics
      delete old[name]
      name = name0.value.trim()
      if (name) old[name] = Number(tid.value) || 0
      change()
    })
    tid.addEventListener("input", function () { if (name) draft.topics[name] = Number(tid.value) || 0; change() })
    row.append(lab, name0, tid, rm)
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

  function save(next, full) {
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
    box.appendChild(textRow("Bot token", "token", "secret", "123456:ABC…"))
    box.appendChild(textRow("Chat ID", "chatId", "number", "-1001234567890"))
    box.appendChild(textRow("API server", "server", "text", "https://api.telegram.org"))
    if (!draft.token || !draft.chatId) box.appendChild(el("div", "row", t("No token yet. Nothing is streamed.")))
    conn.appendChild(box)
    root.appendChild(conn)

    var tp = el("section")
    var th = el("div", "head")
    th.appendChild(el("h2", "", t("Topics")))
    var add = el("button", "primary", t("Add key"))
    add.type = "button"
    add.addEventListener("click", function () {
      var n = 1
      while (draft.topics["key" + n]) n++
      draft.topics["key" + n] = 0
      change(); render()
    })
    th.appendChild(add)
    tp.appendChild(th)
    var tbox = el("div", "box")
    var names = Object.keys(draft.topics)
    if (!names.length) tbox.appendChild(el("div", "row", t("No key mapped. Every request is dropped.")))
    names.forEach(function (n) { tbox.appendChild(topicRow(n)) })
    tbox.appendChild(textRow("Topic for unmapped keys (0 = drop)", "defaultTopic", "number", "0"))
    tp.appendChild(tbox)
    root.appendChild(tp)

    var st = el("section")
    var sh = el("div", "head")
    sh.appendChild(el("h2", "", t("Main agent")))
    st.appendChild(sh)
    var sbox = el("div", "box")
    DETAILS.forEach(function (d) {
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
      ssbox.appendChild(checkRow(d[1], draft.subagentDetails.includes(d[0]), function (v) {
        draft.subagentDetails = v ? draft.subagentDetails.concat(d[0]) : draft.subagentDetails.filter(function (x) { return x !== d[0] })
        change()
      }))
    })
    ss.appendChild(ssbox)
    root.appendChild(ss)

    var ft = el("section")
    var fh = el("div", "head")
    fh.appendChild(el("h2", "", t("Footer")))
    ft.appendChild(fh)
    var fbox = el("div", "box")
    fbox.appendChild(areaRow("Footer format", "footerFormat", DEFAULTS.footerFormat))
    fbox.appendChild(el("div", "row hint", t("Fields: {status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}")))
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
    dbox.appendChild(el("div", "row hint", t("JSONL, one {ts, type, …} object a line; the file restarts once it passes the size above. Relative paths land in magpie's config folder.")))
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
