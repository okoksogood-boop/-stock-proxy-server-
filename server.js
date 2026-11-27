// ============================================================
// 台股即時分析 - 代理伺服器(Proxy Server)
// 版本:2026-11-28-E(新增 /api/twse/limitdown 上市跌停家數,用證交所每日收盤行情,比 OpenAPI 快更新)
// 前版:2026-11-28-D(TWII 少最近一根K棒時用 meta 收盤補上;期交所日盤改依序抓)
// 前版:2026-11-28-C(新增 /api/broker 券商分點、/api/overnight 美股夜間風險資料;前版 11-28-A 管理員帳密改從 Render 環境變數 ADMIN_USER/ADMIN_PASS 讀取)
// 前一版:2026-10-31(AI分析改成 3～4 句、句與句用「｜」分隔、每句開頭放方向符號,給網頁個股「AI分析」格依語氣上色)
// 前一版:2026-10-29(新增 /api/daytrade/:code 證交所當日沖銷交易標的TWTB4U,給網頁個股「⚡當沖參考」判斷能否當沖與當沖比率;與每日股票趨勢報表 2026-10-29-E 同一套邏輯)
// 前一版:2026-10-11(三個AI功能改用 Gemini Flash-Lite 優先、Groq 備援;需在Render設定 GEMINI_API_KEY)
// 前一版:2026-10-07(外資專屬功能四項與每日股票趨勢報表 2026-10-06-D 同步:新增
//   /api/foreign-holding/:code 外資及陸資持股比例路由,上市MI_QFIIS+上櫃insti/qfii雙來源,
//   上櫃持股比率欄位尾端帶百分比符號需額外剔除,否則解析會安靜地全部失敗)
// 作用:幫手機App向 Yahoo Finance / 證交所拿資料,
//      解決瀏覽器CORS安全限制無法直接抓取的問題
// ============================================================

const express = require('express');
const cors = require('cors');
const iconv = require('iconv-lite');

const app = express();
app.use(cors()); // 允許任何來源呼叫這台代理伺服器(給手機App用)
app.use(express.json());

const PORT = process.env.PORT || 3000;

// 判斷現在是否為台股交易時段(週一~週五 09:00-13:30,以台北時區為準,跟前端index.html的
// isTradingWindow()同一套邏輯,伺服器端另外實作一份是因為Node.js跟瀏覽器JS環境分開,
// 不能直接共用同一份函式定義)。原本isLiveSession只靠「現價時間戳記跟K線陣列最後一筆
// 時間差是否超過12小時」這個間接推論判斷,但半夜、假日這類收盤已久的時段,Yahoo回傳的
// 兩筆歷史資料時間差本來就常常超過12小時(可能剛好跨了假日或資料更新有delay),不代表
// 現在真的在盤中,導致半夜查詢也被誤判成「盤中即時報價」。加上這層真正的時間檢查當作
// 額外的AND條件,兩個條件都成立才真的算盤中
function isTaiwanTradingHours() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday').value;
  const hh = +parts.find((p) => p.type === 'hour').value;
  const mm = +parts.find((p) => p.type === 'minute').value;
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  const minutes = hh * 60 + mm;
  const isTradingTime = minutes >= 9 * 60 && minutes <= 13 * 60 + 30;
  return isWeekday && isTradingTime;
}

// 把unix時間戳記轉成台北時區的日期字串(YYYY-MM-DD),用來直接比對「這筆資料到底是哪一天的」,
// 比「兩筆資料時間差是否超過12小時」這種間接推論更可靠(詳見架構理念文件技術教訓第66條)
function toTaipeiDateStr(unixSeconds) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date(unixSeconds * 1000));
}

// 判斷「今天台北時間是否已經過了開盤時間(09:00)」,用來分辨:K線陣列最後一筆不是今天,
// 到底是「今天根本還沒開盤」這種正常情況(不用提醒),還是「已經開盤甚至收盤了,但Yahoo
// 陣列還沒補上今天資料」的異常情況(這正是2426那次收盤後查詢卻拿到前一日數值的根本原因,
// 需要額外提醒使用者)
function hasTaiwanMarketOpenedToday() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday').value;
  const hh = +parts.find((p) => p.type === 'hour').value;
  const mm = +parts.find((p) => p.type === 'minute').value;
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  return isWeekday && (hh * 60 + mm) >= 9 * 60;
}

// STOCK_DAY_ALL 10分鐘記憶體快取(給個股查詢的官方收盤價交叉比對用,避免每查一檔股票就
// 重新抓一次全市場快照;這份資料不管什麼時間點查都應該要有,不像即時報價系統那樣收盤已久
// 常常撲空,詳見架構理念文件技術教訓第67、74條)
let stockDayAllCache = { data: null, fetchedAt: 0 };
const STOCK_DAY_ALL_CACHE_MS = 10 * 60 * 1000;
async function getStockDayAllCached() {
  const now = Date.now();
  if (stockDayAllCache.data && (now - stockDayAllCache.fetchedAt) < STOCK_DAY_ALL_CACHE_MS) {
    return stockDayAllCache.data;
  }
  const response = await fetch('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL');
  const json = await response.json();
  stockDayAllCache = { data: json, fetchedAt: now };
  return json;
}

// ---------- 【2026-10-02】櫃買中心(上櫃)開放資料,10分鐘快取 ----------
// 證交所的 T86(三大法人)、MI_MARGN(融資融券)、TWT93U(借券)只涵蓋上市股,上櫃股(例如3105穩懋、
// 4903聯光通)原本一律查不到。與每日報表 2026-09-27-K 版同一套做法,改抓櫃買中心開放資料補上。
// 欄位名稱有不規則空格(例如「Dealers -TotalSell」),一律去空白、轉小寫後比對
const tpexCache = {};
const TPEX_CACHE_MS = 10 * 60 * 1000;
async function getTpexCached(endpoint) {
  const now = Date.now();
  const c = tpexCache[endpoint];
  if (c && c.data && (now - c.fetchedAt) < TPEX_CACHE_MS) return c.data;
  const r = await fetch(`https://www.tpex.org.tw/openapi/v1/${endpoint}`, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
  });
  const json = await r.json();
  const rows = Array.isArray(json) ? json : [];
  tpexCache[endpoint] = { data: rows, fetchedAt: now };
  return rows;
}
function tpexField(row, normalizedName) {
  for (const k of Object.keys(row)) {
    if (k.replace(/\s/g, '').toLowerCase() === normalizedName) return row[k];
  }
  return undefined;
}
function tpexNum(v) {
  const n = parseFloat(String(v ?? '').replace(/,/g, '').trim());
  return isNaN(n) ? null : n;
}
// 民國日期 1150924 → 2026-09-24
function rocToIso(roc) {
  const m = String(roc || '').trim().match(/^(\d{3})(\d{2})(\d{2})$/);
  return m ? `${+m[1] + 1911}-${m[2]}-${m[3]}` : null;
}
async function findTpexRow(endpoint, code) {
  const rows = await getTpexCached(endpoint);
  return rows.find((r) => String(r.SecuritiesCompanyCode || '').trim() === code) || null;
}

