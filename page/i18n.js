// English source strings; the window's language (magpie.theme.lang) picks
// zh, zh-TW, ja or de. A string with no entry shows in English.
(function () {
  "use strict"
  var T = {
    "Telegram Stream": { zh: "Telegram 实时流", "zh-TW": "Telegram 即時流", ja: "Telegram ストリーム", de: "Telegram-Stream" },
    "Stream on": { zh: "开启推送", "zh-TW": "開啟推播", ja: "ストリームをオン", de: "Stream an" },
    "Telegram": { zh: "Telegram", "zh-TW": "Telegram", ja: "Telegram", de: "Telegram" },
    "API server": { zh: "API 服务器", "zh-TW": "API 伺服器", ja: "APIサーバー", de: "API-Server" },
    "Default target (a user, a channel, or a group; for a forum group, set the topic too)": { zh: "默认发送目标（可以是用户、频道或群组。群组若开启话题，再填话题 ID。）", "zh-TW": "預設傳送目標（可以是使用者、頻道或群組。群組若開啟話題，再填話題 ID。）", ja: "既定の送信先（ユーザー・チャンネル・グループのいずれか。フォーラムのグループならトピックも指定します。）", de: "Standardziel (ein Nutzer, ein Kanal oder eine Gruppe; bei einer Forum-Gruppe auch das Thema angeben)" },
    "Chat ID or @channel": { zh: "聊天 ID 或 @频道", "zh-TW": "聊天 ID 或 @頻道", ja: "チャット ID または @チャンネル", de: "Chat-ID oder @Kanal" },
    "Topic ID (0/1 = General)": { zh: "话题 ID（0/1 = 默认话题）", "zh-TW": "話題 ID（0/1 = 預設話題）", ja: "トピック ID（0/1 = 一般）", de: "Themen-ID (0/1 = Allgemein)" },
    "Proxy": { zh: "代理", "zh-TW": "代理", ja: "プロキシ", de: "Proxy" },
    "Blank = the gateway's proxy (or direct if none). An http/https/socks5 URL, or \"direct\" to always go direct. Credentials: user:pass@host.": { zh: "留空 = 跟随网关的代理（网关没设则直连）。填 http/https/socks5 地址，或填 direct 强制直连（忽略网关代理）。账号密码写成 user:pass@host。", "zh-TW": "留空 = 跟隨閘道的代理（閘道沒設則直連）。填 http/https/socks5 位址，或填 direct 強制直連（忽略閘道代理）。帳號密碼寫成 user:pass@host。", ja: "空白 = ゲートウェイのプロキシに従います（未設定なら直接接続）。http/https/socks5 の URL、または常に直接接続する場合は \"direct\" を指定します。認証情報は user:pass@host 形式です。", de: "Leer = dem Proxy des Gateways folgen (oder Direktverbindung, falls keiner gesetzt ist). Eine http/https/socks5-URL, oder \"direct\" für eine immer direkte Verbindung. Zugangsdaten als user:pass@host einbetten." },
    "Bot tokens": { zh: "Bot 令牌", "zh-TW": "Bot 權杖", ja: "Bot トークン", de: "Bot-Token" },
    "Add token": { zh: "添加令牌", "zh-TW": "新增權杖", ja: "トークンを追加", de: "Token hinzufügen" },
    "Per-key overrides": { zh: "按密钥覆盖", "zh-TW": "按金鑰覆寫", ja: "キーごとの上書き", de: "Überschreibungen je Schlüssel" },
    "A key with no override uses the default target and tokens.": { zh: "没有覆盖的密钥使用默认的目标和令牌。", "zh-TW": "沒有覆寫的金鑰使用預設的目標和權杖。", ja: "上書きのないキーは既定の送信先とトークンを使います。", de: "Ein Schlüssel ohne Überschreibung nutzt das Standardziel und die Standard-Token." },
    "Leave a field blank to use the default. A target of 0 drops this key's stream.": { zh: "留空即使用默认值。目标填 0 表示这个密钥不发送。", "zh-TW": "留空即使用預設值。目標填 0 表示這個金鑰不傳送。", ja: "空欄は既定値を使います。送信先に 0 を入れると、このキーは何も送信しません。", de: "Leer = Standardwert. Ein Ziel von 0 verwirft den Stream dieses Schlüssels." },
    "Chat ID 0 sends nothing for keys without their own target.": { zh: "聊天 ID 填 0 时，没有单独目标的密钥不发送。", "zh-TW": "聊天 ID 填 0 時，沒有單獨目標的金鑰不傳送。", ja: "チャット ID が 0 のとき、独自の送信先を持たないキーは何も送信しません。", de: "Chat-ID 0: Schlüssel ohne eigenes Ziel senden nichts." },
    "Target (optional)": { zh: "发送目标（可选）", "zh-TW": "傳送目標（可選）", ja: "送信先（任意）", de: "Ziel (optional)" },
    "Tokens (optional)": { zh: "令牌（可选）", "zh-TW": "權杖（可選）", ja: "トークン（任意）", de: "Token (optional)" },
    "Gateway key": { zh: "网关密钥", "zh-TW": "閘道金鑰", ja: "ゲートウェイキー", de: "Gateway-Schlüssel" },
    "No token yet. Nothing is streamed.": { zh: "还没填 token，不会推送任何消息。", "zh-TW": "還沒填權杖，不會推播任何訊息。", ja: "トークンがありません。何も送信されません。", de: "Noch kein Token. Es wird nichts gesendet." },
    "Add key": { zh: "添加密钥", "zh-TW": "新增金鑰", ja: "キーを追加", de: "Schlüssel hinzufügen" },
    "Main agent": { zh: "主代理", "zh-TW": "主代理", ja: "メインエージェント", de: "Hauptagent" },
    "Subagents": { zh: "子代理", "zh-TW": "子代理", ja: "サブエージェント", de: "Subagenten" },
    "A subagent's events share the conversation's topic and carry a [sub] tag. All off = subagents send nothing.": { zh: "子代理的事件落在同一话题里，带 [sub] 前缀。全不勾 = 子代理什么都不发。", "zh-TW": "子代理的事件落在同一話題裡，帶 [sub] 前綴。全不勾 = 子代理什麼都不送。", ja: "サブエージェントのイベントは同じトピックに [sub] タグ付きで届きます。すべてオフ = 何も送信しません。", de: "Ereignisse von Subagenten landen im selben Thema, mit [sub]-Präfix. Alles aus = Subagenten senden nichts." },
    "Prompt": { zh: "用户提问", "zh-TW": "使用者提問", ja: "プロンプト", de: "Prompt" },
    "Thinking": { zh: "思考过程", "zh-TW": "思考過程", ja: "思考", de: "Denkprozess" },
    "Text": { zh: "回答文本", "zh-TW": "回覆文字", ja: "テキスト", de: "Text" },
    "Tool calls": { zh: "工具调用", "zh-TW": "工具呼叫", ja: "ツール呼び出し", de: "Werkzeugaufrufe" },
    "Tool results": { zh: "工具结果", "zh-TW": "工具結果", ja: "ツール結果", de: "Werkzeugergebnisse" },
    "Edit": { zh: "编辑文件", "zh-TW": "編輯檔案", ja: "ファイル編集", de: "Datei bearbeiten" },
    "Write": { zh: "写入文件", "zh-TW": "寫入檔案", ja: "ファイル書き込み", de: "Datei schreiben" },
    "Glob": { zh: "文件匹配", "zh-TW": "檔案比對", ja: "ファイル検索", de: "Dateimuster" },
    "Grep": { zh: "内容搜索", "zh-TW": "內容搜尋", ja: "内容検索", de: "Inhaltssuche" },
    "Web": { zh: "网页", "zh-TW": "網頁", ja: "ウェブ", de: "Web" },
    "Agent": { zh: "Agent 工具", "zh-TW": "Agent 工具", ja: "エージェント", de: "Agenten" },
    "Skill": { zh: "技能", "zh-TW": "技能", ja: "スキル", de: "Skills" },
    "ToolSearch": { zh: "工具搜索", "zh-TW": "工具搜尋", ja: "ツール検索", de: "Tool-Suche" },
    "Images": { zh: "图片", "zh-TW": "圖片", ja: "画像", de: "Bilder" },
    "Other tools": { zh: "其他工具", "zh-TW": "其他工具", ja: "その他のツール", de: "Andere Werkzeuge" },
    "Only the checked kinds are streamed.": { zh: "只推送勾选的类别。", "zh-TW": "只推播勾選的類別。", ja: "チェックした種類だけを送信します。", de: "Nur die ausgewählten Arten werden gesendet." },
    "Only the checked kinds are streamed. \"Images\" means any tool result carrying pictures, whichever tool made it.": {
      zh: "只推送勾选的类别。「图片」指任何携带图片的工具结果，不限于某个工具。",
      "zh-TW": "只推播勾選的類別。「圖片」指任何攜帶圖片的工具結果，不限於某個工具。",
      ja: "チェックした種類だけを送信します。「画像」は、どのツールが作ったかにかかわらず、画像を含むツール結果すべてを指します。",
      de: "Nur die ausgewählten Arten werden gesendet. „Bilder“ meint jedes Werkzeugergebnis mit Bildern, unabhängig vom Werkzeug.",
    },
    "Errors": { zh: "错误信息", "zh-TW": "錯誤訊息", ja: "エラー", de: "Fehler" },
    "Truncation": { zh: "截断提示", "zh-TW": "截斷提示", ja: "打ち切りの通知", de: "Kürzungshinweis" },
    "Done note": { zh: "完成提示", "zh-TW": "完成提示", ja: "完了通知", de: "Abschlusshinweis" },
    "Footer": { zh: "页脚", "zh-TW": "頁尾", ja: "フッター", de: "Fußzeile" },
    "Footer format": { zh: "页脚格式", "zh-TW": "頁尾格式", ja: "フッターの書式", de: "Fußzeilenformat" },
    "Title length (chars, 0 = no title)": { zh: "标题长度（字符数，0 = 不显示）", "zh-TW": "標題長度（字元數，0 = 不顯示）", ja: "タイトル長（文字数、0 = 表示しない）", de: "Titellänge (Zeichen, 0 = kein Titel)" },
    "The {title} field is the newest user message's first words, cut at this many characters; 0 leaves it empty.": { zh: "{title} 是最新一条用户输入的开头，按这里设定的字符数截取；0 表示留空。", "zh-TW": "{title} 是最新一條使用者輸入的開頭，依這裡設定的字元數截取；0 表示留空。", ja: "{title} は最新のユーザー入力の冒頭で、ここで設定した文字数で切り詰めます。0 なら空になります。", de: "Das Feld {title} sind die ersten Wörter der neuesten Benutzernachricht, auf so viele Zeichen gekürzt; 0 lässt es leer." },
    "Fields: {status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}. A line whose fields all render empty disappears, its emoji included.": { zh: "可用字段：{status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}。整行字段全空时该行消失（连同一行的 emoji）。", "zh-TW": "可用欄位：{status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}。整行欄位全空時該行消失（連同該行的 emoji）。", ja: "利用可能な項目：{status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}。すべての項目が空の行は、絵文字ごと消えます。", de: "Felder: {status} {title} {model} {key_name} {folder} {session} {cwd} {input_tokens} {cache_read_input_tokens} {output_tokens}. Eine Zeile, deren Felder alle leer sind, verschwindet samt Emoji." },
    "Sending": { zh: "发送节奏", "zh-TW": "傳送節奏", ja: "送信ペース", de: "Versand" },
    "Telegram limits a chat to about 1 message a second; topics share the chat's budget. Messages of one chat go out in order, at least the first gap apart; all chats share the second. A backed-up chat merges consecutive tool calls into one message.": { zh: "Telegram 对每个 chat 约每秒 1 条消息的限流，同一 chat 的所有话题共享这个预算。同一 chat 的消息按顺序发出，至少间隔第一个间隔；所有 chat 共享第二个间隔。积压时同一话题连续的多个工具调用会合并成一条消息。", "zh-TW": "Telegram 對每個 chat 約每秒 1 則訊息的限流，同一 chat 的所有話題共享這個預算。同一 chat 的訊息依序傳出，至少間隔第一個間隔；所有 chat 共享第二個間隔。積壓時同一話題連續的多個工具呼叫會合併成一則訊息。", ja: "Telegram はチャットごとに約 1 秒 1 メッセージに制限され、同じチャットのトピックはこの枠を共有します。同じチャットのメッセージは順番に、少なくとも 1 つ目の間隔を空けて送られます。すべてのチャットは 2 つ目の間隔を共有します。滞留したチャットでは、連続するツール呼び出しが 1 つのメッセージにまとめられます。", de: "Telegram begrenzt einen Chat auf etwa eine Nachricht pro Sekunde; Themen teilen sich das Budget des Chats. Nachrichten eines Chats gehen der Reihe nach raus, mindestens im ersten Abstand; alle Chats teilen sich den zweiten. Bei Rückstau werden aufeinanderfolgende Werkzeugaufrufe eines Chats zu einer Nachricht zusammengefasst." },
    "Translation": { zh: "翻译", "zh-TW": "翻譯", ja: "翻訳", de: "Übersetzung" },
    "Translation model (empty = off)": { zh: "翻译模型（留空 = 关闭）", "zh-TW": "翻譯模型（留空 = 關閉）", ja: "翻訳モデル（空欄 = オフ）", de: "Übersetzungsmodell (leer = aus)" },
    "Translation idle timeout (s)": { zh: "翻译空闲超时（秒）", "zh-TW": "翻譯閒置逾時（秒）", ja: "翻訳の無応答タイムアウト（秒）", de: "Übersetzungs-Leerlauf-Timeout (s)" },
    "Translation prompt (empty = default)": { zh: "翻译系统提示词（留空 = 默认）", "zh-TW": "翻譯系統提示詞（留空 = 預設）", ja: "翻訳のシステムプロンプト（空欄 = 既定）", de: "Übersetzungs-Systemprompt (leer = Standard)" },
    "The system message sent with every translation; empty uses the built-in default.": { zh: "每次翻译随请求发送的系统提示词；留空使用内置默认。", "zh-TW": "每次翻譯隨請求傳送的系統提示詞；留空使用內建預設。", ja: "各翻訳リクエストに送るシステムメッセージ。空欄なら組み込みの既定値を使います。", de: "Die Systemnachricht jeder Übersetzungsanfrage; leer nutzt den eingebauten Standard." },
    "English thinking and reply text go out at once in their original words, then are edited in place once the gateway's translation is ready; tool calls and results are never translated. The model is one of the gateway's, such as provider/model or a routing group's name. A translation that fails, or stays silent for longer than the timeout, leaves the original.": {
      zh: "英文的思考和回答先以原文立即发出，网关翻译完成后原地改成简体中文；工具调用和工具结果不翻译。模型写网关里的 ID，例如 provider/model 或路由组名。超时是空闲超时：只要流里还有输出（思考、正文都算），就不算卡住；连续这么多秒没有任何输出才放弃，保持原文。",
      "zh-TW": "英文的思考和回覆先以原文立即傳出，閘道翻譯完成後原地改成簡體中文；工具呼叫和工具結果不翻譯。模型寫閘道裡的 ID，例如 provider/model 或路由組名。逾時是閒置逾時：只要流裡還有輸出（思考、正文都算），就不算卡住；連續這麼多秒沒有任何輸出才放棄，保持原文。",
      ja: "英語の思考と返信テキストは、まず原文のまますぐに送信され、ゲートウェイの翻訳ができ次第その場で簡体字中国語に書き換えられます。ツール呼び出しと結果は翻訳されません。モデルはゲートウェイの ID（provider/model やルーティンググループ名）で指定します。タイムアウトは無応答時間です。出力が続いている間（思考中も応答中も）はカウントされず、設定した秒数だけ何も出力がないと中断し、原文のままになります。",
      de: "Englischer Denkprozess und Antworttext gehen sofort im Original raus und werden vor Ort ins vereinfachte Chinesisch umgeschrieben, sobald die Übersetzung des Gateways fertig ist; Werkzeugaufrufe und -ergebnisse werden nie übersetzt. Das Modell ist ein ID des Gateways, etwa provider/model oder der Name einer Routing-Gruppe. Das Timeout ist ein Leerlauf-Timeout: Solange Ausgaben kommen (Denken wie Schreiben), zählt nichts; erst nach der eingestellten Zeit ganz ohne Ausgabe wird abgebrochen und der Originaltext bleibt stehen.",
    },
    "Gap per chat (ms, 0 = off)": { zh: "单聊天间隔（毫秒，0 = 关闭）", "zh-TW": "單聊天間隔（毫秒，0 = 關閉）", ja: "チャットごとの間隔（ms、0 で無効）", de: "Abstand je Chat (ms, 0 = aus)" },
    "Gap across all chats (ms, 0 = off)": { zh: "所有聊天总间隔（毫秒，0 = 关闭）", "zh-TW": "所有聊天總間隔（毫秒，0 = 關閉）", ja: "全チャット共通の間隔（ms、0 で無効）", de: "Abstand über alle Chats (ms, 0 = aus)" },
    "Telegram limits each bot to about 1 message a second per chat; topics share the chat's budget, but every token has its own. A chat with N tokens sends every first-gap/N. Messages of one chat go out in order; all chats share the second gap. A backed-up chat merges consecutive tool calls into one message.": { zh: "Telegram 限制每个 bot 在每个聊天约每秒 1 条；话题共享聊天的配额，但每个令牌各有各的配额。一个聊天用 N 个令牌时，实际间隔为「单聊天间隔 ÷ N」。同一聊天的消息按序发出；所有聊天共享第二个间隔。积压的聊天会把连续的工具调用合并成一条消息。", "zh-TW": "Telegram 限制每個 bot 在每個聊天約每秒 1 則；話題共用聊天的配額，但每個權杖各有各的配額。一個聊天用 N 個權杖時，實際間隔為「單聊天間隔 ÷ N」。同一聊天的訊息依序送出；所有聊天共用第二個間隔。積壓的聊天會把連續的工具呼叫合併成一則訊息。", ja: "Telegram は bot ごと・チャットごとに約 1 秒 1 通に制限します。トピックはチャットの枠を共有しますが、トークンごとに別の枠があります。N 個のトークンを使うチャットは「チャットごとの間隔 ÷ N」で送信します。同一チャットのメッセージは順番どおりに送信し、全チャットは 2 つ目の間隔を共有します。滞留したチャットは連続するツール呼び出しを 1 通にまとめます。", de: "Telegram begrenzt jeden Bot auf etwa 1 Nachricht pro Sekunde und Chat; Themen teilen sich das Budget des Chats, aber jedes Token hat sein eigenes. Ein Chat mit N Token sendet alle (Chat-Abstand)/N. Nachrichten eines Chats gehen der Reihe nach; alle Chats teilen sich den zweiten Abstand. Ein aufgestauter Chat fasst aufeinanderfolgende Werkzeugaufrufe zu einer Nachricht zusammen." },
    "Debug": { zh: "调试", "zh-TW": "偵錯", ja: "デバッグ", de: "Debug" },
    "Debug log": { zh: "调试日志", "zh-TW": "偵錯日誌", ja: "デバッグログ", de: "Debug-Protokoll" },
    "Debug log file": { zh: "调试日志文件", "zh-TW": "偵錯日誌檔案", ja: "デバッグログファイル", de: "Debug-Protokolldatei" },
    "Max size (MiB)": { zh: "文件大小上限（MiB）", "zh-TW": "檔案大小上限（MiB）", ja: "最大サイズ（MiB）", de: "Maximale Größe (MiB)" },
    "Keep files": { zh: "保留文件数", "zh-TW": "保留檔案數", ja: "保持するファイル数", de: "Dateien behalten" },
    "JSONL, one {ts, type, …} object a line; once the file passes the size above it becomes .1, older slices shift back, and the one past the count above is deleted. Relative paths land in magpie's config folder.": { zh: "JSONL，每行一个 {ts, type, …} 对象；超过上面的上限时文件变成 .1，更早的分片依次后移，超出上面文件数的那个被删除。相对路径落在 magpie 配置目录。", "zh-TW": "JSONL，每行一個 {ts, type, …} 物件；超過上面的上限時檔案變成 .1，更早的分片依序後移，超出上面檔案數的那個會被刪除。相對路徑落在 magpie 設定目錄。", ja: "JSONL、1 行 1 オブジェクト（{ts, type, …}）。上記のサイズを超えるとファイルは .1 になり、古い分は順にずれ、上記の件数を超えたものは削除されます。相対パスは magpie の設定フォルダーに置かれます。", de: "JSONL, ein {ts, type, …}-Objekt pro Zeile; über der obigen Größe wird die Datei zu .1, ältere Teile rücken nach, und der Teil jenseits der obigen Anzahl wird gelöscht. Relative Pfade landen im magpie-Konfigurationsordner." },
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
