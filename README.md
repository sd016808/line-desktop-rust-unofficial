# Line Desktop Rust（非官方 / Unofficial）

自己做的 LINE 電腦版客戶端。介面用 Tauri 2（Rust + WebView2），連線用 Deno 執行 [linejs](https://github.com/evex-dev/linejs)。

> [!WARNING]
> **這是非官方軟體，跟 LINE 官方沒有任何關係，使用風險自己負責。**
>
> - LINE 台灣使用條款把「使用非官方軟體存取聊天服務」列為嚴重濫用。**你的帳號可能不經通知就被停用或刪除**，聊天記錄和付費內容也可能一起失去。
> - 沒有任何使用方式能保證帳號安全。不能承受失去帳號的話，請改用 LINE 官方軟體。
> - 帳號被停用、資料遺失或其他損失，作者不負責，也沒辦法幫你恢復帳號。
>
> 使用前請看完整的[免責聲明](DISCLAIMER.md)。
>
> *This is an unofficial client, not affiliated with LINE or LY Corporation. Your account may be suspended or deleted. Use at your own risk. See the [disclaimer](DISCLAIMER.md).*

## 下載

到 [Releases](https://github.com/sd016808/line-desktop-rust-unofficial/releases) 下載 `*-setup.exe`，適用 64 位元的 Windows 10 / 11。安裝前要先接受免責聲明。

安裝檔沒有數位簽章，Windows 可能會顯示「Windows 已保護您的電腦」。下載頁有 SHA-256，可以用 `Get-FileHash` 核對檔案。

## 目前功能

- QR code 登入（第一次要在手機上輸入驗證碼）。之後直接關掉視窗再開，會自動恢復登入；只有按「登出」才需要重新掃描
- 聊天列表：大頭貼、未讀數、最後一則訊息、搜尋。很久沒有訊息的群組不會出現在列表裡，但用搜尋找得到
- **好友分頁**：列出所有好友、群組和官方帳號（在手機隱藏或封鎖的不列）。點一下就開始聊天，點頭像看個人檔案。搜尋框也會找好友，沒聊過的也找得到，改過名字的好友用原本的名字也能找
- **社群（OpenChat）**：和其他聊天排在一起，名稱旁邊標「社群」。可以看訊息和成員在社群裡的暱稱、頭像，傳文字、貼圖、圖片和影片，也能回覆、提及、按反應和收回。新訊息最慢約 5 秒出現。LINE 不提供按反應的人是誰，只有數量。還不支援：討論串、社群的記事本和公告、加入或管理社群
- 釘選聊天：在聊天上按右鍵 →「釘選聊天」，釘選的聊天固定在最上面。LINE 沒有提供手機上的釘選資料，所以這裡的釘選只存在這台電腦，不會跟手機同步
- 在聊天列表上按右鍵，還可以：
  - **標為已讀**：不用打開聊天
  - **隱藏聊天**：從列表拿掉，有新訊息時會再出現（跟 LINE 的「隱藏」一樣）。用上面的搜尋還找得到，會標「已隱藏」；從搜尋打開就會回到列表
  - **刪除聊天**：只從這台電腦的列表和記錄刪除，手機上的 LINE 和聊天裡的其他人都不受影響。之後有人再傳訊息，這個聊天會再出現，但只有新的訊息
- **全部已讀**：聊天列表上方的按鈕，把列表裡所有聊天的未讀訊息標為已讀（隱藏的聊天不算）。會先問一次；開著「傳送已讀」時對方會看到「已讀」，關掉時只清掉這台電腦上的未讀數字
- 讀取訊息，含 Letter Sealing 解密；可以往前載入更早的訊息；同一個人連續傳的訊息會合併顯示大頭貼和名字
- 傳送文字訊息，用 Letter Sealing 加密；傳送失敗的文字會放回輸入框
- 貼圖：按輸入框左邊的笑臉，列出你擁有的貼圖組（含免費下載的）和最近用過的貼圖。點一下預覽，再點一下傳送；動態貼圖在滑鼠移上去時會播放
  - 可以打字的「訊息貼圖」：點一張後輸入文字（最多 100 個字），Enter 傳送、Shift+Enter 換行；不輸入就用原本的文字。文字由這個 App 自己畫，字型和手機上看到的不完全一樣
  - 「隨你填貼圖」：顯示並傳送你在手機上設定的文字。要換文字得在手機的 LINE 上改，再回來按「重新讀取」
- **自動更新**：每 6 小時到這個專案的 GitHub Release 看有沒有新版本，有的話在背景下載，按「重新啟動並更新」才會安裝。只接受用本專案金鑰簽章的檔案。可以在設定選單關掉，也可以按「檢查更新」手動檢查
- 傳送圖片、影片和檔案（單檔 200 MB 以內）：按迴紋針選檔、把檔案拖進聊天視窗，或直接貼上剪貼簿裡的圖片。聊天能加密就用 Letter Sealing 加密傳送，不能加密時（部分官方帳號、有人關掉 Letter Sealing 的群組、舊式多人聊天室）改用一般方式傳送。傳送時會顯示進度。LINE 拒絕檔案時會寫出原因。社群（OpenChat）只能傳圖片和影片，不能傳檔案
  - 影片超過 25 MB 或解析度高於 1080p 時，會先問要用原本的畫質，還是壓縮成 1080p、720p 或 480p，並列出大約的大小。壓縮用 Windows 內建的功能在電腦上進行，不會改到原本的檔案，途中可以取消。iPhone 的 HEVC 影片需要 Windows 裝有「HEVC 視訊延伸模組」
- 卡片訊息（訂位邀請、官方帳號的卡片和圖文訊息）會照原本的版面顯示，按鈕和連結用瀏覽器開啟；只能在手機 LINE 裡用的按鈕會說明。卡片裡的圖片直接從寄件者指定的網站載入
- 收到的圖片和影片會顯示縮圖，點一下放大播放（影片邊下載邊播，可以直接跳到後面），可以另存新檔；放大後的圖片如果被縮小了，再點一下可以看原始大小；語音訊息可以直接播放；檔案按一下就能另存
- 已讀：自己傳的訊息旁邊會顯示「已讀」（一對一聊天）或「已讀 N」（群組），對方讀了會即時更新。群組裡點「已讀 N」可以看是誰讀了
- 反應：訊息下面會顯示大家按的反應，滑鼠移上去可以看是誰按的。LINE 的付費表情反應目前顯示成 ✨
- 在訊息上按右鍵：
  - 按反應、收回自己的反應
  - **回覆**：輸入框上面會出現要回覆的訊息，Esc 取消；回覆的訊息上方會引用原文，點引用可以跳回原本的訊息
  - **複製文字**、**轉傳**（文字、貼圖、圖片和檔案，可以選要轉傳到哪個聊天）、**另存新檔**
  - **收回**：聊天裡的所有人都會看不到（跟 LINE 一樣）。依 LINE 的規定，台灣、日本、泰國的帳號只能收回 1 小時內的訊息（其他地區 24 小時，LINE Premium 7 天；這個 App 只在 1 小時內顯示「收回」）；官方帳號的聊天和舊式多人聊天室不能收回
  - **刪除**：只從這台電腦刪除，其他人和手機上都還看得到（跟 LINE 的「刪除」一樣）
- 搜尋聊天內的訊息：按聊天上方的放大鏡或 Ctrl+F。Enter 找上一個（較早），Shift+Enter 找下一個。Letter Sealing 的訊息只能在這台電腦上搜尋，所以只搜已經載入的訊息；按「往前搜尋」會再往前載入更早的訊息繼續找
- @提及：在群組的輸入框打 @ 會列出成員（含 @All），用上下鍵選、Enter 或 Tab 確定。提及你的訊息會特別標示，關閉通知的群組裡有人提及你也會通知
- 群組成員：按聊天上方的成員圖示，可以看成員名單，點成員會打開他的個人視窗
- **個人視窗**：點訊息旁邊、聊天上方或記事本裡的大頭貼，會顯示封面、大頭貼（點一下看大圖）、名字和狀態消息，可以直接聊天、打語音電話、@提及，或把還不是好友的群組成員加入好友
- **相簿**：按聊天上方的圖片圖示，可以看這個聊天的所有相簿和裡面的照片、影片，單張另存或整本下載到資料夾。新增相簿、加照片、刪除要用手機：LINE 改版後，這些操作的新介面還沒有公開資料
- **記事本**：按聊天上方的筆記圖示，可以看記事本和留言、按讚、留言、新增（文字和圖片）、刪除自己寫的
- LINE 表情貼（文字裡的小表情）會顯示成圖片；只傳一到三個表情貼時會放大顯示
- 位置資訊會顯示地點卡片，點一下用 Google 地圖開啟；聯絡資訊會顯示名片
- 打開有未讀訊息的聊天時，會標出「以下為尚未閱讀的訊息」，未讀很多的話從第一則未讀開始顯示
- 往上捲到頂端會自動載入更早的訊息；不在最下面時有新訊息進來，右下角會出現「N 則新訊息 ↓」
- 每個聊天的輸入框草稿會分開保留
- 收回的訊息（包括圖片和檔案，以及 App 沒開時收回的）會變成「已收回訊息」
- 在手機上看過或回覆後，這裡的未讀數字會跟著消失
- 訊息裡的網址可以點開，用預設瀏覽器打開
- 即時收到新訊息
- 通知：視窗不在前面時收到新訊息，會跳出 Windows 通知並閃爍工作列按鈕；未讀數會顯示在視窗標題和系統匣圖示上。在聊天上按右鍵可以「關閉通知」（只存在這台電腦）
- 設定（左上角 ⚙）：開關新訊息通知、通知裡要不要顯示訊息內容、來電時要不要響鈴並把視窗跳到最前面、關閉視窗時要不要縮到系統匣，以及通話用的麥克風與喇叭（可以看麥克風的音量、播放測試音）
- 關閉視窗時預設縮到右下角的系統匣，繼續接收訊息和通知（跟 LINE 電腦版一樣）。點系統匣圖示打開視窗；要完全結束，在圖示上按右鍵選「結束」
- 可以關掉「傳送已讀」。關掉時看過的訊息，LINE 還是算未讀，但這台電腦會記得已經看過，重新整理後未讀數也不會跑回來
- **語音通話**（好友和群組）：
  - 打電話：打開好友的聊天，按右上角的電話圖示，再按「打電話給…」。點聊天裡的通話記錄也可以回撥
  - 接電話：有人打來時會響鈴、跳出通知，並把視窗顯示到最前面（不會打斷你在別的程式裡打字）。可以接聽、拒接，或按「鈴聲靜音」。手機也會同時響，用手機接了，這裡就會停
  - 通話中，視窗上方會顯示通話時間，可以靜音、換麥克風或喇叭、掛斷。通話時照樣可以看聊天、傳訊息；關閉視窗縮到系統匣，通話也會繼續
  - 聊天裡會顯示通話記錄：講了多久、未接來電、對方沒有接聽等等
  - App 開著（縮在系統匣也算）才接得到來電
  - 群組通話：打開群組，按右上角的電話圖示可以開始；已經有人在通話時，訊息上方會出現提示列，按「加入」就進去。通話列上看得到有幾個人、有誰。離開只會離開你自己，其他人繼續
  - 還不能做的：視訊通話（包括加入群組的視訊通話）。有人這樣打來時，會提醒你用手機接

## 需要的工具

- Rust（rustup）和 Visual Studio C++ 建置工具
- Node.js 22 以上
- Deno 2：`winget install DenoLand.Deno`

## 開發與打包

```powershell
npm install
npm run tauri dev      # 開發模式
npm run tauri build    # 產生安裝檔，放在 src-tauri/target/release/bundle/
npm run release        # 產生要給別人的安裝檔：去掉執行檔裡的使用者名稱路徑，並檢查一次
```

`npm run release` 需要更新用的簽章金鑰 `~/.tauri/line-desktop-updater.key`（用 `npx tauri signer generate` 產生，公鑰寫在 `src-tauri/tauri.conf.json`；自己改版的話，公鑰和更新網址都要換成自己的）。要放上 GitHub Release 的三個檔案（安裝檔、`SHA256SUMS.txt`、`latest.json`）會放在 `src-tauri/target/publish/<版本>/`，缺了 `latest.json`，已安裝的 App 就找不到新版本。

平常使用請安裝 `src-tauri/target/release/bundle/nsis/` 裡的安裝檔（`*-setup.exe`），之後從開始功能表打開。`src-tauri/target/debug/line-desktop.exe` 是開發版，畫面是從 `npm run tauri dev` 啟動的開發伺服器載入的；沒有在跑 `npm run tauri dev` 的時候直接打開它，會顯示「找不到網頁」。

同一時間只能開一個 App（安裝版和開發版也算在一起），再打開一次只會把已經開著的視窗（包括縮在系統匣的）叫到前面，避免同一個登入同時有兩條連線。要執行 `npm run tauri dev` 的話，先在系統匣圖示上按右鍵「結束」安裝版。

每次啟動前會先把 `sidecar/` 編譯成 `src-tauri/binaries/line-sidecar-<target>.exe`。這個檔案約 100 MB，因為裡面包了整個 Deno 執行環境。原始碼沒有變動時會略過編譯；要強制重編，執行 `npm run sidecar:build -- --force`。

Deno 升級後，執行 `python -I scripts/deno-licenses.py <版本>` 更新包進執行檔的授權條文。

## 測試

```powershell
npm test               # 通話聲音的播放緩衝、判斷有沒有人在說話
cd sidecar
deno task test         # 傳檔案、通話和群組通話、聲音的加解密、個人檔案、記事本、相簿
```

測試用的是假的 LINE 伺服器，不會連到 LINE，也不會用到你的帳號。

## 架構

```
WebView2 介面（src/，TypeScript）
   ↕ Tauri invoke / event
Rust 主程式（src-tauri/src/）：視窗、啟動並管理 sidecar
   ↕ stdin/stdout，一行一個 JSON
Deno sidecar（sidecar/src/）：linejs 登入、加解密、收發訊息
   ↕
LINE 伺服器
```

- sidecar 的方法：`session.restore`、`login.qr`、`logout`、`chats.list`、`chats.members`、`messages.list`、`messages.send`（可帶 `replyTo`、`mentions`）、`messages.sendSticker`、`messages.sendFile`、`messages.markRead`、`messages.readState`、`messages.react`、`messages.unsend`、`call.start`、`call.group`（群組裡有沒有人在通話）、`call.answer`、`call.hangup`、`people.profile`、`people.add`、`notes.list`、`notes.comments`、`notes.create`、`notes.delete`、`notes.comment`、`notes.like`、`albums.list`、`albums.photos`、`albums.file`、`albums.save`、`media.get`、`media.save`、`stickers.owned`、`stickers.package`
- 沒有 `id` 的請求是通知，sidecar 不會回應：`call.audio`（麥克風的聲音）、`shutdown`（App 要關了，先掛斷再結束）
- Rust 主程式的指令：`line_request`、`line_notify`（送出通知）、`line_restart`、`raise_window`（把視窗顯示到最前面，但不搶走鍵盤）、`set_close_to_tray`、`set_tray_unread`；視窗縮到系統匣時會送出 `hidden-to-tray` 事件
- sidecar 推送的事件：`login.qr`、`login.pincode`、`login.success`、`login.failed`、`session.expired`、`message`、`read`（有人讀了）、`checked`（自己在任一裝置讀到哪裡）、`reaction`（有人按了或收回反應）、`unsend`（有人收回訊息）、`call.state`（通話到哪個階段了，包括有人打來）、`call.audio`（對方的聲音）、`call.missed`（這裡不能接的來電）
- 通話的聲音：`src/call-audio.ts` 錄下麥克風的聲音，由 WebView2 消除回音和雜音、壓成 Opus，每 20 毫秒送一個 `call.audio` 給 sidecar；`sidecar/src/call.ts` 用 linejs 的通話功能加密，經 UDP 送到 LINE 的通話伺服器。對方的聲音走反方向回來，由 `public/call-worklet.js` 先緩衝再播放：網路不穩時多等一下，穩定後再縮短
- sidecar 的除錯訊息會出現在執行 `npm run tauri dev` 的終端機，開頭是 `[sidecar]`；安裝版寫在記錄檔裡（見下一節）

## 登入資料存在哪裡

- `%APPDATA%\dev.local.linedesktop\session.json`：登入憑證和端對端加密私鑰，目前以明文 JSON 保存。不要分享或上傳這個檔案。
- `%APPDATA%\dev.local.linedesktop\logs\sidecar.log`：記錄檔，出問題時用來查原因。滿 1 MB 會換新的，舊的改名為 `sidecar.old.log`。裡面沒有訊息內容，帳號識別碼和登入憑證會遮掉。
- `%APPDATA%\dev.local.linedesktop\device-id.txt`：隨機產生的裝置代碼，通話時 LINE 用它分辨是哪一台裝置。
- `%LOCALAPPDATA%\dev.local.linedesktop\media\`：看過的圖片、影片、語音和檔案的快取，已經解密過。
- 釘選的聊天、最近用過的貼圖、在這台電腦上刪除的訊息、關閉通知的聊天、隱藏和刪除的聊天、「傳送已讀」關掉時看過哪些訊息，存在 WebView 的 localStorage，每個帳號分開存。通知、系統匣和通話的設定也在這裡。

在 App 裡按「登出」，會通知 LINE 移除這台裝置，並清空 `session.json` 和媒體快取。釘選、最近用過的貼圖、刪除的訊息和聊天、隱藏的聊天和關閉通知的設定會留著，同一個帳號重新登入後還在。只想關掉 App 的話直接關視窗，不要按登出。

## 裝置類型

預設用 Android 副機（`ANDROIDSECONDARY`）的身分登入，跟 linejs 官方 QR 登入範例一樣。想改用 iPad，在啟動前設定環境變數，然後先登出、再重新掃 QR code：

```powershell
$env:LINE_DEVICE = "IOSIPAD"
npm run tauri dev
```

- 只允許副機類型（`ANDROIDSECONDARY`、`IOSIPAD`）。用主要裝置類型（`ANDROID`、`IOS`）登入，可能會把你手機上的 LINE 登出。
- 不用 Windows 電腦版（`DESKTOPWIN`）：linejs 文件提到它缺少好幾個這個 App 會用到的 API。舊版留下的電腦版登入，下次啟動時會自動登出並清除。
- `LINE_VERSION` 可以指定要模擬的 App 版本號。

## 單獨測試 sidecar

```powershell
cd sidecar
$env:LINE_DATA_DIR = ".data"
deno run --allow-net --allow-env --allow-sys --allow-read --allow-write src/main.ts
```

接著輸入一行 JSON，例如 `{"id":1,"method":"login.qr"}`，回應和事件會印在畫面上。

## 疑難排解

- **找不到 Deno**：剛裝完 Deno 的話，重開終端機或 VS Code；或用 `DENO` 環境變數指定 deno.exe 的路徑。
- **更新 linejs**：版本固定寫在 `sidecar/deno.json`，要改三個地方：`@evex/linejs` 那一行、把 linejs 的 `srtp.ts` 換成 `./src/srtp.ts` 的那一行網址，和 `scopes` 裡把 `node:dgram` 換成 `./src/udp.ts` 的網址。少改第二個，通話二十幾分鐘後對方會聽不到聲音；少改第三個，群組通話裡大家會聽不到你。改完執行 `deno task test`，再執行 `npm run sidecar:build -- --force`。
- **登入一直失效**：LINE 可能改了協定。先看 [linejs](https://github.com/evex-dev/linejs) 有沒有新版。
- **登入失敗：`Request internal failed: status=404 method=getProfile`**：LINE 的加密閘道（`gf.line.naver.jp/enc`）從 2026-11-18 起對所有請求都回空白的 404（[linejs #280](https://github.com/evex-dev/linejs/issues/280)），而 linejs 預設會把 v3 登入憑證的聊天請求送到那裡。這個 App 預設改走一般端點，不經過加密閘道。等 LINE 修好後，可以在啟動前設定 `$env:LINE_LEGY_ENCRYPTED = "auto"` 改回 linejs 的預設行為。
- **「連不上 LINE 的伺服器」**：這台電腦目前連不到 LINE（例如網路擋了 LINE、平常要開 VPN 卻沒開）。登入資料還在，連得上之後 App 會自動登入；這時不要按「用 QR code 登入」，那會清掉存著的登入。
- **通話沒有聲音**：通話列上會寫出原因。
  - 對方聽不到你：到 Windows 的「設定 → 隱私權與安全性 → 麥克風」全部打開，再從 ⚙ →「通話的麥克風與喇叭」確認說話時音量有在動。
  - 你聽不到對方：Windows 如果問要不要讓 `line-sidecar` 通過防火牆，請按「允許」。通話走 UDP，有些公司網路和 VPN 會擋。
  - 對方聽到自己的回音：改用耳機，或把正在用的喇叭設成 Windows 的預設喇叭。
- **電話打不出去或接不起來**：看 `%APPDATA%\dev.local.linedesktop\logs\sidecar.log` 最後面，每一通電話走到哪一步都有記錄。通話用的是 linejs 的實驗功能，LINE 改協定時可能會突然不能用。
- **傳送到某些聊天不能加密**：對方沒有 Letter Sealing 金鑰（部分官方帳號），或群組裡有人關掉了 Letter Sealing（LINE 回 `E2EE_RETRY_PLAIN`、`member settings off`）時，App 會跟官方 App 一樣改用不加密的方式傳送文字和檔案。
- **QR 登入做到一半失敗**：如果 LINE 已經發出登入憑證，App 會保留它，按「重試恢復上次的登入」就能接著完成，不用重新掃描。改按「用 QR code 登入」的話，會先登出那個沒完成的工作階段再重新開始。每掃一次都會在帳號上建立新的工作階段，不要短時間內一直重掃。

## 授權

程式碼用 [MIT](LICENSE) 授權，依「現狀」提供，不做任何保證。使用的套件見[第三方授權](THIRD_PARTY_NOTICES.md)，使用風險見[免責聲明](DISCLAIMER.md)。「LINE」是其權利人的商標，這個專案跟權利人沒有關係。