// ---------- 【2026-10-02】AI回傳JSON的小瑕疵修補(與每日報表 ConvertFrom-AIJsonText 同一套) ----------
// 直接解析 → 抓大括號區塊 → 修補(數字後多引號、右括號前多逗號、少右大括號)。全部失敗回傳 null
function repairAIJsonText(text) {
  let t = String(text || '').trim();
  t = t.replace(/("[A-Za-z_]+"\s*:\s*-?\d+(?:\.\d+)?)"(\s*[,}\]])/g, '$1$2');
  t = t.replace(/,\s*([}\]])/g, '$1');
  const open = (t.match(/\{/g) || []).length, close = (t.match(/\}/g) || []).length;
  if (open > close) t += '}'.repeat(open - close);
  return t;
}
function parseAIJson(text) {
  const raw = String(text || '').replace(/^```json\s*/, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(raw); } catch (e) { /* 往下嘗試 */ }
  let candidate = raw;
  const m = raw.match(/\{[\s\S]*\}/);
  if (m) {
    candidate = m[0];
    try { return JSON.parse(candidate); } catch (e) { /* 往下嘗試 */ }
  } else if (raw.indexOf('{') >= 0) {
    candidate = raw.slice(raw.indexOf('{'));
  }
  try { return JSON.parse(repairAIJsonText(candidate)); } catch (e) { return null; }
}

// ---------- 搜尋記錄(存在記憶體中,伺服器重啟/休眠喚醒會清空,免費方案無永久硬碟) ----------
const searchLogs = [];
const MAX_LOGS = 500;
// 【2026-11-28-A】管理員帳密改從 Render 後台 Environment 讀取(ADMIN_USER、ADMIN_PASS),程式碼裡不再寫死
// (這個 repo 是 Public,寫在程式裡等於公開;使用者規則:金鑰、密碼一律不可寫死在程式碼裡)。沒設定時管理員功能關閉
const ADMIN_USER = process.env.ADMIN_USER || null;
const ADMIN_PASS = process.env.ADMIN_PASS || null;
if (!ADMIN_USER || !ADMIN_PASS) {
  console.warn('⚠️ 尚未設定 ADMIN_USER / ADMIN_PASS 環境變數,查看搜尋紀錄的管理員功能已關閉(請至Render後台Environment分頁設定)。');
}

// ---------- 健康檢查(確認伺服器有正常運作) ----------
app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: '台股代理伺服器運作中' });
});

// ---------- 直接提供網頁本身(打開這個伺服器的網址就能看到App,不用再下載檔案) ----------
app.use(express.static('public'));

// ---------- 記錄一筆搜尋(前端每次查詢股票時呼叫) ----------
app.post('/api/log-search', (req, res) => {
  const { code, isGuest } = req.body || {};
  if (!code) return res.status(400).json({ error: '缺少code' });
  searchLogs.unshift({
    time: new Date().toISOString(),
    code: String(code).slice(0, 20),
    type: isGuest ? '訪客' : '會員',
    ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress || '未知',
  });
  if (searchLogs.length > MAX_LOGS) searchLogs.length = MAX_LOGS;
  res.json({ ok: true });
});

// ---------- 查看搜尋記錄(僅限登入者使用,需帶帳號密碼驗證) ----------
app.get('/api/admin/logs', (req, res) => {
  const { user, pass } = req.query;
  if (!ADMIN_USER || !ADMIN_PASS) {
    return res.status(503).json({ error: '管理員功能尚未設定(請在 Render 後台 Environment 設定 ADMIN_USER、ADMIN_PASS)' });
  }
  if (user !== ADMIN_USER || pass !== ADMIN_PASS) {
    return res.status(401).json({ error: '帳號或密碼錯誤' });
  }
  res.json({ logs: searchLogs, note: '記錄存於伺服器記憶體,重啟或休眠喚醒後會清空' });
});

// ---------- 個股即時股價資料(轉發 Yahoo Finance) ----------
// 用法: GET /api/stock/2330  (自動嘗試上市.TW / 上櫃.TWO)
app.get('/api/stock/:code', async (req, res) => {
  const code = req.params.code.trim();
  // 大盤加權指數為特殊代碼,直接用^TWII查詢,不加.TW/.TWO後綴(這兩個後綴只適用一般個股);
  // 新增相對強弱RS指標時需要抓大盤同期收盤價當基準,所以這裡要能正確處理TWII
  const suffixes = code.toUpperCase() === 'TWII' ? [''] : ['.TW', '.TWO'];
  const symbolBase = code.toUpperCase() === 'TWII' ? '^TWII' : code;
  let bestPartial = null;

  for (const suf of suffixes) {
    try {
      const cacheBuster = Date.now();
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbolBase}${suf}?range=6mo&interval=1d&_=${cacheBuster}`;
      const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' },
      });
      if (!response.ok) continue;
      const json = await response.json();
      const result = json?.chart?.result?.[0];
      if (!result) continue;

      const quote = result.indicators.quote[0];
      const adjCloseArr = result.indicators.adjclose?.[0]?.adjclose || null; // 還原股價(反映除權息調整),Yahoo預設會提供
      const validIdx = quote.close
        .map((v, i) => (v != null ? i : -1))
        .filter((i) => i >= 0);
      if (validIdx.length === 0) continue;

      // 判斷這筆資料是不是「已經跟上今天」:直接比對K線陣列最後一筆的日期(台北時區)是否
      // 等於今天,比「兩筆資料時間差是否超過12小時」這種間接推論更可靠(技術教訓第66條)。
      let timestamps = validIdx.map((i) => result.timestamp[i]);
      let closesArr = validIdx.map((i) => quote.close[i]);
      let validIdxUsed = validIdx;
      const meta = result.meta;
      const todayStr = toTaipeiDateStr(Date.now() / 1000);

      // ---- 幽靈K棒偵測與移除 ----
      // 【問題】Yahoo會在「交易時段還沒開始」的時候,就先在K線陣列尾端放一根當天的K棒,
      // 收盤價直接沿用上一個交易日。非交易日整天都是這樣,交易日則是開盤前(09:00之前)會這樣。
      // 【影響】漲跌幅是拿 closes[n-1] 減 closes[n-2] 算的,兩者相同就變成0%;
      // 而且均線、前高、量比、K線型態全都會被這根假K棒拉歪,不只是漲跌幅一欄。
      // 【判斷依據】不是看成交量(實測那根棒子是有少量成交量的,用量判斷會漏掉),
      // 而是看「這根K棒代表的交易時段有沒有真的開始過」——hasTaiwanMarketOpenedToday()
      // 同時涵蓋週末與平日開盤前兩種情況。
      // 【限制】這裡只判斷週末與開盤前,沒有國定假日清單,所以春節等連假期間仍可能殘留;
      // 主報表(PowerShell版)有完整的假日清單可以處理得更精確。
      if (timestamps.length >= 3) {
        const lastBarIsToday = toTaipeiDateStr(timestamps[timestamps.length - 1]) === todayStr;
        if (lastBarIsToday && !hasTaiwanMarketOpenedToday()) {
          validIdxUsed = validIdx.slice(0, -1);
          timestamps = timestamps.slice(0, -1);
          closesArr = closesArr.slice(0, -1);
        }
      }

      const lastArrayTime = timestamps[timestamps.length - 1];
      const lastBarDateStr = toTaipeiDateStr(lastArrayTime);
      const isArrayUpToDate = lastBarDateStr === todayStr;
      const marketOpenedToday = hasTaiwanMarketOpenedToday();

      let isLiveSession = false; // 現在還在09:00-13:30盤中,顯示的是還在跳動的即時價
      let isPendingTodayUpdate = false; // 今天已經開盤甚至收盤,但Yahoo K線陣列還沒補上今天資料
      if (!isArrayUpToDate && marketOpenedToday && meta?.regularMarketPrice != null && meta?.regularMarketTime) {
        const metaDateStr = toTaipeiDateStr(meta.regularMarketTime);
        if (metaDateStr === todayStr) {
          // meta(即時報價)已經是今天的資料,陣列還沒跟上——不能直接把陣列最後一筆
          // (其實是前一交易日收盤價)當成今天的價格顯示,這正是2426那次「收盤後查詢卻拿到
          // 前一日數值」的根本原因。改用meta的即時價當作目前最準確的「今天」價格,並依現在
          // 是否還在09:00-13:30內,分別標示成「盤中即時報價」或「今日已收盤但資料來源更新中」
          if (isTaiwanTradingHours()) {
            isLiveSession = true;
          } else {
            isPendingTodayUpdate = true;
          }
        }
      }
      const usingMetaPrice = isLiveSession || isPendingTodayUpdate;
      // 第三種情況:今天已開盤,陣列沒跟上,但連meta的即時報價來源都還沒有今天的資料
      // (例如剛開盤瞬間、或Yahoo這檔股票的即時報價來源本身也delay),此時完全沒有今天的
      // 任何資料可用,不能假裝有——明確標示「尚無今日資料」,而不是靜默顯示前一日數值
      const noTodayDataYet = marketOpenedToday && !isArrayUpToDate && !usingMetaPrice;

      const payload = {
        code,
        market: suf === '.TW' ? '上市' : '上櫃',
        name: result.meta?.longName || result.meta?.shortName || code,
        opens: validIdxUsed.map((i) => quote.open[i]),
        closes: closesArr,
        highs: validIdxUsed.map((i) => quote.high[i]),
        lows: validIdxUsed.map((i) => quote.low[i]),
        volumes: validIdxUsed.map((i) => quote.volume[i]),
        adjCloses: adjCloseArr ? validIdxUsed.map((i) => adjCloseArr[i]) : null, // 供前端計算技術指標用,避免除權息造成假訊號
        timestamps,
        insufficientData: validIdxUsed.length < 20,
        dataPoints: validIdxUsed.length,
        liveQuote: usingMetaPrice ? meta.regularMarketPrice : null, // 盤中即時或今日資料剛更新時,額外提供這個欄位,前端可選擇用來顯示「現價」
        isLiveSession,
        isPendingTodayUpdate, // 🆕今天已開盤/收盤但Yahoo陣列還沒更新,前端要提醒使用者這筆是剛更新、尚未定案的資料
        noTodayDataYet, // 🆕今天已開盤但連即時報價來源都還沒有今天資料,前端要明確提醒這是前一交易日資料
        dataAsOfDate: usingMetaPrice ? todayStr : lastBarDateStr, // 🆕目前顯示的價格實際對應哪一個交易日,供前端誠實標示
      };
      // 【2026-11-28-D】大盤加權(TWII)K線陣列少了最近一個交易日時,用 meta 的收盤補一根(只限 TWII、只在非盤中)。
      //   11/28(六)實測:網頁 🚦 用到的加權最後一根是 11/26,每日報表(證交所資料)已有 11/27,判斷差了一天
      if (code.toUpperCase() === 'TWII' && meta && meta.regularMarketPrice != null && meta.regularMarketTime && !isTaiwanTradingHours()) {
        const metaDate = toTaipeiDateStr(meta.regularMarketTime);
        const lastDate = payload.timestamps.length ? toTaipeiDateStr(payload.timestamps[payload.timestamps.length - 1]) : '';
        if (metaDate > lastDate && metaDate <= todayStr) {
          const px = meta.regularMarketPrice;
          payload.closes.push(px); payload.opens.push(px);
          payload.highs.push(meta.regularMarketDayHigh != null ? meta.regularMarketDayHigh : px);
          payload.lows.push(meta.regularMarketDayLow != null ? meta.regularMarketDayLow : px);
          payload.volumes.push(meta.regularMarketVolume != null ? meta.regularMarketVolume : 0);
          if (payload.adjCloses) payload.adjCloses.push(px);
          payload.timestamps.push(meta.regularMarketTime);
          payload.dataAsOfDate = metaDate; payload.appendedFromMeta = true;
        }
      }

      // ---- 跟證交所官方每日收盤總表(STOCK_DAY_ALL)交叉比對,偵測Yahoo資料異常 ----
      // 原本用mis.twse.com.tw即時報價系統比對,但那套系統是設計給盤中查詢用的,收盤已久的
      // 時段常常查不到有效資料,導致這層防護悄悄地什麼都沒抓到就跳過、完全沒發揮作用
      // (架構理念文件技術教訓第67、74條已經記錄過同一個問題,主報表PowerShell版也已經改用
      // 這個資料源)。改用STOCK_DAY_ALL並加上10分鐘快取,落差門檻同步成跟主報表一致的1%
      // (主報表用Get-TWSEMarketSnapshot比對時是>1%就提醒,原本網頁版這裡誤用5%,已統一)。
      // STOCK_DAY_ALL目前只涵蓋上市股票,上櫃(.TWO)暫時沒有這層防護,跟主報表的既有限制一致。
      try {
        if (suf === '.TW') {
          const dayAll = await getStockDayAllCached();
          const dayAllItem = Array.isArray(dayAll) ? dayAll.find((it) => it.Code === code) : null;
          const officialClose = dayAllItem?.ClosingPrice != null ? parseFloat(dayAllItem.ClosingPrice) : null;
          // 官方當日漲跌:用來確認「漲跌幅算出0%」到底是真平盤還是資料有問題。
          // Yahoo偶爾會給出與前一日相同的收盤價,光看數字無從分辨;證交所說漲跌是0就是真平盤。
          // 與主報表 2026-09-24-A 的做法一致
          const officialChange = dayAllItem?.Change != null && dayAllItem.Change !== '' ? parseFloat(dayAllItem.Change) : null;
          if (officialChange != null && !isNaN(officialChange)) {
            payload.officialChange = officialChange;
          }
          const yahooPrice = payload.liveQuote != null ? payload.liveQuote : closesArr[closesArr.length - 1];
          if (officialClose != null && !isNaN(officialClose) && officialClose > 0 && yahooPrice != null) {
            const gapPct = Math.abs(yahooPrice - officialClose) / officialClose * 100;
            if (gapPct > 1) {
              payload.priceDiscrepancy = {
                yahooPrice,
                twsePrice: officialClose,
                gapPct: Math.round(gapPct * 100) / 100,
              };
            }
          }
        }
      } catch (e) {
        // 交叉比對失敗不影響主要查詢結果,靜默略過即可,不用讓整個查詢因此失敗
      }

      if (validIdx.length >= 20) return res.json(payload); // 資料足夠,直接回傳
      if (!bestPartial) bestPartial = payload; // 資料不足20筆,先記住,繼續嘗試另一個後綴看是否有更完整的
    } catch (e) {
      continue;
    }
  }
  // 兩種後綴都試過:若有查到但資料不足(通常是新上市股票),仍回傳讓前端顯示說明,而非直接判定查無資料
  if (bestPartial) return res.json(bestPartial);
  return res.status(404).json({ error: `查無「${code}」的資料,請確認代號是否正確` });
});

