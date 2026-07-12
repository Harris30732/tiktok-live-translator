import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { pinyin } from 'pinyin-pro';
import translate from 'google-translate-api-x';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

// ---------- 語言偵測（用 Unicode range，不需額外 library） ----------
const RE_KANA = /[぀-ヿ]/;                          // 平假名・片假名 → 日文
const RE_HANGUL = /[가-힣ᄀ-ᇿ㄰-㆏]/; // 諺文 → 韓文
const RE_HAN = /\p{Script=Han}/u;                           // 漢字 → 中文
const RE_VI = /[ăâđêôơưĂÂĐÊÔƠƯ]|[Ạ-ỹ]/;           // 越南文專屬字母/聲調符號
const RE_LATIN = /[A-Za-z]/;                                // 拉丁字母 → 英文

// 回傳 zh / ja / ko / vi / en / other。順序重要：
// 假名先於漢字（日文夾雜漢字），諺文次之，再判漢字＝中文，最後才分越南文/英文。
function detectLang(text) {
  if (RE_KANA.test(text)) return 'ja';
  if (RE_HANGUL.test(text)) return 'ko';
  if (RE_HAN.test(text)) return 'zh';
  if (RE_VI.test(text)) return 'vi';
  if (RE_LATIN.test(text)) return 'en';
  return 'other';
}

// ---------- 拼音標註 ----------
const HAN_RUN = /\p{Script=Han}+|[^\p{Script=Han}]+/gu;

// 把文字切成 token：漢字帶拼音（整段送 pinyin-pro，多音字依上下文判斷），其他原樣保留
function annotatePinyin(text) {
  const tokens = [];
  const runs = text.match(HAN_RUN) || [];
  for (const run of runs) {
    if (/\p{Script=Han}/u.test(run[0])) {
      const pys = pinyin(run, { type: 'array', toneType: 'symbol' });
      Array.from(run).forEach((ch, i) => tokens.push({ t: ch, p: pys[i] || '' }));
    } else {
      tokens.push({ t: run, p: null });
    }
  }
  return tokens;
}

// 非中文訊息不加拼音，整段當一個 token 原樣顯示
const plainTokens = (text) => [{ t: text, p: null }];

// ---------- 翻譯佇列（序列化 + 最小間隔，避免打爆免費翻譯端點） ----------
const TRANSLATE_INTERVAL_MS = 350;
const CACHE_MAX = 500;
const translateCache = new Map();
const translateQueue = [];
let translating = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cacheSet(key, value) {
  if (translateCache.size >= CACHE_MAX) {
    translateCache.delete(translateCache.keys().next().value);
  }
  translateCache.set(key, value);
}

function requestTranslation(text, onDone) {
  if (translateCache.has(text)) {
    onDone(translateCache.get(text));
    return;
  }
  translateQueue.push({ text, onDone });
  pumpTranslateQueue();
}

async function pumpTranslateQueue() {
  if (translating) return;
  translating = true;
  while (translateQueue.length > 0) {
    const job = translateQueue.shift();
    try {
      const res = await translate(job.text, { to: 'vi', autoCorrect: false });
      cacheSet(job.text, res.text);
      job.onDone(res.text);
    } catch (err) {
      console.error('Translate failed:', err.message);
      job.onDone(null);
    }
    await sleep(TRANSLATE_INTERVAL_MS);
  }
  translating = false;
}

// ---------- TikTok 直播連線（每個 socket 一條） ----------
const RECONNECT_DELAYS_MS = [2000, 5000, 10000];

io.on('connection', (socket) => {
  let live = null;
  let username = null;
  let msgSeq = 0;
  let reconnectAttempt = 0;
  let closedByUser = false;

  const emitStatus = (state, detail) => socket.emit('status', { state, detail: detail || '' });

  function cleanupLive() {
    if (!live) return;
    try {
      live.removeAllListeners();
      live.disconnect();
    } catch {
      // 連線可能已經斷了
    }
    live = null;
  }

  async function connectLive() {
    cleanupLive();
    live = new TikTokLiveConnection(username, { enableExtendedGiftInfo: false });

    live.on(WebcastEvent.CHAT, (data) => {
      // v2.x 送出的是原始 WebcastChatMessage proto：留言文字在 content，暱稱在 user.nickname
      // （舊文件寫 data.comment，實測為 undefined，故以 content 為主、comment 為備援）
      const text = data.content || data.comment || '';
      if (!text.trim()) return;
      const id = ++msgSeq;
      const lang = detectLang(text);
      const msg = {
        id,
        lang,
        user: data.user?.nickname || data.user?.uniqueId || data.nickname || data.uniqueId || '匿名',
        text,
        // 只有中文才逐字標拼音，其他語言原樣顯示（不送 pinyin-pro）
        tokens: lang === 'zh' ? annotatePinyin(text) : plainTokens(text),
        ts: Date.now(),
      };
      socket.emit('chat', msg);
      // 越南文本身就是目標語言，不需翻譯；其餘語言都翻成越南文
      if (lang === 'vi') return;
      requestTranslation(text, (vi) => {
        socket.emit('translation', { id, vi: vi || '（翻譯失敗）', ok: vi !== null });
      });
    });

    live.on(ControlEvent.DISCONNECTED, () => {
      if (closedByUser) return;
      scheduleReconnect('連線中斷');
    });

    live.on(WebcastEvent.STREAM_END, () => {
      closedByUser = true;
      emitStatus('ended', '直播已結束');
      cleanupLive();
    });

    live.on(ControlEvent.ERROR, (err) => {
      console.error('TikTok connection error:', err?.exception?.message || err?.info || err);
    });

    try {
      emitStatus('connecting', `正在連接 @${username}…`);
      const state = await live.connect();
      reconnectAttempt = 0;
      const roomId = state?.roomId || state?.roomInfo?.roomId || '';
      emitStatus('connected', `已連接 @${username}${roomId ? `（房間 ${roomId}）` : ''}`);
    } catch (err) {
      const reason = err?.message || '未知錯誤';
      if (/live|online|offline|room|user/i.test(reason)) {
        emitStatus('error', `@${username} 目前沒有在直播，或帳號不存在`);
        cleanupLive();
      } else {
        scheduleReconnect(reason);
      }
    }
  }

  function scheduleReconnect(reason) {
    if (closedByUser || !username) return;
    if (reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
      emitStatus('error', `重連失敗（${reason}），請手動重新連接`);
      cleanupLive();
      return;
    }
    const delay = RECONNECT_DELAYS_MS[reconnectAttempt];
    reconnectAttempt += 1;
    emitStatus('reconnecting', `${reason}，${delay / 1000} 秒後重連（第 ${reconnectAttempt} 次）`);
    setTimeout(() => {
      if (!closedByUser && username) connectLive();
    }, delay);
  }

  socket.on('join', (payload) => {
    const name = String(payload?.username || '').trim().replace(/^@/, '');
    if (!name || !/^[\w.\-]{1,60}$/.test(name)) {
      emitStatus('error', '使用者名稱格式不正確');
      return;
    }
    closedByUser = false;
    reconnectAttempt = 0;
    username = name;
    connectLive();
  });

  socket.on('leave', () => {
    closedByUser = true;
    username = null;
    cleanupLive();
    emitStatus('idle', '已離開直播間');
  });

  socket.on('disconnect', () => {
    closedByUser = true;
    cleanupLive();
  });
});

server.listen(PORT, () => {
  console.log(`tiktok-live-translator running at http://localhost:${PORT}`);
});
