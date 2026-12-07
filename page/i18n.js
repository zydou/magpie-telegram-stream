// English source strings; the window's language (magpie.theme.lang) picks
// zh, zh-TW, ja or de. A string with no entry shows in English.
(function () {
  "use strict"
  var T = {
    "Telegram Stream": { zh: "Telegram 实时流", "zh-TW": "Telegram 即時流", ja: "Telegram ストリーム", de: "Telegram-Stream" },
    "Stream on": { zh: "开启推送", "zh-TW": "開啟推播", ja: "ストリームをオン", de: "Stream an" },
    "Telegram": { zh: "Telegram", "zh-TW": "Telegram", ja: "Telegram", de: "Telegram" },
    "Bot token": { zh: "Bot 令牌", "zh-TW": "Bot 權杖", ja: "Botトークン", de: "Bot-Token" },
    "Chat ID": { zh: "聊天 ID", "zh-TW": "聊天 ID", ja: "チャット ID", de: "Chat-ID" },
    "API server": { zh: "API 服务器", "zh-TW": "API 伺服器", ja: "APIサーバー", de: "API-Server" },
    "No token yet. Nothing is streamed.": { zh: "还没填 token，不会推送任何消息。", "zh-TW": "還沒填權杖，不會推播任何訊息。", ja: "トークンがありません。何も送信されません。", de: "Noch kein Token. Es wird nichts gesendet." },
    "Topics": { zh: "话题绑定", "zh-TW": "話題綁定", ja: "トピック", de: "Themen" },
    "Add key": { zh: "添加密钥", "zh-TW": "新增金鑰", ja: "キーを追加", de: "Schlüssel hinzufügen" },
    "Gateway key": { zh: "网关密钥", "zh-TW": "閘道金鑰", ja: "ゲートウェイキー", de: "Gateway-Schlüssel" },
    "No key mapped. Every request is dropped.": { zh: "还没有映射任何密钥，所有请求都会被丢弃。", "zh-TW": "還沒有綁定任何金鑰，所有請求都會被丟棄。", ja: "キーがありません。すべてのリクエストが破棄されます。", de: "Kein Schlüssel zugeordnet. Jede Anfrage wird verworfen." },
    "Topic for unmapped keys (0 = drop)": { zh: "未映射密钥的话题（0 = 丢弃）", "zh-TW": "未綁定金鑰的話題（0 = 丟棄）", ja: "未対応キーのトピック（0 で破棄）", de: "Thema für nicht zugeordnete Schlüssel (0 = verwerfen)" },
    "What to stream": { zh: "推送内容", "zh-TW": "推播內容", ja: "送信する内容", de: "Was gesendet wird" },
    "Thinking": { zh: "思考过程", "zh-TW": "思考過程", ja: "思考", de: "Denkprozess" },
    "Text": { zh: "回答文本", "zh-TW": "回覆文字", ja: "テキスト", de: "Text" },
    "Tool calls": { zh: "工具调用", "zh-TW": "工具呼叫", ja: "ツール呼び出し", de: "Werkzeugaufrufe" },
    "Footer": { zh: "页脚", "zh-TW": "頁尾", ja: "フッター", de: "Fußzeile" },
    "Footer format": { zh: "页脚格式", "zh-TW": "頁尾格式", ja: "フッターの書式", de: "Fußzeilenformat" },
    "Fields: {emoji} {title} {model} {device} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}": { zh: "可用字段：{emoji} {title} {model} {device} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}", "zh-TW": "可用欄位：{emoji} {title} {model} {device} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}", ja: "利用可能な項目：{emoji} {title} {model} {device} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}", de: "Felder: {emoji} {title} {model} {device} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}" },
    "Debug": { zh: "调试", "zh-TW": "偵錯", ja: "デバッグ", de: "Debug" },
    "Debug log": { zh: "调试日志", "zh-TW": "偵錯日誌", ja: "デバッグログ", de: "Debug-Protokoll" },
    "Debug log file": { zh: "调试日志文件", "zh-TW": "偵錯日誌檔案", ja: "デバッグログファイル", de: "Debug-Protokolldatei" },
    "Max size (MiB)": { zh: "文件大小上限（MiB）", "zh-TW": "檔案大小上限（MiB）", ja: "最大サイズ（MiB）", de: "Maximale Größe (MiB)" },
    "JSONL, one {ts, type, …} object a line; the file restarts once it passes the size above. Relative paths land in magpie's config folder.": { zh: "JSONL，每行一个 {ts, type, …} 对象；超过上面的上限时清空重写。相对路径落在 magpie 配置目录。", "zh-TW": "JSONL，每行一個 {ts, type, …} 物件；超過上面的上限時清空重寫。相對路徑落在 magpie 設定目錄。", ja: "JSONL、1 行 1 オブジェクト（{ts, type, …}）。上記のサイズを超えるとファイルは先頭から書き直されます。相対パスは magpie の設定フォルダーに置かれます。", de: "JSONL, ein {ts, type, …}-Objekt pro Zeile; über der obigen Größe beginnt die Datei von vorn. Relative Pfade landen im magpie-Konfigurationsordner." },
    "Remove": { zh: "删除", "zh-TW": "刪除", ja: "削除", de: "Entfernen" },
    "Save": { zh: "保存", "zh-TW": "儲存", ja: "保存", de: "Speichern" },
    "Saved": { zh: "已保存", "zh-TW": "已儲存", ja: "保存しました", de: "Gespeichert" },
    "Unsaved changes": { zh: "有未保存的更改", "zh-TW": "有未儲存的變更", ja: "未保存の変更があります", de: "Ungespeicherte Änderungen" },
    "Could not save": { zh: "保存失败", "zh-TW": "儲存失敗", ja: "保存できませんでした", de: "Speichern fehlgeschlagen" },
    "Could not read the settings": { zh: "读取设置失败", "zh-TW": "讀取設定失敗", ja: "設定を読み込めませんでした", de: "Einstellungen nicht lesbar" },
  }
  var lang = "en"
  var listeners = []
  function t(s) { var e = T[s]; return (e && e[lang]) || s }
  function apply(theme) {
    var l = theme && theme.lang
    lang = l === "zh" || l === "zh-TW" || l === "ja" || l === "de" ? l : "en"
    document.documentElement.lang = lang
    document.title = t("Telegram Stream")
    listeners.forEach(function (f) { f() })
  }
  window.NotifyI18n = { t: t, onChange: function (f) { listeners.push(f) } }
  var m = window.magpie
  if (m) {
    apply(m.theme)
    if (m.ready) m.ready.then(apply).catch(function () {})
    if (m.onTheme) m.onTheme(apply)
  }
})()