// ---------- 全市場快照(轉發證交所 STOCK_DAY_ALL,含中文股票名稱、可用於熱門股篩選等進階功能) ----------
app.get('/api/twse/snapshot', async (req, res) => {
  try {
    const url = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
    const response = await fetch(url);
    const json = await response.json();
    return res.json(json);
  } catch (e) {
    return res.status(500).json({ error: '取得全市場快照失敗' });
  }
});

// ---------- 【2026-10-29】證交所當日沖銷交易標的及成交量值(TWTB4U),30分鐘快取 ----------
// 與每日股票趨勢報表 2026-10-29-E 的 ConvertFrom-TwseDayTradeJson 同一套解析:找欄位含「代號」與「成交股數」的表格,
// 「暫停…」欄位有內容=暫停先賣後買。只涵蓋上市股;上櫃股目前沒有官方來源。
// 欄位名稱是依證交所網頁推定,第一次實際使用時請看 /api/daytrade/2330 回傳的 fields 確認
function parseTwseDayTradeJson(json) {
  const dict = {};
  let fieldsSeen = null;
  if (!json || String(json.stat) !== 'OK') return { dict, fieldsSeen };
  const tables = [];
  if (Array.isArray(json.tables)) tables.push(...json.tables);
  if (json.fields && json.data) tables.push({ fields: json.fields, data: json.data });
  if (json.creditFields && json.creditList) tables.push({ fields: json.creditFields, data: json.creditList });
  for (const t of tables) {
    if (!t || !Array.isArray(t.fields) || !Array.isArray(t.data)) continue;
    const f = t.fields.map((x) => String(x).replace(/\s/g, ''));
    let iC = -1, iS = -1, iV = -1;
    f.forEach((name, k) => {
      if (iC < 0 && /代號/.test(name)) iC = k;
      else if (/暫停/.test(name)) iS = k;
      else if (iV < 0 && /成交股數/.test(name)) iV = k;
    });
    if (iC < 0 || iV < 0) continue;
    for (const row of t.data) {
      const code = String(row[iC] || '').trim();
      if (!/^\d{4,6}[A-Z]?$/.test(code)) continue;
      const flag = iS >= 0 ? String(row[iS] || '').replace(/\s/g, '') : '';
      dict[code] = { suspended: flag !== '', shares: tpexNum(row[iV]) };
    }
    if (Object.keys(dict).length) { fieldsSeen = f; break; }
  }
  return { dict, fieldsSeen };
}
let dayTradeCache = { dict: null, date: null, fields: null, fetchedAt: 0, error: null };
const DAYTRADE_CACHE_MS = 30 * 60 * 1000;
async function getTwseDayTradeCached() {
  const now = Date.now();
  if (dayTradeCache.dict && (now - dayTradeCache.fetchedAt) < DAYTRADE_CACHE_MS) return dayTradeCache;
  let lastErr = null;
  // 從今天(台北時間)往前找最多7天,找到第一個有資料的交易日(收盤後才會公布當天資料)
  for (let back = 0; back < 7; back++) {
    const d = new Date(now - back * 86400000);
    const ds = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(d).replace(/-/g, '');
    const urls = [
      `https://www.twse.com.tw/rwd/zh/dayTrading/TWTB4U?date=${ds}&selectType=All&response=json`,
      `https://www.twse.com.tw/exchangeReport/TWTB4U?response=json&date=${ds}&selectType=All`,
    ];
    for (const u of urls) {
      try {
        const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } });
        if (!r.ok) { lastErr = `HTTP ${r.status}`; continue; }
        const json = await r.json();
        const { dict, fieldsSeen } = parseTwseDayTradeJson(json);
        if (Object.keys(dict).length) {
          dayTradeCache = { dict, date: `${ds.slice(0, 4)}-${ds.slice(4, 6)}-${ds.slice(6, 8)}`, fields: fieldsSeen, fetchedAt: now, error: null };
          return dayTradeCache;
        }
        lastErr = `沒有資料(stat=${json && json.stat})`;
        break; // 這一天沒資料(假日或還沒公布),換前一天,不用再試第二個網址
      } catch (e) { lastErr = e.message; }
    }
    await new Promise((ok) => setTimeout(ok, 500)); // 證交所有頻率限制,間隔一下
  }
  dayTradeCache = { dict: null, date: null, fields: null, fetchedAt: 0, error: lastErr };
  return dayTradeCache;
}
// 用法: GET /api/daytrade/2330 → { available, date, listed, suspended, shares, fields }
app.get('/api/daytrade/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const c = await getTwseDayTradeCached();
    if (!c.dict) return res.json({ available: false, error: c.error || '取得失敗' });
    const hit = c.dict[code];
    return res.json({ available: true, date: c.date, listed: !!hit, suspended: hit ? hit.suspended : null, shares: hit ? hit.shares : null, fields: c.fields });
  } catch (e) {
    return res.json({ available: false, error: e.message });
  }
});

// ---------- 上櫃股票名稱備援查詢(上市快照查不到時使用,自動偵測UTF8/Big5編碼) ----------
// 用法: GET /api/otc-name/6213
app.get('/api/otc-name/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = `http://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=otc_${code}.tw`;
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const buffer = Buffer.from(await response.arrayBuffer());
    let text;
    try {
      text = buffer.toString('utf8');
      if (text.includes('\uFFFD')) throw new Error('not utf8');
    } catch (e) {
      text = iconv.decode(buffer, 'big5');
    }
    const json = JSON.parse(text);
    const item = json?.msgArray?.[0];
    const name = item?.nf || item?.n || null;
    return res.json({ code, name });
  } catch (e) {
    return res.json({ code, name: null });
  }
});

// ---------- 個股重大訊息公告(官方公開資訊觀測站合法公開揭露,非內線消息) ----------
// Groq金鑰只從Render後台的Environment變數讀取,程式碼裡完全不寫死金鑰。
// 原因:這個repo是Public,金鑰若寫在程式碼裡等於公開曝光,會被GitGuardian等掃描工具偵測到並被Groq自動撤銷。
// 之後要換金鑰,只需要去Render後台Environment分頁改GROQ_API_KEY這個變數、儲存即可自動重新部署。
const GROQ_API_KEY = process.env.GROQ_API_KEY || null;
if (!GROQ_API_KEY) {
  console.warn('⚠️ 尚未設定 GROQ_API_KEY 環境變數,AI相關功能(問AI、AI分析)將無法使用,請至Render後台Environment分頁設定。');
}

// 判斷Groq API回應是否為「金鑰失效/無效」這類錯誤,以便顯示對使用者友善的提醒,而不是原始除錯JSON
function isInvalidKeyResponse(json) {
  return json?.error?.code === 'invalid_api_key' || (typeof json?.error?.message === 'string' && /invalid api key/i.test(json.error.message));
}

// ---------- 共用的 Groq 呼叫 + 重試機制 ----------
// 原本每個AI端點都是「打一次,失敗就把原始錯誤JSON丟給使用者看」。實務上Groq會偶發回覆
// json_validate_failed(400):這是推理模型在 response_format: json_object 模式下,內部思考
// 過程偶爾沒有正確收尾成合法JSON造成的,跟金鑰、額度、參數都無關,重試一次通常就成功了。
// 主報表(PowerShell版)早就有重試,網頁版一直沒有,所以同一個偶發問題在網頁版會直接變成
// 使用者眼前的一長串英文錯誤訊息。這裡補上同一套重試,並多做一件事:
// 最後一次嘗試時拿掉 response_format,改用純提示詞要求輸出JSON、由我們自己剝除```json```圍欄
// 後解析——因為 json_validate_failed 正是這個參數本身引起的,拿掉它才是真正對症下藥的退路。
function sleepMs(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function callGroqWithRetry(bodyObj, label, maxRetries = 3) {
  const url = 'https://api.groq.com/openai/v1/chat/completions';
  let lastJson = null;
  let lastStatus = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const isLastAttempt = attempt === maxRetries;
    const body = { ...bodyObj };
    // 最後一次嘗試:拿掉造成 json_validate_failed 的 response_format 參數再試一次
    if (isLastAttempt && body.response_format) delete body.response_format;
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
        body: JSON.stringify(body),
      });
      const json = await r.json();
      const content = json?.choices?.[0]?.message?.content;
      if (content) return { ok: true, content };

      lastJson = json;
      lastStatus = r.status;
      // 金鑰無效:重試再多次也不會成功,直接回報讓使用者去換金鑰
      if (isInvalidKeyResponse(json)) return { ok: false, invalidKey: true, status: r.status, json };
      const raw = JSON.stringify(json);
      // 當日額度用完:同樣重試無益
      if (/tokens per day|TPD/i.test(raw)) return { ok: false, quotaExhausted: true, status: r.status, json };

      console.error(`Groq ${label} 第${attempt}/${maxRetries}次失敗 (HTTP ${r.status}):`, raw.slice(0, 500));
      if (!isLastAttempt) {
        const isRateLimit = r.status === 429 || /rate_limit/i.test(raw);
        await sleepMs(isRateLimit ? 3000 : 800);
      }
    } catch (e) {
      console.error(`Groq ${label} 第${attempt}/${maxRetries}次例外:`, e.message);
      lastJson = { error: { message: e.message } };
      if (!isLastAttempt) await sleepMs(800);
    }
  }
  return { ok: false, status: lastStatus, json: lastJson };
}


// ---------- 【2026-10-11】Gemini Flash-Lite(優先使用)----------
// 使用者要求:網頁版三個AI功能(AI綜合分析、問AI、公告利多利空)改用 Gemini Flash-Lite。
// 原因:Groq gpt-oss-20b 的每日額度(1000次)跟桌機「每日股票趨勢報表」的個股分析共用,網頁點越多報表越少;
//       Flash-Lite 每天500次,桌機只在Groq失敗時才當備援,幾乎用不到。
// 金鑰只從 Render 後台 Environment 的 GEMINI_API_KEY 讀取,程式碼裡不寫死(這個repo是Public)。
// Gemini 失敗(沒設金鑰、額度用完、服務異常)時自動退回原本的 Groq,所以兩把金鑰都設時最穩。
// 模型名稱會改版(寫死會失效):先向 Google 查可用模型,自動挑版本最新的穩定版 Flash-Lite,查不到才用預設名稱。
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || null;
const GEMINI_DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
if (!GEMINI_API_KEY) {
  console.warn('⚠️ 尚未設定 GEMINI_API_KEY 環境變數,AI功能會改用 Groq(請至Render後台Environment分頁設定)。');
}
let geminiModelCache = { at: 0, models: null };

