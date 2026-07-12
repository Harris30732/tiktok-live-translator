# TikTok 直播即時翻譯工具（tiktok-live-translator）

讓越南直播主在 TikTok 直播時，用旁邊的螢幕（iPad / 手機 / 電腦瀏覽器）即時看到聊天室的中文訊息，**每個漢字上方標註拼音**，並附上**越南文翻譯**。

## 功能

- **即時抓取聊天訊息**：輸入直播主 username 即可連接（透過 [tiktok-live-connector](https://github.com/zerodytrash/TikTok-Live-Connector)，不需要 TikTok API key）
- **拼音標註**：pinyin-pro 依上下文處理多音字，用 HTML `<ruby>` 顯示在漢字上方
- **越南文翻譯**：google-translate-api-x（免費，不需要 Google Cloud 帳號）
- **雙欄介面**：左欄原文 + 拼音，右欄越南文翻譯，每張翻譯卡片用 `#編號 + 原文引用` 標記對應哪句話，點卡片可跳回原文
- **即時推送**：Socket.IO WebSocket，新訊息自動滾到最下方
- **斷線重連**：TikTok 連線中斷自動重試（2s / 5s / 10s），Socket.IO 斷線自動重連並重新加入直播間
- **暗色主題 + RWD**：直播時不刺眼，手機 / 平板 / 電腦都能用

## 快速開始

```bash
npm install
npm start
```

打開 <http://localhost:3000>，輸入正在直播的 TikTok 直播主 username（不含 `@`），按「連接」。

> 注意：直播主必須**正在直播中**才能連接。

## 環境變數

| 變數 | 預設 | 說明 |
|------|------|------|
| `PORT` | `3000` | 伺服器監聽的 port（可選） |

## Docker 部署

```bash
docker build -t tiktok-live-translator .
docker run -p 3000:3000 tiktok-live-translator
```

### Zeabur

直接 import 這個 repo，Zeabur 會自動偵測 Dockerfile 建置，不需要額外設定。

## 專案結構

```
tiktok-live-translator/
├── package.json
├── server.js          # Express + Socket.IO + TikTok connector + 拼音 + 翻譯
├── public/
│   └── index.html     # 前端介面（含 CSS + JS）
├── Dockerfile
├── .gitignore
└── README.md
```

## 運作原理

```
TikTok 直播間 chat 事件
        │  tiktok-live-connector
        ▼
server.js ── pinyin-pro 加拼音（依上下文處理多音字）
        │
        ├── 立即推送原文 + 拼音（Socket.IO 'chat'）
        │
        └── 翻譯佇列（序列化 + 350ms 間隔 + LRU cache，避免 rate limit）
                │  google-translate-api-x → 越南文
                ▼
            推送翻譯（Socket.IO 'translation'，帶原訊息 id）
        ▼
index.html：左欄原文+拼音、右欄翻譯卡片（#id 引用原文）
```

## 限制

- 免費翻譯走 Google Translate 網頁端點，流量極大時可能被暫時限流（已用佇列 + 快取緩解）
- TikTok 可能不定期改版，若連不上請更新 `tiktok-live-connector` 到最新版

## License

MIT