// 從模型名稱取出版本號(例如 gemini-3.5-flash-lite → 3.5),用來排出最新版
function geminiVersionOf(name) {
  const m = /^gemini-(\d+(?:\.\d+)?)-/.exec(name);
  return m ? parseFloat(m[1]) : 0;
}
async function getGeminiLiteModels() {
  if (geminiModelCache.models && Date.now() - geminiModelCache.at < 6 * 3600 * 1000) return geminiModelCache.models;
  let picked = [];
  try {
    const r = await fetch(`${GEMINI_BASE}/models?pageSize=1000`, { headers: { 'x-goog-api-key': GEMINI_API_KEY } });
    const json = await r.json();
    const names = (json.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((n) => /^gemini-\d+(\.\d+)?-flash-lite/.test(n) && !/tts|image|audio|live/i.test(n));
    // 穩定版優先(名稱沒有 preview/exp),同類再依版本新到舊
    picked = names.sort((a, b) => {
      const pa = /preview|exp/i.test(a) ? 1 : 0, pb = /preview|exp/i.test(b) ? 1 : 0;
      if (pa !== pb) return pa - pb;
      return geminiVersionOf(b) - geminiVersionOf(a);
    });
  } catch (e) {
    console.error('Gemini 查詢可用模型失敗,改用預設名稱:', e.message);
  }
  if (!picked.length) picked = [GEMINI_DEFAULT_MODEL];
  geminiModelCache = { at: Date.now(), models: picked.slice(0, 3) };
  return geminiModelCache.models;
}

// 呼叫 Gemini;回傳 { ok, content, model } 或 { ok:false, quotaExhausted?, invalidKey?, error }
async function callGeminiWithRetry(prompt, { json = false, maxOutputTokens = 2048 } = {}, label = '') {
  if (!GEMINI_API_KEY) return { ok: false, error: '未設定 GEMINI_API_KEY' };
  const models = await getGeminiLiteModels();
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens, ...(json ? { responseMimeType: 'application/json' } : {}) },
  };
  let last = { ok: false, error: '未知錯誤' };
  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await fetch(`${GEMINI_BASE}/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
          body: JSON.stringify(body),
        });
        const data = await r.json();
        if (r.ok) {
          // 跳過「思考」段落(thought:true),只取最終回答文字
          const parts = data?.candidates?.[0]?.content?.parts || [];
          const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('').trim();
          if (text) return { ok: true, content: text, model };
          last = { ok: false, error: `回應沒有文字(finishReason=${data?.candidates?.[0]?.finishReason})` };
        } else {
          const raw = JSON.stringify(data);
          if (r.status === 400 && /API_KEY_INVALID|API key not valid/i.test(raw)) return { ok: false, invalidKey: true, error: raw.slice(0, 300) };
          if (r.status === 429 || /RESOURCE_EXHAUSTED/i.test(raw)) {
            if (/PerDay|per day/i.test(raw) || /limit: 0/.test(raw)) { last = { ok: false, quotaExhausted: true, error: raw.slice(0, 300) }; break; }
            last = { ok: false, error: raw.slice(0, 300) };
            if (attempt < 2) { await sleepMs(3000); continue; }
            break;
          }
          if (r.status === 404 || /NOT_FOUND|not supported/i.test(raw)) { last = { ok: false, error: raw.slice(0, 300) }; break; } // 換下一個模型
          last = { ok: false, error: `HTTP ${r.status} ${raw.slice(0, 300)}` };
        }
      } catch (e) {
        last = { ok: false, error: e.message };
      }
      console.error(`Gemini ${label} ${model} 第${attempt}/2次失敗:`, last.error);
      if (attempt < 2) await sleepMs(800);
    }
    if (last.quotaExhausted) {
      // 每日額度用完:這次執行期間其他模型也是同一份額度,不再浪費時間嘗試
      break;
    }
  }
  return last;
}

// 三個AI功能共用:先用 Gemini Flash-Lite,失敗再退回原本的 Groq(同一份提示詞)
async function callAI(groqBody, label) {
  const prompt = groqBody?.messages?.[0]?.content || '';
  const json = !!groqBody.response_format;
  if (GEMINI_API_KEY) {
    const g = await callGeminiWithRetry(prompt, { json, maxOutputTokens: groqBody.max_completion_tokens || 2048 }, label);
    if (g.ok) return { ok: true, content: g.content, engine: `Gemini(${g.model})` };
    console.error(`Gemini ${label} 失敗,改用 Groq:`, g.error);
    if (!GROQ_API_KEY) return g;
  }
  if (!GROQ_API_KEY) return { ok: false, error: '沒有設定任何AI金鑰' };
  const r = await callGroqWithRetry(groqBody, label);
  if (r.ok) r.engine = 'Groq(openai/gpt-oss-20b)';
  return r;
}

// 把失敗結果轉成一句使用者看得懂的中文,而不是把原始英文JSON整段丟到畫面上
function describeGroqFailure(result) {
  if (result.invalidKey) return '⚠️ AI金鑰已失效,請前往 Render 後台的 Environment 設定更新 GEMINI_API_KEY 或 GROQ_API_KEY';
  if (result.quotaExhausted) return '⚠️ 今日AI額度已用完,請明日再試(額度每日重置)';
  return '⚠️ AI分析暫時無法取得(AI服務回應異常,已自動重試多次仍未成功),請稍後再查詢一次。其餘技術面與籌碼面數據不受影響,仍可正常參考。';
}

// ---------- 互動問答:根據已查詢到的股票資料回答使用者問題 ----------
app.post('/api/ask', async (req, res) => {
  const { question, context } = req.body || {};
  if (!question || !context) return res.status(400).json({ error: '缺少必要參數' });
  if (!GROQ_API_KEY && !GEMINI_API_KEY) {
    return res.json({ answer: '⚠️ AI功能尚未設定金鑰,請至 Render 後台的 Environment 設定 GROQ_API_KEY(申請新金鑰:https://console.groq.com/keys)' });
  }
  try {
    const prompt = `你是一位台股分析助手。以下是某檔股票目前的數據資料:\n\n${context}\n\n使用者問題:${question}\n\n請根據以上資料回答,語氣像專業分析師一樣客觀中立,回答控制在150字以內。如果資料不足以回答,請誠實說明資料不足。請勿給出「保證上漲」「一定要買」「現在就賣」這類武斷確定性的投資建議,可以提供技術面/基本面/籌碼面的客觀解讀,並在回答最後提醒最終決策需自行判斷、非投資建議。`;
    const result = await callAI({
      model: 'openai/gpt-oss-20b',
      messages: [{ role: 'user', content: prompt }],
    }, '/api/ask');
    if (!result.ok) {
      return res.json({ answer: describeGroqFailure(result) });
    }
    return res.json({ answer: result.content, engine: result.engine });
  } catch (e) {
    console.error('Groq /api/ask 例外錯誤:', e);
    return res.status(500).json({ error: `AI回答失敗:${e.message}` });
  }
});

// ---------- AI情緒分析(呼叫Groq API,判斷重大訊息利多/利空/中性;API金鑰只在伺服器端使用,不會暴露給瀏覽器) ----------
async function getAnnouncementSentiment(items) {
  if (!items || items.length === 0) return {};
  try {
    const itemsForPrompt = items.map((it, i) => {
      // 優先使用完整「說明」內容(較長、資訊較完整),沒有的話退回只用「主旨」;限制300字避免內容過長
      let text = it.detail && it.detail.trim().length > 0 ? `${it.subject}。詳細內容:${it.detail}` : it.subject;
      if (text.length > 300) text = text.slice(0, 300);
      return { id: i, subject: text };
    });
    const prompt = `你是台股分析助手。以下是股票重大訊息公告內容清單,請針對每一則判斷對股價可能是「利多」「利空」或「中性」,並給一句話簡短理由(15字以內)。請務必只回傳JSON物件,格式如下,不要有其他文字說明:\n{"items":[{"id":0,"sentiment":"利多/利空/中性","reason":"簡短理由"}]}\n\n公告清單:\n${JSON.stringify(itemsForPrompt)}`;

    const result = await callAI({
      model: 'openai/gpt-oss-20b',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
    }, 'getAnnouncementSentiment');
    if (!result.ok) return {};
    // 【2026-10-02】改用共用的三段式解析(直接解析→抓大括號→修補小瑕疵)
    const parsed = parseAIJson(result.content);
    if (!parsed) return {};
    const arr = parsed.items || parsed;
    if (!Array.isArray(arr)) return {};
    const map = {};
    for (const item of arr) map[item.id] = { sentiment: item.sentiment, reason: item.reason };
    return map;
  } catch (e) {
    return {};
  }
}

app.get('/api/announcements/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://openapi.twse.com.tw/v1/opendata/t187ap04_L';
    const response = await fetch(url);
    const json = await response.json();

    // 官方欄位名稱有時會帶有前後空格(例如"主旨 "而非"主旨"),用寬鬆比對取值避免抓空
    const getField = (obj, pattern) => {
      const key = Object.keys(obj).find((k) => k.trim() === pattern || k.replace(/\s+/g, '') === pattern);
      return key ? obj[key] : null;
    };

    const items = json
      .filter((r) => getField(r, '公司代號') === code)
      .sort((a, b) => (getField(b, '發言日期') || '').localeCompare(getField(a, '發言日期') || ''))
      .slice(0, 5)
      .map((r) => ({
        date: getField(r, '發言日期'),
        time: getField(r, '發言時間'),
        subject: getField(r, '主旨'),
        detail: getField(r, '說明'),
        eventDate: getField(r, '事實發生日'),
      }));

    const sentimentMap = await getAnnouncementSentiment(items);
    items.forEach((it, i) => {
      if (sentimentMap[i]) {
        it.sentiment = sentimentMap[i].sentiment;
        it.reason = sentimentMap[i].reason;
      }
    });

    return res.json({ code, announcements: items });
  } catch (e) {
    return res.json({ code, announcements: [] });
  }
});

// ---------- 月營收年增率/月增率/產業別(基本面資料) ----------
app.get('/api/revenue/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://openapi.twse.com.tw/v1/opendata/t187ap05_L';
    const response = await fetch(url);
    const json = await response.json();

    const getField = (obj, pattern) => {
      const key = Object.keys(obj).find((k) => k.replace(/\s+/g, '').includes(pattern));
      return key ? obj[key] : null;
    };

    const row = json.find((r) => getField(r, '公司代號') === code);
    if (!row) return res.json({ code, revenue: null });

    const yoyRaw = getField(row, '去年同月增減');
    const momRaw = getField(row, '上月比較增減');
    const industry = getField(row, '產業別');
    const yoy = yoyRaw && /^-?[\d.]+$/.test(yoyRaw) ? +parseFloat(yoyRaw).toFixed(2) : null;
    const mom = momRaw && /^-?[\d.]+$/.test(momRaw) ? +parseFloat(momRaw).toFixed(2) : null;

    return res.json({ code, revenue: { yoy, mom, industry } });
  } catch (e) {
    return res.json({ code, revenue: null });
  }
});

// ---------- 獲利品質(毛利率/營益率)+每股盈餘(EPS),與每日報表用同一份官方資料(上市公司綜合損益表-一般業) ----------
app.get('/api/profitability/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {

    const url = 'https://openapi.twse.com.tw/v1/opendata/t187ap06_L_ci';
    const response = await fetch(url);
    const json = await response.json();

    const getField = (obj, pattern) => {
      const key = Object.keys(obj).find((k) => k.replace(/\s+/g, '').includes(pattern));
      return key ? obj[key] : null;
    };

    const row = json.find((r) => getField(r, '公司代號') === code);
    if (!row) return res.json({ code, profitability: null });

    const revenueRaw = getField(row, '營業收入');
    const grossProfitRaw = getField(row, '營業毛利');
    const opIncomeRaw = getField(row, '營業利益');
    const epsRaw = getField(row, '基本每股盈餘');

    if (!revenueRaw || !/^-?[\d.]+$/.test(revenueRaw)) return res.json({ code, profitability: null });
    const revenue = parseFloat(revenueRaw);
    if (revenue === 0) return res.json({ code, profitability: null });

    const grossMargin = grossProfitRaw && /^-?[\d.]+$/.test(grossProfitRaw) ? +((parseFloat(grossProfitRaw) / revenue) * 100).toFixed(1) : null;
    const operatingMargin = opIncomeRaw && /^-?[\d.]+$/.test(opIncomeRaw) ? +((parseFloat(opIncomeRaw) / revenue) * 100).toFixed(1) : null;
    // 此為官方季度累計綜合損益表資料,EPS為「本年累計」數字,不是單季數字,前端顯示時需明確標註避免誤解
    const eps = epsRaw && /^-?[\d.]+$/.test(epsRaw) ? +parseFloat(epsRaw).toFixed(2) : null;

    return res.json({ code, profitability: { grossMargin, operatingMargin, eps } });
  } catch (e) {
    return res.json({ code, profitability: null });
  }
});

// ---------- 自動生成AI綜合分析(比照每日報表邏輯,包含文字分析+情緒標籤,供一致性比對) ----------
app.post('/api/insight', async (req, res) => {
  const { context } = req.body || {};
  if (!context) return res.status(400).json({ error: '缺少必要參數' });
  if (!GROQ_API_KEY && !GEMINI_API_KEY) {
    return res.json({ insight: null, debug: '⚠️ AI功能尚未設定金鑰,請至 Render 後台的 Environment 設定 GROQ_API_KEY' });
  }
  try {
    const prompt = `你是台股分析助手,資料:\n${context}\n\n用繁體中文寫 3～4 句(合計 150 字內)綜合分析價量、技術指標、法人動向、估值,最後一句寫市場關注重點;句與句之間用全形「｜」分隔。每一句最前面都要放一個方向符號(網頁會照符號替整句上色):🔴▲=偏多/好消息、🟢▼=偏空/壞消息、⚠️=風險警語、⚪—=中性或單純數據。客觀中立不做投資建議,不編造資料外的數字。低於現價的關卡稱支撐、高於現價的稱壓力,不可混用。另外請依據上述資料(尤其是近期相關新聞標題與消息面)判斷市場輿情氛圍,給出「謹慎」「中立」「樂觀」三者的百分比評估,三者皆為整數且相加必須等於100,如果新聞資料不足以判斷,謹慎給較保守的比例分配(中立為主)。\n只回傳單行JSON,不要換行:{"analysis":"...","sentiment":"偏多/偏空/中性","cautious":整數,"neutral":整數,"optimistic":整數}`;
    const result = await callAI({
      model: 'openai/gpt-oss-20b',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
      // openai/gpt-oss-20b是推理模型,回答前會先產生內部思考過程(不會顯示出來)才輸出最終JSON,
      // 原本1024上限容易在思考到一半時被截斷導致JSON沒寫完,主報表(PowerShell版)已經因為
      // 同樣的原因把上限提高到2048,這裡比照辦理同步調高,尤其這次還多加了3個百分比欄位,
      // 輸出內容變多後更需要足夠的token空間
      // 【2026-10-02】與每日報表同步:上限 2048→3072(推理與輸出共用上限,曾有用到2023/2048的案例),
      // 推理強度設為 medium(每日報表實測:low 成功率高但判讀錯誤多,medium 兼顧成功率與正確性)
      max_completion_tokens: 3072,
      reasoning_effort: 'medium',
    }, '/api/insight');

    if (!result.ok) {
      return res.json({ insight: null, debug: describeGroqFailure(result) });
    }
    // 【2026-10-02】改用共用的三段式解析(直接解析→抓大括號→修補小瑕疵),
    // 例如曾出現 ..."optimistic":20"} 數字後多一個引號,整段分析因此白白失敗
    const parsed = parseAIJson(result.content);
    if (!parsed) {
      console.error('Groq /api/insight JSON解析失敗,原始內容:', String(result.content).slice(0, 500));
      return res.json({ insight: null, debug: '⚠️ AI回應格式異常無法解析,請稍後再查詢一次。其餘技術面與籌碼面數據不受影響。' });
    }
    // 情緒百分比為新增評估項目,若模型偶爾沒有依格式輸出(缺欄位),不應該讓整個AI分析失敗,
    // 缺欄位時對應值為undefined,前端已經有判斷「三個欄位都存在才顯示進度條」,不會強行湊數字
    const insight = { analysis: parsed.analysis, sentiment: parsed.sentiment };
    if (parsed.cautious != null && parsed.neutral != null && parsed.optimistic != null) {
      insight.cautious = parsed.cautious;
      insight.neutral = parsed.neutral;
      insight.optimistic = parsed.optimistic;
    }
    return res.json({ insight, engine: result.engine });
  } catch (e) {
    console.error('Groq /api/insight 例外錯誤:', e);
    return res.json({ insight: null, debug: `例外錯誤:${e.message}` });
  }
});

// ---------- 個股相關新聞(Google新聞RSS,免金鑰,依股票名稱+代號搜尋)----------
app.get('/api/news/:code', async (req, res) => {
  const code = req.params.code.trim();
  const name = (req.query.name || '').toString();
  try {
    const query = encodeURIComponent(`${name} ${code}`.trim());
    const url = `https://news.google.com/rss/search?q=${query}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
    const r = await fetch(url);
    const xmlText = await r.text();
    // 簡易XML解析:用正規表示式擷取每個<item>區塊的title/link/pubDate,避免額外安裝XML解析套件
    const items = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match;
    while ((match = itemRegex.exec(xmlText)) !== null && items.length < 5) {
      const block = match[1];
      const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/);
      const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      if (!titleMatch) continue;
      const rawTitle = titleMatch[1].trim();
      let newsTitle = rawTitle;
      let source = null;
      const sourceSplit = rawTitle.match(/^(.+?)\s*-\s*([^-]+)$/);
      if (sourceSplit) {
        newsTitle = sourceSplit[1].trim();
        source = sourceSplit[2].trim();
      }
      let dateText = '';
      if (pubDateMatch) {
        try {
          const d = new Date(pubDateMatch[1].trim());
          dateText = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        } catch (e) { }
      }
      items.push({ title: newsTitle, source, date: dateText, link: linkMatch ? linkMatch[1].trim() : null });
    }
    return res.json({ news: items });
  } catch (e) {
    console.error('新聞抓取失敗:', e);
    return res.json({ news: [], error: e.message });
  }
});

// ---------- 股利分派情形(官方僅提供董事會決議股利分派日,非最終除息交易日) ----------
app.get('/api/dividend/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://openapi.twse.com.tw/v1/opendata/t187ap45_L';
    const response = await fetch(url);
    const json = await response.json();
    const row = json.find((r) => r['公司代號'] === code);
    if (!row) return res.json({ code, dividend: null });
    return res.json({
      code,
      dividend: {
        year: row['股利年度'] || null,
        boardDate: row['董事會擬議股利分派日'] || row['股東常會日期'] || null,
        progress: row['股利決議層級'] || row['決議層級'] || null,
      },
    });
  } catch (e) {
    return res.json({ code, dividend: null });
  }
});

// ---------- 處置股警示(公布處置有價證券,含處置起迄日期) ----------
app.get('/api/disposition/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://www.twse.com.tw/announcement/punish?response=json';
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const json = await response.json();
    if (json.stat !== 'OK' || !json.data) return res.json({ code, disposition: null });

    const fields = json.fields;
    const idxCode = fields.indexOf('證券代號');
    const idxDate = fields.indexOf('公布日期');
    const idxPeriod = fields.indexOf('處置起迄時間');
    const idxMeasure = fields.indexOf('處置措施');
    const idxCount = fields.indexOf('累計');
    if (idxCode < 0) return res.json({ code, disposition: null });

    const row = json.data.find((r) => (r[idxCode] || '').trim() === code);
    if (!row) return res.json({ code, disposition: null });
    return res.json({
      code,
      disposition: {
        announceDate: idxDate >= 0 ? row[idxDate] : null,
        period: idxPeriod >= 0 ? row[idxPeriod] : null,
        measure: idxMeasure >= 0 ? row[idxMeasure] : null,
        count: idxCount >= 0 ? row[idxCount] : null,
      },
    });
  } catch (e) {
    return res.json({ code, disposition: null });
  }
});

// ---------- 三大法人(外資/投信/自營商)當日買賣超 ----------
// 用法: GET /api/institutional/2330
app.get('/api/institutional/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://www.twse.com.tw/fund/T86?response=json&date=&selectType=ALLBUT0999';
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const json = await response.json();
    if (json.stat !== 'OK' || !json.data) return res.json({ code, flow: null });

    const fields = json.fields;
    const idxCode = fields.indexOf('證券代號');
    const idxForeign1 = fields.indexOf('外陸資買賣超股數(不含外資自營商)');
    const idxForeign2 = fields.indexOf('外資自營商買賣超股數');
    const idxTrust = fields.indexOf('投信買賣超股數');
    const idxDealer = fields.indexOf('自營商買賣超股數');
    const idxTotal = fields.indexOf('三大法人買賣超股數');
    if (idxCode < 0 || idxTotal < 0) return res.json({ code, flow: null });

    const row = json.data.find((r) => (r[idxCode] || '').trim() === code);
    if (!row) return res.json({ code, flow: await getTpexFlow(code) });

    const num = (v) => parseFloat((v || '0').replace(/,/g, '')) || 0;
    const foreignNet = num(row[idxForeign1]) + (idxForeign2 >= 0 ? num(row[idxForeign2]) : 0);
    const trustNet = idxTrust >= 0 ? num(row[idxTrust]) : 0;
    const dealerNet = num(row[idxDealer]);
    const totalNet = num(row[idxTotal]);

    return res.json({ code, flow: { foreignNet, trustNet, dealerNet, totalNet, source: '上市' } });
  } catch (e) {
    try { return res.json({ code, flow: await getTpexFlow(code) }); } catch (e2) { return res.json({ code, flow: null }); }
  }
});

// 【2026-10-02】上櫃股三大法人(櫃買中心 tpex_3insti_daily_trading,單位:股,與T86相同)
// 外資 = 外資及陸資(不含外資自營商) + 外資自營商,跟上市T86的算法相同
async function getTpexFlow(code) {
  try {
    const row = await findTpexRow('tpex_3insti_daily_trading', code);
    if (!row) return null;
    const f1 = tpexNum(tpexField(row, 'foreigninvestorsincludemainlandareainvestors(foreigndealersexcluded)-difference'));
    const f2 = tpexNum(tpexField(row, 'foreigndealers-difference')) || 0;
    const trustNet = tpexNum(tpexField(row, 'securitiesinvestmenttrustcompanies-difference')) || 0;
    const dealerNet = tpexNum(tpexField(row, 'dealers-difference')) || 0;
    const totalNet = tpexNum(tpexField(row, 'totaldifference'));
    if (f1 == null || totalNet == null) return null;
    return { foreignNet: f1 + f2, trustNet, dealerNet, totalNet, source: '上櫃', date: rocToIso(row.Date) };
  } catch (e) {
    return null;
  }
}

// ---------- 外資及陸資持股比例(與每日股票趨勢報表 Get-ForeignHoldingRatio 同步,2026-10-07新增) ----------
// 跟上面三大法人「當日買賣超」不同:這裡是外資及陸資「實際持有股數佔發行股數的比例」,
// 每日更新,是互補的不同指標。上市資料來源證交所MI_QFIIS(純數字字串);上櫃資料來源櫃買中心
// insti/qfii,但這個網址回應格式跟上面tpexCache/tpexField系列（openapi.tpex.org.tw)完全不同
// ({"tables":[{"data":[[...],...]}]}的陣列的陣列,不是扁平物件陣列),所以另外寫一個專用解析,
// 不透過getTpexCached/tpexField/findTpexRow。
// 用法: GET /api/foreign-holding/2330
app.get('/api/foreign-holding/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://www.twse.com.tw/fund/MI_QFIIS?response=json&date=&selectType=ALLBUT0999';
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const json = await response.json();
    if (json.stat === 'OK' && json.data) {
      const fields = json.fields;
      const idxCode = fields.indexOf('證券代號');
      const idxName = fields.indexOf('證券名稱');
      const idxPct = fields.indexOf('全體外資及陸資持股比率');
      if (idxCode >= 0 && idxPct >= 0) {
        const row = json.data.find((r) => (r[idxCode] || '').trim() === code);
        if (row) {
          const pctStr = String(row[idxPct] || '').replace(/,/g, '').trim();
          const pct = parseFloat(pctStr);
          if (!isNaN(pct)) {
            return res.json({ code, holding: { pct, name: idxName >= 0 ? row[idxName] : null, market: '上市' } });
          }
        }
      }
    }
  } catch (e) { /* 上市查無資料或解析失敗,往下嘗試上櫃 */ }
  try {
    const otc = await getTpexForeignHolding(code);
    if (otc) return res.json({ code, holding: otc });
  } catch (e) { /* ignore */ }
  return res.json({ code, holding: null });
});

// 上櫃股外資持股比例解析:資料列為陣列,索引0~9依序為排行,代號,名稱,發行股數(A),
// 尚可投資股數,持有股數(C),尚可投資比率,持股比率,法令投資上限比率,備註。
// 【與每日報表 2026-10-06-C 版同步的關鍵修正】索引7「持股比率」尾端帶「%」符號(例如"87.84%"),
// 跟證交所MI_QFIIS那邊是純數字字串不一樣,若只去逗號不去百分比符號,parseFloat雖然不會報錯
// (會取到"87.84"這段數字前綴,恰好這次誤打誤撞還是對的),但保險起見仍比照報表那邊明確
// 一併去除,避免未來欄位格式稍有變化時又重複踩到同一種陷阱
async function getTpexForeignHolding(code) {
  const r = await fetch('https://www.tpex.org.tw/www/zh-tw/insti/qfii?response=json', {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
  });
  const json = await r.json();
  const tables = Array.isArray(json.tables) ? json.tables : (json.tables ? [json.tables] : []);
  const table = tables[0];
  if (!table || !Array.isArray(table.data)) return null;
  for (const row of table.data) {
    const rowCode = String(row[1] || '').trim();
    if (rowCode !== code) continue;
    const pctStr = String(row[7] || '').replace(/,/g, '').replace(/%/g, '').trim();
    const pct = parseFloat(pctStr);
    if (isNaN(pct)) return null;
    return { pct, name: row[2] || null, market: '上櫃' };
  }
  return null;
}

// ---------- 融資融券餘額增減(融資=散戶動向替代指標,融券=放空力道,券資比=融券/融資;
// 官方CSV為Big5編碼,此處代為解碼轉發;與每日報表用同一份官方資料MI_MARGN,欄位索引相同) ----------
// 用法: GET /api/margin/2330
app.get('/api/margin/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://www.twse.com.tw/exchangeReport/MI_MARGN?response=csv&date=&selectType=ALL';
    const response = await fetch(url);
    const buffer = await response.arrayBuffer();
    const csvText = iconv.decode(Buffer.from(buffer), 'big5');

    const lines = csvText.split(/\r?\n/);
    let inTable = false;
    for (const line of lines) {
      if (line.includes('"代號","名稱"')) { inTable = true; continue; }
      if (!inTable) continue;
      if (line.trim() === '') break;
      const fields = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
      if (fields.length < 7) continue;
      const rowCode = (fields[0] || '').trim();
      if (rowCode !== code) continue;
      const prevBal = parseFloat((fields[5] || '0').replace(/,/g, ''));
      const todayBal = parseFloat((fields[6] || '0').replace(/,/g, ''));
      if (isNaN(prevBal) || isNaN(todayBal)) break;
      const marginChange = todayBal - prevBal;
      const marginBalance = todayBal;

      // 融券欄位(第12、13欄,索引11、12):完整一列依序為代號,名稱,融資買進,融資賣出,融資現金償還,
      // 融資前日餘額,融資今日餘額,融資限額,融券買進,融券賣出,融券現券償還,融券前日餘額,融券今日餘額,融券限額,資券互抵
      let shortChange = null, shortBalance = null, shortMarginRatio = null;
      if (fields.length >= 13) {
        const shortPrev = parseFloat((fields[11] || '').replace(/,/g, ''));
        const shortToday = parseFloat((fields[12] || '').replace(/,/g, ''));
        if (!isNaN(shortPrev) && !isNaN(shortToday)) {
          shortChange = shortToday - shortPrev;
          shortBalance = shortToday;
          if (marginBalance > 0) shortMarginRatio = +((shortBalance / marginBalance) * 100).toFixed(2);
        }
      }

      return res.json({ code, marginChange, marginBalance, shortChange, shortBalance, shortMarginRatio, source: '上市' });
    }
    return res.json(await getTpexMargin(code));
  } catch (e) {
    try { return res.json(await getTpexMargin(code)); } catch (e2) { return res.status(500).json({ error: '取得融資資料失敗' }); }
  }
});

// 【2026-10-02】上櫃股融資融券(櫃買中心 tpex_mainboard_margin_balance,單位:張,與MI_MARGN相同)
async function getTpexMargin(code) {
  try {
    const row = await findTpexRow('tpex_mainboard_margin_balance', code);
    if (!row) return { code, marginChange: null };
    const prevBal = tpexNum(row.MarginPurchaseBalancePreviousDay);
    const todayBal = tpexNum(row.MarginPurchaseBalance);
    if (prevBal == null || todayBal == null) return { code, marginChange: null };
    let shortChange = null, shortBalance = null, shortMarginRatio = null;
    const sPrev = tpexNum(row.ShortSaleBalancePreviousDay);
    const sToday = tpexNum(row.ShortSaleBalance);
    if (sPrev != null && sToday != null) {
      shortChange = sToday - sPrev;
      shortBalance = sToday;
      if (todayBal > 0) shortMarginRatio = +((sToday / todayBal) * 100).toFixed(2);
    }
    return { code, marginChange: todayBal - prevBal, marginBalance: todayBal, shortChange, shortBalance, shortMarginRatio, source: '上櫃', date: rocToIso(row.Date) };
  } catch (e) {
    return { code, marginChange: null };
  }
}

// ---------- 借券賣出餘額(跟融券是不同機制,同樣代表市場放空/避險力道,官方每日公布;與每日報表同一份資料TWT93U)----------
// 用法: GET /api/lending/2330
app.get('/api/lending/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://www.twse.com.tw/exchangeReport/TWT93U?response=csv&date=&selectType=ALL';
    const response = await fetch(url);
    const buffer = await response.arrayBuffer();
    const csvText = iconv.decode(Buffer.from(buffer), 'big5');

    const lines = csvText.split(/\r?\n/);
    let inTable = false;
    for (const line of lines) {
      if (line.includes('"代號","名稱"') || line.includes('"股票代號"')) { inTable = true; continue; }
      if (!inTable) continue;
      if (line.trim() === '') break;
      const fields = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
      if (fields.length < 13) continue;
      const rowCode = (fields[0] || '').trim();
      if (rowCode !== code) continue;
      // 完整一列依序:代號,名稱,前日融券餘額,本日融券賣出,本日融券買進,本日現券償還,本日融券餘額,本日融券限額,
      // 前日借券賣出餘額,本日市場借券賣出,本日還券,本日調整,本日借券賣出餘額(索引12)
      const priorBal = parseFloat((fields[8] || '').replace(/,/g, ''));
      const todayBal = parseFloat((fields[12] || '').replace(/,/g, ''));
      if (isNaN(priorBal) || isNaN(todayBal)) break;
      // 【2026-10-02修正】TWT93U的借券數字單位是「股」,原本直接當成「張」顯示(比公司總股數還大),
      // 改為除以1000換算成張(與每日報表 2026-09-27-K 版同一個修正)
      return res.json({ code, balance: Math.round(todayBal / 1000), change: Math.round((todayBal - priorBal) / 1000), source: '上市' });
    }
    return res.json(await getTpexLending(code));
  } catch (e) {
    try { return res.json(await getTpexLending(code)); } catch (e2) { return res.json({ code, balance: null, change: null }); }
  }
});

// 【2026-10-02】上櫃股借券賣出(櫃買中心 tpex_margin_sbl,單位:股,換算成張)
async function getTpexLending(code) {
  try {
    const row = await findTpexRow('tpex_margin_sbl', code);
    if (!row) return { code, balance: null, change: null };
    const prior = tpexNum(row.SecuritiesBorrowingBalancePreviousDay);
    const today = tpexNum(row.SecuritiesBorrowingBalanceOfTheMarketDay);
    if (prior == null || today == null) return { code, balance: null, change: null };
    return { code, balance: Math.round(today / 1000), change: Math.round((today - prior) / 1000), source: '上櫃', date: rocToIso(row.Date) };
  } catch (e) {
    return { code, balance: null, change: null };
  }
}

// ---------- 千張大戶(集保戶股權分散表,台灣集中保管結算所TDCC開放資料,每週更新一次,免費;
// 持股分級第15級=持股1,000張(1,000,000股)以上;與每日報表同一份資料來源) ----------
// 用法: GET /api/bigholder/2330
app.get('/api/bigholder/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://opendata.tdcc.com.tw/getOD.ashx?id=1-5';
    const response = await fetch(url);
    const csvText = await response.text();
    const lines = csvText.split(/\r?\n/).filter((l) => l.trim() !== '');
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',');
      if (cols.length < 6) continue;
      if ((cols[2] || '').trim() !== '15') continue; // 第15級=千張大戶
      if ((cols[1] || '').trim() !== code) continue;
      return res.json({
        code,
        date: (cols[0] || '').trim(),
        holders: parseInt((cols[3] || '0').trim(), 10),
        pct: parseFloat((cols[5] || '0').trim()),
      });
    }
    return res.json({ code, date: null, holders: null, pct: null });
  } catch (e) {
    return res.json({ code, date: null, holders: null, pct: null });
  }
});

// ---------- 財務體質:ROE/ROA/負債比率/流動比率(資產負債表t187ap07_L_ci,結合綜合損益表t187ap06_L_ci
// 的淨利計算;ROE/ROA為當季數字未年化,僅供同業比較參考,與每日報表算法相同) ----------
// 用法: GET /api/balancesheet/2330
app.get('/api/balancesheet/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const getField = (obj, pattern) => {
      const key = Object.keys(obj).find((k) => k.replace(/\s+/g, '').includes(pattern));
      return key ? obj[key] : null;
    };

    const [bsRes, isRes] = await Promise.all([
      fetch('https://openapi.twse.com.tw/v1/opendata/t187ap07_L_ci'),
      fetch('https://openapi.twse.com.tw/v1/opendata/t187ap06_L_ci'),
    ]);
    const [bsJson, isJson] = await Promise.all([bsRes.json(), isRes.json()]);

    const bsRow = bsJson.find((r) => getField(r, '公司代號') === code);
    if (!bsRow) return res.json({ code, balanceSheet: null });

    const numOrNull = (v) => (v && /^-?[\d.]+$/.test(v) ? parseFloat(v) : null);
    const totalAssets = numOrNull(getField(bsRow, '資產總額') || getField(bsRow, '資產總計'));
    const totalLiab = numOrNull(getField(bsRow, '負債總額') || getField(bsRow, '負債總計'));
    const currentAssets = numOrNull(getField(bsRow, '流動資產'));
    const currentLiab = numOrNull(getField(bsRow, '流動負債'));
    const totalEquity = numOrNull(getField(bsRow, '權益總額') || getField(bsRow, '權益總計'));

    const debtRatio = totalAssets && totalAssets > 0 && totalLiab != null ? +((totalLiab / totalAssets) * 100).toFixed(1) : null;
    const currentRatio = currentLiab && currentLiab > 0 && currentAssets != null ? +((currentAssets / currentLiab) * 100).toFixed(1) : null;

    let roe = null, roa = null;
    const isRow = isJson.find((r) => getField(r, '公司代號') === code);
    if (isRow) {
      const netIncome = numOrNull(getField(isRow, '本期淨利') || getField(isRow, '淨利（淨損）'));
      if (netIncome != null) {
        if (totalEquity && totalEquity > 0) roe = +((netIncome / totalEquity) * 100).toFixed(2);
        if (totalAssets && totalAssets > 0) roa = +((netIncome / totalAssets) * 100).toFixed(2);
      }
    }

    return res.json({ code, balanceSheet: { totalAssets, totalEquity, debtRatio, currentRatio, roe, roa } });
  } catch (e) {
    return res.json({ code, balanceSheet: null });
  }
});

// ---------- 歷年股利分派(上市公司股利分派情形t187ap45_L,近5年現金/股票股利,與每日報表同一份資料) ----------
// 用法: GET /api/dividendhistory/2330
app.get('/api/dividendhistory/:code', async (req, res) => {
  const code = req.params.code.trim();
  try {
    const url = 'https://openapi.twse.com.tw/v1/opendata/t187ap45_L';
    const response = await fetch(url);
    const json = await response.json();

    const getField = (obj, pattern) => {
      const key = Object.keys(obj).find((k) => k.replace(/\s+/g, '').includes(pattern));
      return key ? obj[key] : null;
    };
    const numOrZero = (v) => (v && /^-?[\d.]+$/.test(v) ? parseFloat(v) : 0);

    const rows = json.filter((r) => getField(r, '公司代號') === code);
    if (rows.length === 0) return res.json({ code, history: [] });

    const history = rows
      .map((r) => ({
        year: getField(r, '股利所屬年度') || getField(r, '年度'),
        cash: numOrZero(getField(r, '現金股利')),
        stock: numOrZero(getField(r, '股票股利')),
      }))
      .filter((h) => h.year)
      .sort((a, b) => String(b.year).localeCompare(String(a.year)))
      .slice(0, 5);

    return res.json({ code, history });
  } catch (e) {
    return res.json({ code, history: [] });
  }
});

// ---------- 總經風險客觀指標:VIX恐慌指數+美國10年期公債殖利率(Yahoo Finance,與每日報表同一套資料,
// 全域資料不分股票代號,前端可快取,不需每次查股票都重新呼叫) ----------
// 用法: GET /api/macro
app.get('/api/macro', async (req, res) => {
  const fetchYahoo = async (symbol) => {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`;
      const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!response.ok) return null;
      const json = await response.json();
      const result = json?.chart?.result?.[0];
      const closes = result?.indicators?.quote?.[0]?.close?.filter((v) => v != null);
      if (!closes || closes.length < 2) return null;
      const last = closes[closes.length - 1];
      const prev = closes[closes.length - 2];
      return { last: +last.toFixed(2), chg: +(last - prev).toFixed(2), chgPct: +(((last - prev) / prev) * 100).toFixed(2) };
    } catch (e) {
      return null;
    }
  };

  const [vix, tnx] = await Promise.all([fetchYahoo('^VIX'), fetchYahoo('^TNX')]);
  return res.json({ vix, tnx });
});

// ---------- 盤中分鐘級走勢資料(供繪製今日09:00-13:30走勢圖) ----------
// 用法: GET /api/intraday/2330
app.get('/api/intraday/:code', async (req, res) => {
  const code = req.params.code.trim();
  const suffixes = ['.TW', '.TWO'];

  for (const suf of suffixes) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}${suf}?range=1d&interval=1m`;
      const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!response.ok) continue;
      const json = await response.json();
      const result = json?.chart?.result?.[0];
      if (!result || !result.timestamp) continue;

      const closes = result.indicators.quote[0].close;
      const volumes = result.indicators.quote[0].volume || [];
      const points = result.timestamp
        .map((t, i) => ({ time: t, price: closes[i], volume: volumes[i] != null ? volumes[i] : 0 }))
        .filter((p) => p.price != null);
      if (points.length === 0) continue;

      // ---- 這份資料到底是哪一天的?----
      // range=1d 拿到的是「最近一個有交易的日期」的分時資料,不保證是今天。週末、國定假日、
      // 或盤前時段查詢時,Yahoo回的其實是上一個交易日的分時走勢。如果不標示清楚,使用者會
      // 以為看到的是今天的走勢——這跟2426那次「收盤後查詢卻拿到前一日數值」是完全同一類問題,
      // 所以這裡一律回報資料的實際交易日期,由前端誠實標示出來
      const taipeiDate = (unixSec) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date(unixSec * 1000));
      const sessionDate = taipeiDate(points[0].time);
      const todayStr = taipeiDate(Date.now() / 1000);

      return res.json({
        code,
        points,
        sessionDate,                        // 這份分時資料實際對應的交易日(台北時區 YYYY-MM-DD)
        isToday: sessionDate === todayStr,  // 是否就是今天
        // 昨收參考價:分時圖的慣例是以昨收畫一條水平基準線,漲跌用它當分界,沒有這條線
        // 只看絕對價格很難判斷當下是漲是跌
        previousClose: result.meta?.chartPreviousClose != null ? result.meta.chartPreviousClose : null,
        isLiveSession: isTaiwanTradingHours() && sessionDate === todayStr,
      });
    } catch (e) {
      continue;
    }
  }
  return res.status(404).json({ error: `查無「${code}」的盤中資料` });
});

// 【2026-11-28-E】上市跌停家數:證交所網站「每日收盤行情」(MI_INDEX,全部不含權證),收盤後就更新;
//   OpenAPI 的 STOCK_DAY_ALL 常常隔天還停在前一個交易日(11/28 實測還是 11/26),🚦就少了跌停家數。
//   解析與報表 ConvertFrom-TwseMiIndexJson 相同(欄位依名稱對應);跌停判斷與 Get-MarketBreadth 相同(四位數普通股、跌幅 ≤ -9.5%)
let limitDownCache = { at: 0, data: null };
app.get('/api/twse/limitdown', async (req, res) => {
  if (limitDownCache.data && Date.now() - limitDownCache.at < 30 * 60 * 1000) return res.json(limitDownCache.data);
  try {
    const r = await fetch('https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?response=json&type=ALLBUT0999', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return res.json({ error: `HTTP ${r.status}` });
    const j = await r.json();
    if (!j || String(j.stat) !== 'OK') return res.json({ error: `stat=${j && j.stat}` });
    let fields = null, data = null;
    for (const tb of j.tables || []) { if (tb && Array.isArray(tb.fields) && String(tb.fields[0]) === '證券代號' && Array.isArray(tb.data)) { fields = tb.fields; data = tb.data; break; } }
    if (!fields) { for (const k of Object.keys(j)) { const m = /^fields(\d+)$/.exec(k); if (m && Array.isArray(j[k]) && String(j[k][0]) === '證券代號' && Array.isArray(j[`data${m[1]}`])) { fields = j[k]; data = j[`data${m[1]}`]; break; } } }
    if (!fields) return res.json({ error: '找不到每日收盤行情表' });
    const ix = (n) => fields.indexOf(n);
    const iCode = ix('證券代號'), iC = ix('收盤價'), iSign = ix('漲跌(+/-)'), iDiff = ix('漲跌價差');
    if (iCode < 0 || iC < 0 || iDiff < 0) return res.json({ error: '欄位對不上' });
    const num = (v) => { const x = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isFinite(x) ? x : null; };
    let count = 0, total = 0;
    for (const row of data) {
      const code = String(row[iCode] || '').trim();
      if (!/^[1-9]\d{3}$/.test(code)) continue;
      const close = num(row[iC]); const diff = num(row[iDiff]);
      if (!(close > 0) || diff == null) continue;
      const sign = iSign >= 0 ? String(row[iSign] || '').replace(/<[^>]+>/g, '').trim() : '';
      if (/X/.test(sign)) continue;
      const chg = sign === '-' ? -Math.abs(diff) : sign === '+' ? Math.abs(diff) : 0;
      const prev = close - chg;
      if (prev <= 0) continue;
      total++;
      if ((chg / prev) * 100 <= -9.5) count++;
    }
    const dm = /^(\d{4})(\d{2})(\d{2})$/.exec(String(j.date || ''));
    const out = { date: dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : null, count, total };
    if (total > 0) limitDownCache = { at: Date.now(), data: out };
    return res.json(out);
  } catch (e) { return res.json({ error: e.message }); }
});

// ==================== 【2026-11-28-C】第 3 階段:🏦券商分點、🌙美股夜間風險(與每日報表同一套解析) ====================
// 🏦券商分點:富邦DJ「主力進出」頁(凱基/元大備援,三站內容相同);period=1 近一日、5 近五日;30 分鐘快取
// 解析與報表 ConvertFrom-BrokerFlowHtml 相同:每列 10 格,左 5 格買超、右 5 格賣超,第 4 格是淨張數,券商名稱連結含 zco0
function parseBrokerFlowHtml(html) {
  if (!html) return null;
  const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').trim();
  const toNum = (s) => { const x = strip(s).replace(/[,\s]/g, ''); const d = parseFloat(x); return x !== '' && isFinite(d) ? d : null; };
  const buy = [], sell = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html))) {
    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let c;
    while ((c = tdRe.exec(m[1]))) cells.push(c[1]);
    if (cells.length < 10) continue;
    for (const [i, list] of [[0, buy], [5, sell]]) {
      const nm = strip(cells[i]);
      const net = toNum(cells[i + 3]);
      if (nm && net != null && /zco0/.test(cells[i])) list.push({ name: nm, net });
    }
  }
  if (!buy.length && !sell.length) return null;
  const grab = (label) => { const r = new RegExp(`${label}\\s*</td>\\s*<td[^>]*>([^<]+)</td>`, 'i').exec(html); return r ? toNum(r[1]) : null; };
  const dt = /最後更新日[:：]\s*(\d{4}\/\d{1,2}\/\d{1,2})/.exec(html);
  return { date: dt ? dt[1] : '', buy, sell, buyTotal: grab('合計買超張數'), sellTotal: grab('合計賣超張數'), buyCost: grab('平均買超成本'), sellCost: grab('平均賣超成本') };
}
const brokerCache = {};
const BROKER_CACHE_MS = 30 * 60 * 1000;
async function getBrokerFlow(code, period) {
  const key = `${code}_${period}`;
  const hit = brokerCache[key];
  if (hit && Date.now() - hit.at < (hit.ttl || BROKER_CACHE_MS)) return hit.data;
  const suffix = period > 1 ? `_${period}` : '';
  const errs = [];
  for (const h of [{ n: '富邦', u: 'https://fubon-ebrokerdj.fbs.com.tw' }, { n: '凱基', u: 'https://kgieworld.moneydj.com' }, { n: '元大', u: 'https://jdata.yuanta.com.tw' }]) {
    try {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 8000);
      const r = await fetch(`${h.u}/z/zc/zco/zco_${code}${suffix}.djhtm`, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' }, signal: ac.signal });
      clearTimeout(tm);
      if (!r.ok) { errs.push(`${h.n}:HTTP ${r.status}`); continue; }
      const html = iconv.decode(Buffer.from(await r.arrayBuffer()), 'big5');
      const d = parseBrokerFlowHtml(html);
      if (d) { d.source = h.n; brokerCache[key] = { at: Date.now(), data: d }; return d; }
      errs.push(`${h.n}:頁面沒有分點表格`);
    } catch (e) { errs.push(`${h.n}:${e.message}`); }
  }
  // 抓不到也記 10 分鐘,避免券商網站擋住時每次查詢都多等好幾秒
  const fail = { failed: true, error: errs.join(';') };
  brokerCache[key] = { at: Date.now(), data: fail, ttl: 10 * 60 * 1000 };
  return fail;
}
// 用法: GET /api/broker/2330 → { d1, d5 }(各自可能是 { failed, error })
app.get('/api/broker/:code', async (req, res) => {
  const code = String(req.params.code || '').trim();
  if (!/^\d{4,6}[A-Z]?$/.test(code)) return res.status(400).json({ error: '代號格式不對' });
  const [d1, d5] = await Promise.all([getBrokerFlow(code, 1), getBrokerFlow(code, 5)]);
  return res.json({ d1, d5 });
});

// 🌙美股夜間風險:費半、輝達/超微/博通/台積電ADR、台指期與台積電期貨夜盤(Yahoo股市)、期交所日盤最低價;10 分鐘快取
async function fetchYahooDaily(symbol) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const j = await r.json();
    const res0 = j?.chart?.result?.[0];
    const closes = (res0?.indicators?.quote?.[0]?.close || []).filter((v) => v != null);
    if (closes.length < 2) return null;
    const meta = res0.meta || {};
    const reg = meta.currentTradingPeriod && meta.currentTradingPeriod.regular;
    const nowSec = Date.now() / 1000;
    const last = closes[closes.length - 1], prev = closes[closes.length - 2];
    return {
      last: +last.toFixed(2), chgPct: +(((last - prev) / prev) * 100).toFixed(2),
      marketTime: meta.regularMarketTime || null,
      open: !!(reg && nowSec >= reg.start && nowSec <= reg.end),
    };
  } catch (e) { return null; }
}
// 與報表 Get-TXNightSession(Yahoo股市方法)同一套解析:成交、最高、最低、昨收;方向用成交對昨收決定
async function fetchYahooFutureNight(yahooCode) {
  try {
    const r = await fetch(`https://tw.stock.yahoo.com/future/${yahooCode}`, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const text = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/,/g, '').replace(/\s+/g, ' ');
    const g = (label) => { const m = new RegExp(`${label}\\s*(-?[\\d.]+)`).exec(text); return m ? parseFloat(m[1]) : null; };
    const last = g('成交'), low = g('最低'), prev = g('昨收'), high = g('最高');
    const pctM = /漲幅\s*(-?[\d.]+)%/.exec(text);
    if (last == null || low == null) return null;
    let chgPct = pctM ? Math.abs(parseFloat(pctM[1])) : null;
    if (chgPct != null && prev != null && last < prev) chgPct = -chgPct;
    if (chgPct == null && prev) chgPct = +(((last - prev) / prev) * 100).toFixed(2);
    return { last, low, high, prev, chgPct };
  } catch (e) { return null; }
}
// 期交所「期貨每日交易行情」下載(Big5 CSV),取最近交易日、交易時段「一般」(日盤)、最近月份那一列
async function fetchTaifexDayBar(commodity) {
  try {
    const end = new Date();
    const fmt = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(d).replace(/-/g, '/');
    const body = `down_type=1&commodity_id=${commodity}&commodity_id2=&queryStartDate=${encodeURIComponent(fmt(new Date(end.getTime() - 7 * 86400000)))}&queryEndDate=${encodeURIComponent(fmt(end))}`;
    const r = await fetch('https://www.taifex.com.tw/cht/3/futDataDown', { method: 'POST', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const lines = iconv.decode(Buffer.from(await r.arrayBuffer()), 'big5').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return null;
    const hdr = lines[0].split(',').map((x) => x.trim());
    const ix = {}; for (const k of ['交易日期', '到期月份(週別)', '最低價', '交易時段']) ix[k] = hdr.indexOf(k);
    if (Object.values(ix).some((v) => v < 0)) return null;
    const rows = [];
    for (const l of lines.slice(1)) {
      const c = l.split(',').map((x) => x.trim());
      if (c.length <= ix['交易時段'] || c[ix['交易時段']] !== '一般') continue;
      const mo = c[ix['到期月份(週別)']]; if (!/^\d{6}$/.test(mo)) continue;
      const lo = parseFloat(String(c[ix['最低價']]).replace(/,/g, ''));
      if (!isFinite(lo)) continue;
      rows.push({ date: c[ix['交易日期']], month: mo, low: lo });
    }
    if (!rows.length) return null;
    const lastDate = rows.map((x) => x.date).sort().pop();
    return rows.filter((x) => x.date === lastDate).sort((a, b) => a.month.localeCompare(b.month))[0];
  } catch (e) { return null; }
}
let overnightCache = { at: 0, data: null };
app.get('/api/overnight', async (req, res) => {
  if (overnightCache.data && Date.now() - overnightCache.at < 10 * 60 * 1000) return res.json(overnightCache.data);
  const [sox, nvda, amd, avgo, tsm, txNight, cdfNight, [txDay, cdfDay]] = await Promise.all([
    fetchYahooDaily('^SOX'), fetchYahooDaily('NVDA'), fetchYahooDaily('AMD'), fetchYahooDaily('AVGO'), fetchYahooDaily('TSM'),
    fetchYahooFutureNight('WTX%26'), fetchYahooFutureNight('WCDF%26'),
    // 期交所兩個查詢依序做、中間隔 1 秒(同時送常常有一個失敗;報表也是依序抓)
    (async () => { const tx = await fetchTaifexDayBar('TX'); await new Promise((ok) => setTimeout(ok, 1000)); let cdf = await fetchTaifexDayBar('CDF'); if (!cdf) { await new Promise((ok) => setTimeout(ok, 2000)); cdf = await fetchTaifexDayBar('CDF'); } return [tx, cdf]; })(),
  ]);
  const chips = [['輝達', nvda], ['超微', amd], ['博通', avgo], ['台積電ADR', tsm]].filter(([, v]) => v).map(([name, v]) => ({ name, chgPct: v.chgPct }));
  const data = { sox, chips, txNight, cdfNight, txDay, cdfDay, fetchedAt: new Date().toISOString() };
  overnightCache = { at: Date.now(), data };
  return res.json(data);
});

app.listen(PORT, () => {
  console.log(`代理伺服器已啟動,監聽埠號 ${PORT}`);
});
