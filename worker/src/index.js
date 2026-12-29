// TőzsdeRadar élő árfolyam-közvetítő (Cloudflare Worker).
//
// A Finnhub ingyenes élő adatfolyamához API-kulcs kell, ami a nyilvános oldalon
// látszana. Ez a Worker titokban tartja a kulcsot: egyetlen Durable Object
// tart egy közös kapcsolatot a Finnhubbal, és szétosztja a kötéseket az összes
// megnyitott oldalnak. Ha senki nem nézi az oldalt, a kapcsolatot bezárja.

// Csak innen engedünk csatlakozni, hogy más ne használja a kulcsunkat
const ALLOWED_ORIGINS = [
  "https://adammagyar00.github.io",
  "https://www.tozsderadar.hu",
  "https://tozsderadar.hu",
];
const SYMBOL_RE = /^[A-Z][A-Z.]{0,6}$/;
const MAX_SYMBOLS = 50; // a Finnhub ingyenes kerete

// A Portfolio oldal árlekérései: szimbólumonként 60 mp-ig tároljuk az árat,
// hogy sok néző se lépje túl a Finnhub ingyenes keretét (60 kérés/perc)
const QUOTE_TTL = 60000;
const MAX_QUOTES = 20;
const quoteCache = new Map();

async function quote(symbol, env) {
  const hit = quoteCache.get(symbol);
  if (hit && Date.now() - hit.at < (hit.q ? QUOTE_TTL : 10 * QUOTE_TTL)) return hit.q;
  const res = await fetch("https://finnhub.io/api/v1/quote?symbol=" + encodeURIComponent(symbol) + "&token=" + encodeURIComponent(env.FINNHUB_API_KEY));
  if (!res.ok) return hit ? hit.q : null;
  const j = await res.json();
  // Ismeretlen szimbólumra a Finnhub csupa nullát ad vissza
  const q = j && j.c ? { price: j.c, change: j.dp, prevClose: j.pc, t: j.t } : null;
  quoteCache.set(symbol, { q, at: Date.now() });
  return q;
}

async function quotes(url, env, origin) {
  const syms = [...new Set((url.searchParams.get("symbols") || "").toUpperCase().split(","))].filter((s) => SYMBOL_RE.test(s)).slice(0, MAX_QUOTES);
  const out = {};
  await Promise.all(syms.map(async (s) => {
    try { const q = await quote(s, env); if (q) out[s] = q; } catch { /* a többi szimbólum attól még menjen */ }
  }));
  return new Response(JSON.stringify({ source: "Finnhub", quotes: out }), {
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin, vary: "Origin" },
  });
}

// A futószalag tőzsdén kívüli tételei (deviza, nyersanyag, index, hozam, budapesti részvény)
// a Yahoo Finance nyilvános árfolyam-adataiból; a böngésző ezt közvetlenül nem kérheti le
const Y_RE = /^[A-Z0-9^=.\-]{1,20}$/;
const MAX_MARKET = 40;
const marketCache = new Map();
const YAHOO_UA = { headers: { "User-Agent": "Mozilla/5.0 (TozsdeRadar)" } };
const metaQuote = (m) => m && typeof m.regularMarketPrice === "number"
  ? { price: m.regularMarketPrice, prevClose: m.chartPreviousClose ?? null, t: m.regularMarketTime ?? null, currency: m.currency ?? null, hi52: m.fiftyTwoWeekHigh ?? null, lo52: m.fiftyTwoWeekLow ?? null }
  : null;

async function yahoo(ticker) {
  const hit = marketCache.get(ticker);
  if (hit && Date.now() - hit.at < (hit.q ? QUOTE_TTL : 10 * QUOTE_TTL)) return hit.q;
  const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ticker) + "?range=1d&interval=1d", YAHOO_UA);
  if (res.status === 404) marketCache.set(ticker, { q: null, at: Date.now() }); // nincs ilyen jelölés: 10 percig nem kérdezzük újra
  if (!res.ok) return hit ? hit.q : null;
  const j = await res.json();
  const q = metaQuote(j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta);
  marketCache.set(ticker, { q, at: Date.now() });
  return q;
}

// Sok jelölés egyszerre: a Yahoo egy kérésben legfeljebb 20-at enged. Egy futásban csak 50 külső kérés mehet (ingyenes
// Cloudflare-csomag), ezért nem papíronként kérünk. Jelölés → a Yahoo válasza (meta, timestamp, indicators); ami kimarad, az hiányzik
async function yahooBatch(tickers, range = "1d") {
  const out = {}, list = [...new Set(tickers)], parts = [];
  for (let i = 0; i < list.length; i += 20) parts.push(list.slice(i, i + 20));
  await Promise.all(parts.map(async (part) => {
    try {
      const res = await fetch("https://query1.finance.yahoo.com/v7/finance/spark?symbols=" + part.map(encodeURIComponent).join(",") + "&range=" + range + "&interval=1d", YAHOO_UA);
      if (!res.ok) return;
      for (const x of ((await res.json()).spark || {}).result || []) if (x && x.symbol && x.response && x.response[0]) out[x.symbol.toUpperCase()] = x.response[0];
    } catch { /* ezeket egyenként próbáljuk */ }
  }));
  return out;
}
// Amit a csoportos kérés nem adott meg, azt egyenként kérjük, de legfeljebb ennyit
const MAX_SINGLES = 20;

async function market(url, origin) {
  const tickers = [...new Set((url.searchParams.get("y") || "").toUpperCase().split(","))].filter((s) => Y_RE.test(s)).slice(0, MAX_MARKET);
  const stale = (t) => { const hit = marketCache.get(t); return !hit || Date.now() - hit.at >= (hit.q ? QUOTE_TTL : 10 * QUOTE_TTL); };
  const out = {}, old = tickers.filter(stale);
  if (old.length > 1) for (const [t, x] of Object.entries(await yahooBatch(old))) { const q = metaQuote(x.meta); if (q) marketCache.set(t, { q, at: Date.now() }); }
  let singles = 0;
  await Promise.all(tickers.map(async (t) => {
    if (stale(t) && ++singles > MAX_SINGLES) { const hit = marketCache.get(t); if (hit && hit.q) out[t] = hit.q; return; }
    try { const q = await yahoo(t); if (q) out[t] = q; } catch { /* a többi jelölés attól még menjen */ }
  }));
  return new Response(JSON.stringify({ source: "Yahoo Finance", quotes: out }), {
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin, vary: "Origin" },
  });
}

// Árfolyam-előzmények a grafikonokhoz (figyelőlista-görbék, portfolio-grafikon)
const RANGES = { "1d": "5m", "5d": "60m", "1mo": "1d", "3mo": "1d", "6mo": "1d", "1y": "1d", "2y": "1d", "5y": "1wk", "10y": "1wk" };
// Gyertyás grafikonhoz külön idősík is kérhető
const INTERVALS = new Set(["5m", "15m", "60m", "1d", "1wk"]);
const historyCache = new Map();
// A Yahoo az OTP BUX ETF élő árát az ETFB.BD jelölésen adja, a napi múltbeli adatait viszont (deviza és
// mostani ár nélkül) csak a régi ETFBUXOTP.BD-n
const DAILY_HISTORY = { "ETFB.BD": { y: "ETFBUXOTP.BD", cur: "HUF" } };

async function yahooHistory(ticker, range, iv, ohlc) {
  iv = INTERVALS.has(iv) ? iv : RANGES[range];
  const alt = iv === "1d" || iv === "1wk" ? DAILY_HISTORY[ticker] : null;
  const key = ticker + "|" + range + "|" + iv + "|" + (ohlc ? 1 : 0);
  const hit = historyCache.get(key);
  if (hit && Date.now() - hit.at < 15 * 60000) return hit.h;
  const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(alt ? alt.y : ticker) + "?range=" + range + "&interval=" + iv, {
    headers: { "User-Agent": "Mozilla/5.0 (TozsdeRadar)" },
  });
  if (!res.ok) return hit ? hit.h : null;
  const j = await res.json();
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const ts = (r && r.timestamp) || [];
  const qq = (r && r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
  const cl = qq.close || [];
  const t = [], c = [], o = [], hi = [], lo = [], v = [];
  ts.forEach((x, i) => {
    if (typeof cl[i] !== "number") return;
    t.push(x); c.push(+cl[i].toFixed(6));
    if (ohlc) {
      o.push(+(qq.open && typeof qq.open[i] === "number" ? qq.open[i] : cl[i]).toFixed(6));
      hi.push(+(qq.high && typeof qq.high[i] === "number" ? qq.high[i] : cl[i]).toFixed(6));
      lo.push(+(qq.low && typeof qq.low[i] === "number" ? qq.low[i] : cl[i]).toFixed(6));
      v.push(qq.volume && typeof qq.volume[i] === "number" ? qq.volume[i] : 0);
    }
  });
  const currency = alt ? alt.cur : r && r.meta && r.meta.currency;
  const h = t.length ? (ohlc ? { t, o, h: hi, l: lo, c, v, currency } : { t, c, currency }) : null;
  historyCache.set(key, { h, at: Date.now() });
  return h;
}

async function history(url, origin) {
  const range = RANGES[url.searchParams.get("range")] ? url.searchParams.get("range") : "5d";
  const iv = url.searchParams.get("iv") || "";
  const ohlc = url.searchParams.get("ohlc") === "1";
  const tickers = [...new Set((url.searchParams.get("y") || "").toUpperCase().split(","))].filter((s) => Y_RE.test(s)).slice(0, MAX_MARKET);
  const out = {};
  await Promise.all(tickers.map(async (t) => {
    try { const h = await yahooHistory(t, range, iv, ohlc); if (h) out[t] = h; } catch { /* a többi jelölés attól még menjen */ }
  }));
  return new Response(JSON.stringify({ source: "Yahoo Finance", range, series: out }), {
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin, vary: "Origin", "cache-control": "max-age=300" },
  });
}

// Kereső a Piacok oldalhoz: részvény, ETF, kriptó, deviza, index, határidős (nyersanyag) a Yahoo Finance-ből
const searchCache = new Map();
async function yahooSearch(q) {
  const hit = searchCache.get(q.toLowerCase());
  if (hit && Date.now() - hit.at < 10 * 60000) return hit.out;
  const res = await fetch("https://query2.finance.yahoo.com/v1/finance/search?quotesCount=20&newsCount=0&listsCount=0&q=" + encodeURIComponent(q), {
    headers: { "User-Agent": "Mozilla/5.0 (TozsdeRadar)" },
  });
  if (!res.ok) return [];
  const j = await res.json();
  const out = (j.quotes || []).filter((x) => x.symbol && x.quoteType).map((x) => ({
    symbol: x.symbol, name: x.shortname || x.longname || x.symbol, type: x.quoteType, exch: x.exchDisp || x.exchange || "",
  }));
  searchCache.set(q.toLowerCase(), { out, at: Date.now() });
  return out;
}
async function search(url, origin) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 40);
  const out = q ? await yahooSearch(q) : [];
  return new Response(JSON.stringify({ source: "Yahoo Finance", results: out }), {
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin, vary: "Origin" },
  });
}


// Deviza dollárra váltása. Az eurót és a fontot közvetlenül, a többit az USD/xxx reciprokával váltjuk, mert a kis
// értékű devizák dollárára túl kerekített (HUFUSD=X: 0,0029). fx: Yahoo-pár → { price }; ismeretlen devizánál null.
const SUBUNIT = { GBp: "GBP", GBX: "GBP", ILA: "ILS", ZAc: "ZAR" };
const fxPair = (c) => { const m = SUBUNIT[c] || String(c).toUpperCase(); return m === "EUR" || m === "GBP" ? m + "USD=X" : "USD" + m + "=X"; };
const toUsd = (v, c, fx) => {
  if (c === "USD") return v;
  const pair = c && fxPair(c), rate = pair && fx[pair] && fx[pair].price;
  if (!rate) return null;
  const m = v / (SUBUNIT[c] ? 100 : 1);
  return pair.startsWith("USD") ? m / rate : m * rate;
};

// ---- Papír keresése a jelölése alapján (új tétel a portfolióban vagy a figyelőlistán) ----
// Ugyanaz a jelölés több tőzsdén más papírt jelenthet: az SMH az USA-ban és Londonban két külön ETF, a DTE az USA-ban
// a DTE Energy, Frankfurtban a Deutsche Telekom. A Yahoo keresője ezeknek csak egy részét adja vissza, ezért a fő
// tőzsdéket közvetlenül is megnézzük. A válaszban papíronként egy tétel van; ha több van, a felhasználó választ.
const PLACES = { BD: "Budapest", DE: "Xetra", L: "London", PA: "Párizs", AS: "Amszterdam", MI: "Milánó", SW: "Zürich", VI: "Bécs", MC: "Madrid" };
const PAPER_TYPES = new Set(["EQUITY", "ETF", "MUTUALFUND"]);
const paperCache = new Map();

// Egy jegyzés adatai; null, ha nincs ilyen, kivétel, ha a Yahoo nem válaszolt rendesen
async function paper(ticker) {
  const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ticker) + "?range=1d&interval=1d", { headers: { "User-Agent": "Mozilla/5.0 (TozsdeRadar)" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Yahoo " + res.status);
  const j = await res.json();
  const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
  if (!m || typeof m.regularMarketPrice !== "number" || !m.currency || !PAPER_TYPES.has(m.instrumentType)) return null;
  const suf = ticker.includes(".") ? ticker.split(".").pop() : "";
  return { symbol: ticker, name: m.longName || m.shortName || ticker, type: m.instrumentType, place: suf ? PLACES[suf] || m.fullExchangeName || suf : "USA", price: m.regularMarketPrice, currency: m.currency, t: m.regularMarketTime || 0, vol: m.regularMarketVolume || 0 };
}

// Ugyanannak a papírnak a jegyzéseit (hasonló név, dollárban közel azonos ár) összevonja, a legnagyobb forgalmú marad elöl.
// Az amerikai és az európai ETF mindig külön papír, akkor is, ha épp hasonló az áruk, mert két külön alap.
function groupPapers(list) {
  const out = [], etf = (p) => p.type !== "EQUITY", us = (p) => p.place === "USA";
  const turnover = (p) => (p.usd || 0) * p.vol;
  for (const p of list.slice().sort((a, b) => turnover(b) - turnover(a))) {
    const g = out.find((x) => etf(x) === etf(p) && (!etf(p) || us(x) === us(p)) && Math.max(x.usd, p.usd) / Math.min(x.usd, p.usd) < 1.15
      && (x.name.toLowerCase() === p.name.toLowerCase() || sameStory(feedWords(x.name), feedWords(p.name))));
    if (g) g.also.push(p.place); else out.push({ ...p, also: [] });
  }
  return out.sort((a, b) => (etf(a) && etf(b) ? us(a) - us(b) : 0)); // ETF-nél az európai előre: itthonról többnyire az vehető meg
}

async function listings(url, origin) {
  const q = (url.searchParams.get("q") || "").trim().toUpperCase();
  if (!/^[A-Z0-9.\-]{1,20}$/.test(q)) return json({ options: [], sure: false }, origin);
  const hit = paperCache.get(q);
  if (hit && Date.now() - hit.at < 10 * 60000) return json(hit.out, origin);
  let failed = 0;
  const look = (t) => paper(t).catch(() => { failed++; return null; });
  // A pont utáni rész tőzsde (SMH.L), kivéve az amerikai részvényosztályt (BRK.B, a Yahoo-n BRK-B)
  const suf = q.includes(".") ? q.split(".").pop() : "", cls = /^[ABC]$/.test(suf), isin = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(q);
  const tickers = isin ? [] : cls ? [q.replace(/\./g, "-")] : suf ? [q] : [q, ...Object.keys(PLACES).map((x) => q + "." + x)];
  const [direct, found] = await Promise.all([Promise.all(tickers.map(look)), suf ? [] : yahooSearch(q).catch(() => { failed++; return []; })]);
  const list = direct.filter(Boolean), papers = found.filter((x) => PAPER_TYPES.has(x.type) && !tickers.includes(x.symbol));
  // Budapesten a Yahoo gyakran rövidebb jelölést használ, a tőzsdeit a névben adja (ETFBUXOTP → ETFB.BD, MTELEKOM → MTEL.BD)
  let more = papers.filter((x) => x.name.toUpperCase() === q), similar = false;
  if (isin) more = papers.filter((x) => !x.symbol.startsWith(q)); // az ISIN-nel jelölt stuttgarti sor nem igazi tőzsdei jelölés
  else if (!list.length && !more.length) more = papers.filter((x) => x.symbol.split(".")[0] === q);
  if (!list.length && !more.length && !isin) { more = papers; similar = true; } // pontos találat nincs: a hasonlók
  list.push(...(await Promise.all(more.slice(0, 6).map((x) => look(x.symbol)))).filter(Boolean));
  const pairs = [...new Set(list.map((p) => p.currency).filter((c) => c !== "USD").map(fxPair))], fx = {};
  await Promise.all(pairs.map(async (p) => { fx[p] = await yahoo(p).catch(() => null); }));
  for (const p of list) p.usd = toUsd(p.price, p.currency, fx);
  // hónapok óta nem kereskedett jegyzés ne zavarjon be, ha van frissebb
  const newest = Math.max(0, ...list.map((p) => p.t)), live = list.filter((p) => newest - p.t < 30 * 86400);
  // sym: ezen a néven kerül az oldalra; a beírt jelölés, ISIN-nél és hasonló találatnál a papír saját jelölése
  const options = groupPapers(live).map(({ symbol, name, type, place, also, price, currency }) => ({ symbol, sym: isin || similar ? symbol.split(".")[0] : q, name, type, place, also: [...new Set(also)], price, currency }));
  // Bizonytalan, ha csak hasonló találat van, vagy ha valamelyik tőzsdét nem sikerült megnézni: ilyenkor mindig kérdezünk
  const out = { options, sure: !similar && !failed, similar };
  if (!failed) paperCache.set(q, { out, at: Date.now() });
  return json(out, origin);
}

// Hírek egy eszközről (Piacok oldal): a Yahoo Finance keresőjének hírtalálatai, angolul
const newsCache = new Map();
async function news(url, origin) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 40);
  let out = [];
  if (q) {
    const hit = newsCache.get(q.toLowerCase());
    if (hit && Date.now() - hit.at < 15 * 60000) out = hit.out;
    else {
      const res = await fetch("https://query2.finance.yahoo.com/v1/finance/search?quotesCount=0&newsCount=10&listsCount=0&q=" + encodeURIComponent(q), {
        headers: { "User-Agent": "Mozilla/5.0 (TozsdeRadar)" },
      });
      if (res.ok) {
        const j = await res.json();
        out = (j.news || []).filter((x) => x.title && x.link).map((x) => ({
          title: x.title, publisher: x.publisher || "", link: x.link, time: x.providerPublishTime || null, tickers: x.relatedTickers || [],
        }));
        newsCache.set(q.toLowerCase(), { out, at: Date.now() });
      }
    }
  }
  return json({ source: "Yahoo Finance", news: out }, origin);
}

// ---- Yahoo Finance és Investing.com hírfolyamok (a Claude-frissítések forrása) ----
// Ugyanaz, mint a tools/fetch_news.py, csak nem a GitHub ütemezése futtatja (az naponta csak 1-2-szer
// indult el), hanem a worker percenkénti időzítője, 15 percenként: az elmúlt 48 óra hírei, link szerint
// egyedi, legfeljebb 250. Az Investing.com-hírekből kimarad, ami a Yahoo-hírfolyamban már szerepel.
const FEED_KEEP_MS = 48 * 3600000;
const FEED_MAX = 250;
const FEED_UA = { "User-Agent": "Mozilla/5.0 (TozsdeRadar news fetcher)" };
const FEED_BROWSER = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.8" };
const INVESTING_FEEDS = [
  "https://www.investing.com/rss/news.rss", // minden hír
  "https://www.investing.com/rss/news_25.rss", // tőzsde
  "https://www.investing.com/rss/news_14.rss", // gazdaság
  "https://www.investing.com/rss/news_95.rss", // makroadatok
  "https://www.investing.com/rss/news_1.rss", // deviza
  "https://www.investing.com/rss/news_11.rss", // nyersanyagok
  "https://www.investing.com/rss/news_301.rss", // kripto
];
// Automatikusan generált, tömeges rövidhírek (átiratok, 52 hetes csúcs/mélypont, elemzői célár-módosítások)
const FEED_NOISE = /^earnings call transcript|hits 52-week (high|low)|^stock (market )?today|price target (raised|lowered|cut|maintained)|^(earnings|ex-dividend) (reminder|alert)/i;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", euro: "€", pound: "£", copy: "©", reg: "®", trade: "™" };
const unentity = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== "#") return ENTITIES[e] ?? m;
  const c = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  try { return String.fromCodePoint(c); } catch { return m; }
});
// Egy elem szövege egy RSS-tételből (CDATA szó szerint, különben az XML-entitások feloldásával)
const feedTag = (xml, tag) => {
  const m = xml.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
  if (!m) return "";
  const s = m[1].trim(), cd = s.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return (cd ? cd[1] : unentity(s)).trim();
};
const feedClean = (s, n = 400) => unentity(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, n);
const isoSec = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
// RFC 822 (Yahoo) vagy "ÉÉÉÉ-HH-NN ÓÓ:PP:MM" (Investing.com, UTC)
const feedTime = (pub) => {
  const s = String(pub || "").trim();
  const t = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? Date.parse(s.replace(" ", "T") + "Z") : Date.parse(s);
  return isoSec(isNaN(t) ? Date.now() : t);
};
function parseFeed(xml, symbols) {
  const out = [];
  for (const it of xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || []) {
    const title = feedClean(feedTag(it, "title"), 300), link = feedTag(it, "link");
    if (!title || !link) continue;
    out.push({
      title,
      link: link.includes("finance.yahoo.com") ? link.split("?")[0] : link,
      published: feedTime(feedTag(it, "pubDate")),
      publisher: feedTag(it, "source") || feedTag(it, "author"),
      summary: feedClean(feedTag(it, "description")),
      symbols: symbols || [],
    });
  }
  return out;
}
// A hírfolyamok összefésülése a korábbi listával (link szerint egyedi), 48 órára visszamenőleg
async function collectFeeds(old, list, headers) {
  const log = [];
  const got = await Promise.all(list.map(async ([url, symbols, h], i) => {
    try {
      const r = await fetch(url, { headers: h || headers });
      const xml = r.ok ? await r.text() : "";
      const rss = /<rss[\s>]|<channel[\s>]/i.test(xml);
      const items = rss ? parseFeed(xml, symbols) : null; // HTML (pl. robotszűrő, beleegyezési oldal) = hiba
      log[i] = r.status + (r.ok && !rss ? " html " + new URL(r.url || url).host : "") + (items ? " " + items.length : "");
      return items;
    } catch (e) { log[i] = "hiba: " + String(e && e.message || e).slice(0, 60); return null; }
  }));
  const items = new Map((old || []).map((x) => [x.link, { ...x }]));
  for (const g of got) for (const x of g || []) {
    const prev = items.get(x.link);
    if (prev) prev.symbols = [...new Set([...(prev.symbols || []), ...x.symbols])].sort();
    else items.set(x.link, x);
  }
  const cutoff = isoSec(Date.now() - FEED_KEEP_MS);
  const keep = [...items.values()].filter((x) => x.published >= cutoff).sort((a, b) => (a.published < b.published ? 1 : a.published > b.published ? -1 : 0)).slice(0, FEED_MAX);
  return { ok: got.filter(Boolean).length, keep, log };
}
// Két hírlista egyesítése link szerint (a jelölések összevonásával)
const mergeFeedItems = (a, b) => {
  const m = new Map((a || []).map((x) => [x.link, { ...x }]));
  for (const x of b || []) {
    const p = m.get(x.link);
    if (p) p.symbols = [...new Set([...(p.symbols || []), ...(x.symbols || [])])].sort();
    else m.set(x.link, { ...x });
  }
  return [...m.values()];
};
const feedWords = (t) => new Set((String(t).toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => w.length > 2));
// Szinte azonos cím (a szavak legalább 60%-a közös): ugyanaz a hír, más kiadónál
const sameStory = (wa, wb) => {
  if (!wa.size || !wb.size) return false;
  let n = 0;
  for (const w of wa) if (wb.has(w)) n++;
  return n / Math.min(wa.size, wb.size) >= 0.6;
};

// A CNN „Fear & Greed” részvénypiaci hangulatindexe (a böngésző közvetlenül nem kérheti le)
let fngCache = null;
async function fng(origin) {
  if (!fngCache || Date.now() - fngCache.at > 30 * 60000) {
    let v = null;
    try {
      const res = await fetch("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Accept: "application/json", Referer: "https://edition.cnn.com/" },
      });
      if (res.ok) {
        const j = await res.json();
        const f = j && j.fear_and_greed;
        if (f && typeof f.score === "number") v = { score: f.score, rating: f.rating, t: f.timestamp, prev: f.previous_close, week: f.previous_1_week, month: f.previous_1_month };
      }
    } catch { /* nincs adat */ }
    fngCache = { v, at: Date.now() - (v ? 0 : 25 * 60000) };
  }
  return json({ source: "CNN", fng: fngCache.v }, origin);
}

const json = (obj, origin, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin || "*", vary: "Origin" },
});

const allowed = (origin) => ALLOWED_ORIGINS.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/tg" && request.method === "POST") {
      // Telegram webhook: a titkos fejléc a bot tokenjéből származik, így más nem küldhet ide
      if (!env.TELEGRAM_BOT_TOKEN || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await tgSecret(env.TELEGRAM_BOT_TOKEN)) return new Response("tiltott", { status: 403 });
      return store(env).fetch("https://store/tg", { method: "POST", body: await request.text() });
    }
    // A napi kiadás (data.json) közvetlen közzététele: a feltöltő ide küldi, az oldal innen olvassa
    if (url.pathname === "/data" || url.pathname === "/datameta" || url.pathname === "/publish") {
      if (request.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, x-publish-key", "access-control-max-age": "86400" } });
      const res = await store(env).fetch("https://store" + url.pathname, { method: request.method, headers: request.method === "POST" ? { "x-publish-key": request.headers.get("x-publish-key") || "" } : {}, body: request.method === "POST" ? request.body : undefined });
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" } });
    }
    // A tulajdonos figyelőlistája a hírfrissítőknek (jelölés, név, típus; mennyiség nincs benne)
    if (url.pathname === "/followed") {
      if (await sha256(url.searchParams.get("k") || "") !== FOLLOW_KEY_SHA256) return new Response("tiltott", { status: 403 });
      const res = await store(env).fetch("https://store/followed");
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    // A Yahoo Finance és az Investing.com hírfolyama (15 percenként frissül), a Claude-frissítések innen olvassák
    if (url.pathname === "/yahoo_news.json" || url.pathname === "/investing_news.json" || url.pathname === "/feedmeta") {
      const res = await store(env).fetch("https://store" + url.pathname);
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "max-age=60" } });
    }
    if (url.pathname === "/widget") {
      // Az Android-widget adatai; a szinkronkód a kulcs, ugyanúgy, mint a /sync-nél
      const res = await store(env).fetch("https://store/widget" + url.search);
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (["/news", "/fng", "/sync", "/tginfo", "/tgtest"].includes(url.pathname)) {
      const origin = request.headers.get("Origin") || "";
      if (!allowed(origin)) return new Response("Nem engedélyezett oldal", { status: 403 });
      if (request.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" } });
      if (url.pathname === "/news") return news(url, origin);
      if (url.pathname === "/fng") return fng(origin);
      const res = await store(env).fetch("https://store" + url.pathname + url.search, { method: request.method, body: request.method === "POST" ? await request.text() : undefined });
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin, vary: "Origin" } });
    }
    if (url.pathname === "/quote") {
      const origin = request.headers.get("Origin") || "";
      if (!allowed(origin)) return new Response("Nem engedélyezett oldal", { status: 403 });
      return quotes(url, env, origin);
    }
    if (url.pathname === "/search") {
      const origin = request.headers.get("Origin") || "";
      if (!allowed(origin)) return new Response("Nem engedélyezett oldal", { status: 403 });
      return search(url, origin);
    }
    if (url.pathname === "/listings") {
      const origin = request.headers.get("Origin") || "";
      if (!allowed(origin)) return new Response("Nem engedélyezett oldal", { status: 403 });
      return listings(url, origin);
    }
    if (url.pathname === "/history") {
      const origin = request.headers.get("Origin") || "";
      if (!allowed(origin)) return new Response("Nem engedélyezett oldal", { status: 403 });
      return history(url, origin);
    }
    if (url.pathname === "/market") {
      const origin = request.headers.get("Origin") || "";
      if (!allowed(origin)) return new Response("Nem engedélyezett oldal", { status: 403 });
      return market(url, origin);
    }
    if (url.pathname !== "/ws" && url.pathname !== "/yws") {
      return new Response("TőzsdeRadar élő árfolyam-közvetítő", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket-kapcsolat kell", { status: 426 });
    }
    const origin = request.headers.get("Origin") || "";
    if (!allowed(origin)) {
      return new Response("Nem engedélyezett oldal", { status: 403 });
    }
    // /ws: Finnhub (amerikai részvények), /yws: Yahoo Finance (európai ETF-ek, devizák, indexek, budapesti részvények)
    const hub = env.HUB.get(env.HUB.idFromName(url.pathname === "/yws" ? "yahoo" : "hub"));
    return hub.fetch(request);
  },
  // Percenként három külön kérés, mert mindegyiknek saját kerete van a külső lekérésekre: a riasztások (Telegram),
  // az összefoglalók és hírértesítések, valamint a hírfolyamok letöltése
  async scheduled(event, env, ctx) {
    for (const path of ["cron", "dailycron", "newscron"]) ctx.waitUntil(store(env).fetch("https://store/" + path, { method: "POST" }));
  },
};

// A két élő forrás eltérései: cím, feliratkozás és mely üzeneteket továbbítunk
const SOURCES = {
  finnhub: {
    re: SYMBOL_RE,
    max: MAX_SYMBOLS,
    connect: (env) => fetch("https://ws.finnhub.io?token=" + encodeURIComponent(env.FINNHUB_API_KEY), { headers: { Upgrade: "websocket" } }),
    subscribe: (hub, symbol) => hub.sendUpstream({ type: "subscribe", symbol }),
    unsubscribe: (hub, symbol) => hub.sendUpstream({ type: "unsubscribe", symbol }),
    resubscribe: (hub) => { for (const symbol of hub.symbols) hub.sendUpstream({ type: "subscribe", symbol }); },
    // Csak a kötéseket továbbítjuk, a Finnhub ping üzeneteit nem
    forward: (data) => data.includes('"trade"'),
  },
  yahoo: {
    re: Y_RE,
    max: 120,
    connect: () => fetch("https://streamer.finance.yahoo.com/?version=2", {
      headers: { Upgrade: "websocket", Origin: "https://finance.yahoo.com", "User-Agent": "Mozilla/5.0 (TozsdeRadar)" },
    }),
    subscribe: (hub) => hub.sendUpstream({ subscribe: [...hub.symbols] }),
    unsubscribe: (hub, symbol) => hub.sendUpstream({ unsubscribe: [symbol] }),
    resubscribe: (hub) => { if (hub.symbols.size) hub.sendUpstream({ subscribe: [...hub.symbols] }); },
    // Az árüzenetek base64-be csomagolt protobufok; a böngésző bontja ki őket
    forward: (data) => data.includes("pricing") || !data.startsWith("{"),
  },
};

export class Hub {
  constructor(state, env) {
    this.env = env;
    this.mode = null;
    this.clients = new Map(); // néző → az általa kért jelölések
    this.symbols = new Set(); // amire most fel vagyunk iratkozva
    this.upstream = null;
    this.connecting = null;
  }

  async fetch(request) {
    if (!this.mode) this.mode = new URL(request.url).pathname === "/yws" ? "yahoo" : "finnhub";
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.clients.set(server, new Set());

    server.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg.symbol !== "string") return;
      const mine = this.clients.get(server), symbol = msg.symbol.toUpperCase();
      if (!mine || !SOURCES[this.mode].re.test(symbol)) return;
      if (msg.type === "subscribe" && mine.size < 400) { mine.add(symbol); this.fill([symbol]); }
      if (msg.type === "unsubscribe" && mine.delete(symbol)) this.release([symbol]);
    });
    server.addEventListener("close", () => this.drop(server));
    server.addEventListener("error", () => this.drop(server));

    this.ensureUpstream();
    return new Response(null, { status: 101, webSocket: client });
  }

  drop(client) {
    const mine = this.clients.get(client);
    if (!mine) return;
    this.clients.delete(client);
    if (this.clients.size === 0) this.closeUpstream();
    else this.release(mine);
  }

  // Feliratkozás a kért jelölésekre, amíg belefér a keretbe
  fill(wanted) {
    const src = SOURCES[this.mode];
    for (const symbol of wanted) {
      if (this.symbols.size >= src.max) return;
      if (this.symbols.has(symbol)) continue;
      this.symbols.add(symbol);
      src.subscribe(this, symbol);
    }
  }

  // Amit már egyik néző sem kér, azt elengedjük, a helyére pedig jöhet, ami eddig nem fért be
  release(symbols) {
    const src = SOURCES[this.mode], wanted = new Set([...this.clients.values()].flatMap((x) => [...x]));
    for (const symbol of symbols) if (!wanted.has(symbol) && this.symbols.delete(symbol)) src.unsubscribe(this, symbol);
    this.fill(wanted);
  }

  sendUpstream(msg) {
    if (!this.upstream) return;
    try { this.upstream.send(JSON.stringify(msg)); } catch { /* újracsatlakozáskor újra feliratkozunk */ }
  }

  async ensureUpstream() {
    if (this.upstream || this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        const src = SOURCES[this.mode];
        const res = await src.connect(this.env);
        const ws = res.webSocket;
        if (!ws) throw new Error(this.mode + ": nem nyílt WebSocket-kapcsolat (" + res.status + ")");
        ws.accept();
        this.upstream = ws;
        src.resubscribe(this);
        ws.addEventListener("message", (event) => {
          if (typeof event.data !== "string" || !src.forward(event.data)) return;
          for (const c of [...this.clients.keys()]) {
            try { c.send(event.data); } catch { this.drop(c); }
          }
        });
        // Csak a jelenlegi kapcsolat zárása számít: egy régebbié később is megérkezhet, amikor már az új él
        const reconnect = () => {
          if (this.upstream !== ws) return;
          this.upstream = null;
          if (this.clients.size) setTimeout(() => this.ensureUpstream(), 5000);
        };
        ws.addEventListener("close", reconnect);
        ws.addEventListener("error", reconnect);
      } catch (err) {
        console.log(String(err));
        if (this.clients.size) setTimeout(() => this.ensureUpstream(), 15000);
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  closeUpstream() {
    try { if (this.upstream) this.upstream.close(1000, "nincs néző"); } catch { /* már zárva */ }
    this.upstream = null;
    this.symbols.clear();
  }
}

// ---------- Szinkron, Telegram-riasztás és esti összefoglaló ----------
// A böngészők egy véletlen szinkronkóddal (id) tárolják itt a beállításaikat (portfolio, kedvencek,
// riasztások, rajzok). A kód maga a kulcs: aki ismeri, az látja és írja ezeket az adatokat.
const SYNC_ID_RE = /^[a-z0-9]{20,40}$/;
const SYNC_KEY_RE = /^[a-zA-Z0-9:._^=\-]{1,60}$/;
const MAX_KEYS = 400;
const MAX_VALUE = 200000;
const SITE = "https://adammagyar00.github.io/tozsderadar/";
// A feltöltő titkos kulcsának SHA-256 lenyomata (maga a kulcs csak a feltöltő ütemezett feladatában van)
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
// A figyelőlistát (/followed) csak a hírfrissítők olvashatják; a kulcsuk az ütemezett feladatok utasításában van
const FOLLOW_KEY_SHA256 = "e2557e5d57abfe6f5b990a45856ac5f822620a9636cb349a53a7043a39527695";
const PUBLISH_KEY_SHA256 = "13d81add493a33ad3ffc155d80338a936217328cf7b564062a244b7429098ceb";

const store = (env) => env.STORE.get(env.STORE.idFromName("main"));

async function tgSecret(token) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tozsderadar:" + token));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

// "ok"; "retry": átmeneti hiba (hálózat, túl sok üzenet, a Telegram leállása); "bad": újra sem menne át (pl. letiltott bot)
async function tgPost(env, chat, text) {
  if (!env.TELEGRAM_BOT_TOKEN) return "bad";
  try {
    const res = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    return res.ok ? "ok" : res.status === 429 || res.status >= 500 ? "retry" : "bad";
  } catch { return "retry"; }
}
const tgSend = async (env, chat, text) => await tgPost(env, chat, text) === "ok";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const huNum = (v, dec) => v.toLocaleString("hu-HU", { minimumFractionDigits: dec, maximumFractionDigits: dec });
const fpx = (v) => huNum(v, Math.abs(v) >= 1 ? 2 : 4);
const pct = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + huNum(Math.abs(v), 2) + "%";
const BUD_FMT = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const budapest = (d = new Date()) => {
  const p = Object.fromEntries(BUD_FMT.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: p.year + "-" + p.month + "-" + p.day, hour: Number(p.hour), minute: Number(p.minute) };
};

// Ma volt-e az utolsó kötés (t: másodperc; ha nem ismert, igennek vesszük). Hétvégén, ünnepnapon és nyitás előtt a
// legutóbbi nap mozgása nem mai változás
const tradedToday = (t) => !t || budapest(new Date(t * 1000)).date === budapest().date;

// Friss Yahoo-árak (a cron nem használ gyorsítótárat)
async function freshQuotes(tickers) {
  const out = {}, list = [...new Set(tickers.filter(Boolean))].slice(0, 100);
  const put = (t, m) => { const q = metaQuote(m); if (q) out[t] = { price: q.price, prev: q.prevClose, t: q.t, cur: q.currency || "USD", hi52: q.hi52, lo52: q.lo52 }; };
  if (list.length > 1) for (const [t, x] of Object.entries(await yahooBatch(list))) put(t, x.meta);
  await Promise.all(list.filter((t) => !out[t]).slice(0, MAX_SINGLES).map(async (t) => {
    try {
      const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(t) + "?range=1d&interval=1d", YAHOO_UA);
      if (res.ok) put(t, (await res.json()).chart.result[0].meta);
    } catch { /* kimarad */ }
  }));
  return out;
}

// Heti változás: az egy héttel korábbi záróár (1 hónapos napi adatsorból)
async function weekQuotes(tickers) {
  const out = {}, list = [...new Set(tickers.filter(Boolean))].slice(0, 100), yOf = (t) => (DAILY_HISTORY[t] || {}).y || t;
  const from = Date.now() / 1000 - 7 * 86400;
  const put = (t, r) => {
    const alt = DAILY_HISTORY[t], ts = r.timestamp || [], cl = (r.indicators.quote[0] || {}).close || [];
    let base = null;
    for (let i = 0; i < ts.length; i++) if (ts[i] <= from && typeof cl[i] === "number") base = cl[i];
    const price = alt ? cl.filter((c) => typeof c === "number").pop() : r.meta.regularMarketPrice;
    if (base && typeof price === "number") out[t] = { price, base, cur: alt ? alt.cur : r.meta.currency || "USD" };
  };
  const got = list.length > 1 ? await yahooBatch(list.map(yOf), "1mo") : {};
  for (const t of list) try { if (got[yOf(t)]) put(t, got[yOf(t)]); } catch { /* egyenként próbáljuk */ }
  await Promise.all(list.filter((t) => !out[t]).slice(0, MAX_SINGLES).map(async (t) => {
    try {
      const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(yOf(t)) + "?range=1mo&interval=1d", YAHOO_UA);
      if (res.ok) put(t, (await res.json()).chart.result[0]);
    } catch { /* kimarad */ }
  }));
  return out;
}

// A portfolio értékelése dollárban, élő árakból, mint az oldalon: kriptó a CoinGeckótól (az oldal által
// tárolt azonosítóval), részvény/ETF a Yahoo-tól; ha ott nincs, a prices.json utolsó ára, végül a Finnhub.
// Amit sehol nem találunk, azt név szerint visszaadjuk. A pre a hívó által már lekért Yahoo-árak
// (ugyanabban a formában, mint a freshQuotes, heti módban a weekQuotes eredménye), ezeket nem kérjük le újra.
const CG = "https://api.coingecko.com/api/v3/";
async function cgId(h) {
  if (h.cg) return h.cg;
  try {
    const r = await fetch(CG + "search?query=" + encodeURIComponent(h.symbol), { headers: { accept: "application/json" } });
    const c = r.ok ? ((await r.json()).coins || []).filter((x) => String(x.symbol).toUpperCase() === String(h.symbol).toUpperCase()) : [];
    c.sort((a, b) => (a.market_cap_rank || 1e9) - (b.market_cap_rank || 1e9));
    return c.length ? c[0].id : null;
  } catch { return null; }
}
const usTicker = (h) => String(h.symbol).toUpperCase().replace(/\./g, "-");
async function valuePf(pf, env, week, px, pre = {}) {
  const out = new Map();
  // Ha a papírral ma még nem volt kötés (hétvége, ünnep, nyitás előtt), a mai változása nulla
  const put = (h, now, base, t) => { const idle = !week && h.type !== "crypto" && !tradedToday(t); out.set(h, { now, base: idle ? now : base, idle }); };
  const crypto = pf.filter((h) => h.type === "crypto");
  const ids = new Map();
  await Promise.all(crypto.map(async (h) => { const id = await cgId(h); if (id) ids.set(h, id); }));
  if (ids.size) {
    if (week) {
      await Promise.all([...ids].map(async ([h, id]) => {
        try {
          const r = await fetch(CG + "coins/" + encodeURIComponent(id) + "/market_chart?vs_currency=usd&days=7", { headers: { accept: "application/json" } });
          const p = r.ok ? (await r.json()).prices || [] : [];
          if (p.length >= 2) out.set(h, { now: p[p.length - 1][1] * h.qty, base: p[0][1] * h.qty });
        } catch { /* kimarad */ }
      }));
    } else {
      try {
        const r = await fetch(CG + "simple/price?vs_currencies=usd&include_24hr_change=true&ids=" + encodeURIComponent([...new Set(ids.values())].join(",")), { headers: { accept: "application/json" } });
        const j = r.ok ? await r.json() : {};
        for (const [h, id] of ids) {
          const x = j[id];
          if (!x || typeof x.usd !== "number") continue;
          const ch = typeof x.usd_24h_change === "number" ? x.usd_24h_change : null;
          out.set(h, { now: x.usd * h.qty, base: ch == null ? null : x.usd * h.qty / (1 + ch / 100) });
        }
      } catch { /* kimarad */ }
    }
  }
  // részvény/ETF: élő Yahoo-ár, mint az árriasztásoknál. A prices.json-ból csak azt vesszük, melyik tőzsdén
  // jegyzik az európai (UCITS) ETF-et, és tartaléknak az ottani árat, ha a Yahoo nem ad árat
  let P = {};
  try { const r = await fetch(SITE + "prices.json?t=" + Date.now()); P = r.ok ? (await r.json()).quotes || {} : {}; } catch { P = {}; }
  for (const h of pf) {
    if (h.type === "crypto" || h.own) continue; // own: a felhasználó maga választotta ki a papírt az oldalon
    const x = P[String(h.symbol).toUpperCase()];
    if (x && x.listing) h.y = x.listing; // a valódi jegyzés (pl. MEUD.PA), nem egy azonos jelölésű amerikai papír
  }
  // Yahoo: a részvények, az ETF-ek és a CoinGeckón nem talált kriptók; amit a hívó már lekért, azt nem kérjük újra
  const rest = pf.filter((h) => !out.has(h) && h.y);
  const need = [...new Set(rest.map((h) => h.y))].filter((t) => !pre[t]);
  const q = { ...pre, ...(need.length ? await (week ? weekQuotes : freshQuotes)(need) : {}) };
  const fxNeed = [...new Set(rest.map((h) => q[h.y] && q[h.y].cur).filter((c) => c && c !== "USD").map(fxPair))].filter((k) => !pre[k]);
  const fx = { ...pre, ...(fxNeed.length ? await freshQuotes(fxNeed) : {}) };
  const usd = (v, c) => toUsd(v, c, fx);
  for (const h of rest) {
    const x = q[h.y];
    if (!x) continue;
    const now = usd(x.price * h.qty, x.cur);
    const b = week ? x.base : x.prev;
    if (now != null) put(h, now, b ? usd(b * h.qty, x.cur) : null, x.t);
  }
  // tartalék, ha a Yahoo nem adott árat: a prices.json utolsó ára (dollárban)
  for (const h of pf) {
    if (h.type === "crypto" || out.has(h)) continue;
    const x = P[String(h.symbol).toUpperCase()];
    if (x && typeof x.price === "number" && (!h.own || (x.listing || usTicker(h)) === h.y)) put(h, x.price * h.qty, !week && typeof x.prevClose === "number" && x.prevClose ? x.prevClose * h.qty : null, x.t);
  }
  // végső tartalék részvénynél: Finnhub (dollár), mint az oldalon
  await Promise.all(pf.filter((h) => !out.has(h) && h.type !== "crypto" && (!h.own || h.y === usTicker(h)) && SYMBOL_RE.test(String(h.symbol).toUpperCase())).map(async (h) => {
    try { const f = await quote(String(h.symbol).toUpperCase(), env); if (f) put(h, f.price * h.qty, week ? null : f.prevClose ? f.prevClose * h.qty : null, f.t); } catch { /* kimarad */ }
  }));
  // Az oldal/app saját ára (srv.px) csak tartalék: ha a szervernek nincs ára (legfeljebb 3 napos), vagy ha a papírt csak
  // a jelölése alapján találtuk meg, az ára 15%-nál jobban eltér, és az oldalé 3 óránál nem régebbi (valószínűleg másik,
  // azonos jelölésű papírt találtunk). Az oldalon kiválasztott papírnál a friss szerverár számít, nagy mozgásnál is
  const age = px && px.p ? Date.now() - (px.t || 0) : Infinity, pp = age < 3 * 86400000 ? px.p : {};
  const sure = (h) => h.type === "crypto" ? !!h.cg : !!(h.own || (P[String(h.symbol).toUpperCase()] || {}).listing);
  for (const h of pf) {
    const a = pp[h.type + ":" + h.symbol];
    if (!a || !(a[0] > 0)) continue;
    const o = out.get(h), page = a[0] * h.qty;
    if (o && (sure(h) || age > 3 * 3600000 || Math.abs(o.now / page - 1) <= 0.15)) continue;
    const ch = a[1];
    put(h, page, !week && ch != null ? page / (1 + ch / 100) : null, a[2]);
    out.get(h).src = "app";
  }
  const rows = pf.filter((h) => out.has(h)).map((h) => { const o = out.get(h); return { sym: h.symbol, now: o.now, base: o.base, ch: o.base ? (o.now / o.base - 1) * 100 : null, idle: !!o.idle, src: o.src || "szerver" }; });
  return { rows, missing: pf.filter((h) => !out.has(h)).map((h) => h.symbol) };
}

// A frissítési lánc ütemezése (budapesti idő). Eddig: a Claude-frissítés :57-kor, a feltöltés :22-kor, háromóránként.
// 2026-10-29-től kétóránként, egész órára kész: frissítés 5:30, 7:30 … 21:30, feltöltés 20 perccel utána.
const RUNS_OLD = [[5, 57], [8, 57], [11, 57], [14, 57], [17, 57], [20, 57], [23, 57]];
const RUNS_NEW = [[5, 30], [7, 30], [9, 30], [11, 30], [13, 30], [15, 30], [17, 30], [19, 30], [21, 30]];
// 2026-10-30-tól óránként: a reggeli fő frissítés 7:30-kor (8:00-ra kint), utána 8:30 … 21:30
const RUNS_V3 = Array.from({ length: 15 }, (_, i) => [7 + i, 30]);
// hétvégén (szombat, vasárnap) háromóránként: 8, 11, 14, 17, 20 és 22 órára kész
const RUNS_WE = [[7, 30], [10, 30], [13, 30], [16, 30], [19, 30], [21, 30]];
const isWeekend = (date) => [0, 6].includes(new Date(date + "T12:00:00Z").getUTCDay());
const runsOn = (date) => date >= "2026-10-30" ? (isWeekend(date) ? RUNS_WE : RUNS_V3) : date >= "2026-10-29" ? RUNS_NEW : RUNS_OLD;
function budapestOffsetMs(now) {
  const b = budapest(new Date(now));
  const [y, m, d] = b.date.split("-").map(Number);
  const asUtc = Date.UTC(y, m - 1, d, b.hour, b.minute);
  return Math.round((asUtc - now) / 900000) * 900000; // az időzóna-eltolás negyedórák többszöröse
}
// Elakadt-e a frissítés: a legutóbbi esedékes feltöltés (+45 perc türelem) óta nem jött új data.json,
// vagy két egymás utáni Claude-frissítés sem írt bele
function staleOf(data, now = Date.now()) {
  const off = budapestOffsetMs(now);
  const slots = [];
  for (let dd = -2; dd <= 0; dd++) {
    const b = budapest(new Date(now + dd * 86400000));
    const [y, m, d] = b.date.split("-").map(Number);
    for (const [h, mi] of runsOn(b.date)) slots.push(Date.UTC(y, m - 1, d, h, mi) - off);
  }
  slots.sort((a, b) => a - b);
  const due = slots.filter((x) => x + 25 * 60000 + 45 * 60000 <= now);
  if (due.length < 2) return { stale: false };
  const run = due[due.length - 1], prevRun = due[due.length - 2];
  const built = Date.parse(data.builtAt || "") || 0;
  const d0 = (data.digests || [])[0] || {};
  const upd = Math.max(Date.parse(d0.updatedAt || "") || 0, Date.parse(d0.generatedAt || "") || 0);
  if (built && built < run + 15 * 60000) return { stale: true, kind: "upload", since: built, slot: run };
  if (upd && upd < prevRun - 10 * 60000) return { stale: true, kind: "content", since: upd, slot: run };
  return { stale: false, slot: run };
}
const hhmm = (ms) => new Date(ms).toLocaleString("hu-HU", { timeZone: "Europe/Budapest", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const hashStr = (str) => { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };

// Egy riasztás kiértékelése (a böngészőben ugyanez a logika fut). st: a riasztás szerveroldali állapota.
// Visszaad: null (nem szól) vagy a szöveg, ami az árhoz hozzáfűzendő.
function evalAlert(a, x, st, now) {
  const ch = x.prev ? (x.price / x.prev - 1) * 100 : null;
  const p = x.price;
  if (a.type === "pct") {
    const base = st.base ?? a.base;
    if (!base) { st.base = p; return null; }
    const d = (p / base - 1) * 100;
    if (Math.abs(d) < a.value) return null;
    st.base = p;
    return (d > 0 ? " ↑ " : " ↓ ") + pct(d) + " a " + fpx(base) + " szinthez képest";
  }
  if (a.type === "trail") {
    if (st.done) return null;
    st.peak = Math.max(st.peak ?? a.base ?? p, p);
    if (p > st.peak * (1 - a.value / 100)) return null;
    st.done = true;
    return " ↓ a csúcstól (" + fpx(st.peak) + ") " + pct((p / st.peak - 1) * 100);
  }
  if (a.type === "hl52") {
    // A Yahoo 52 hetes értékében a mai csúcs és mélypont már benne van, ezért a legutóbb látott szinthez mérünk,
    // és csak utána vesszük át az újat
    // (ha az előző záróár a sávon kívül esik, a Yahoo sávja hibás, pl. csak a mai napot fedi: ilyenkor csak az ár számít)
    const ok = x.hi52 != null && x.lo52 != null && (x.prev == null || (x.prev <= x.hi52 && x.prev >= x.lo52));
    const day = budapest(new Date(now)).date, hi = ok ? Math.max(p, x.hi52) : p, lo = ok ? Math.min(p, x.lo52) : p;
    const hi0 = st.hi ?? a.hi ?? hi, lo0 = st.lo ?? a.lo ?? lo;
    // szűkebb sávra csak apránként állunk át (ahogy a régi szélsőérték kiesik az 52 hétből), nagy ugrásnál az adat gyanús
    st.hi = ok && hi > hi0 * 0.95 ? hi : Math.max(hi, hi0);
    st.lo = ok && lo < lo0 * 1.05 ? lo : Math.min(lo, lo0);
    if (hi > hi0 && st.hiDay !== day) { st.hiDay = day; return " ⬆ új 52 hetes csúcs (" + fpx(hi) + ")"; }
    if (lo < lo0 && st.loDay !== day) { st.loDay = day; return " ⬇ új 52 hetes mélypont (" + fpx(lo) + ")"; }
    return null;
  }
  const level = a.type === "line" ? lineAt(a.line, now / 1000) : a.value;
  const metric = a.type === "move" ? (ch == null ? null : Math.abs(ch)) : p;
  if (metric == null || level == null) return null;
  const side = metric >= level ? "hi" : "lo";
  const prev = st.side;
  if (prev === side) return null;
  st.side = side;
  if (!prev) return null;
  const hit = a.type === "above" || a.type === "move" ? side === "hi" : a.type === "below" ? side === "lo" : true;
  if (!hit || (st.last && now - st.last < 60000)) return null;
  st.last = now;
  return a.type === "move" ? "" : (side === "hi" ? " ↑ fölé ment" : " ↓ alá ment") + (a.type === "line" ? " (a vonal most " + fpx(level) + ")" : "");
}
const lineAt = (l, ts) => Array.isArray(l) && l[2] !== l[0] ? l[1] + (l[3] - l[1]) * (ts - l[0]) / (l[2] - l[0]) : null;

// ---------- Kiemelt hírek és események (Telegram) ----------
const linkOf = (it) => typeof it.url === "string" && /^https?:\/\//.test(it.url) ? it.url : null;
// Besorolás: impact az általános, impacts ([{symbol, impact}]) papíronként, ha valamelyik papírnak mást jelent a hír
const TONE = { "pozitív": "🟢", "negatív": "🔴" };
const paperImpacts = (it) => new Map((Array.isArray(it.impacts) ? it.impacts : []).filter((x) => x && x.symbol && TONE[x.impact]).map((x) => [String(x.symbol).toUpperCase(), x.impact]));
const newsSyms = (it) => [...new Set([...(it.symbols || []).map((x) => String(x).toUpperCase()), ...paperImpacts(it).keys()])];
const impactIcon = (it) => TONE[it.impact] || [...new Set(paperImpacts(it).values())].map((v) => TONE[v]).join("") || "⚪";
// Az általánostól eltérő papírok egy sorban: "🟢 XDW0 pozitív"
const impactNote = (it) => [...paperImpacts(it)].filter(([, v]) => v !== it.impact).map(([s, v]) => TONE[v] + " " + esc(s) + " " + v).join(" · ");
// A nap kiemelt hírei: amit a Claude-frissítés important: true-val jelölt (csak megerősített)
const topOf = (d) => (d && d.items || []).filter((it) => it && it.title && it.important === true && it.verified !== false);
// Ha a kiadásban nincs elég jelölt hír (pl. régi kiadás), a megerősített, nem semleges hírekből választunk kategória szerint
const CAT_RANK = ["Jegybankok", "Globális piacok", "Magyarország", "Nyersanyagok és geopolitika", "Vállalatok és technológia", "Figyelőlista", "Kripto"];
function dayTop(d, n) {
  const top = topOf(d);
  if (top.length >= 3) return top.slice(0, n);
  const rest = (d && d.items || []).filter((it) => it && it.title && !top.includes(it) && it.verified !== false && (TONE[it.impact] || paperImpacts(it).size))
    .map((it, i) => ({ it, r: (CAT_RANK.indexOf(it.category) + 1 || 9) * 1000 + i })).sort((a, b) => a.r - b.r).map((x) => x.it);
  return top.concat(rest).slice(0, n);
}
const SURPRISE = { beat: "✅ jobb a vártnál", miss: "❌ elmarad a várttól", inline: "≈ a várakozásnak megfelelő", mixed: "↔ vegyes" };
const evId = (e) => String(e.id || (e.date + "|" + e.event));
// Egy megjelent esemény (tényadat, kamatdöntés, gyorsjelentés) egy sorban
const evResult = (e) => esc(e.event || "") + ": <b>" + esc(e.actual) + "</b>" + (e.forecast ? " (várt: " + esc(e.forecast) + ")" : "") + (SURPRISE[e.surprise] ? " " + SURPRISE[e.surprise] : "");
// A Telegram legfeljebb 4096 karaktert enged: a hosszú listákból a végéről hagyunk el sorokat
function fitTg(lines, keepTail) {
  const out = lines.filter((x, i, a) => !(x === "" && a[i - 1] === ""));
  let text = out.join("\n");
  while (text.length > 4000 && out.length > keepTail + 2) { out.splice(out.length - keepTail - 1, 1); text = out.join("\n"); }
  return text;
}

export class Store {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.botName = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
    try {
      if (url.pathname === "/cron") { await this.cron(); return reply({ ok: true }); }
      if (url.pathname === "/dailycron") { await this.dailyCron(); return reply({ ok: true }); }
      if (url.pathname === "/newscron") { await this.newsCron(); return reply({ ok: true }); }
      if (url.pathname === "/followed") return reply(await this.followed());
      if (url.pathname === "/feedmeta") return reply((await this.state.storage.get("feed:meta")) || {});
      if (url.pathname === "/yahoo_news.json" || url.pathname === "/investing_news.json") {
        const f = await this.feedGet(url.pathname.slice(1, -"_news.json".length));
        return f ? reply(f) : reply({ error: "még nincs adat" }, 404);
      }
      if (url.pathname === "/tg") { await this.telegram(JSON.parse(await request.text() || "{}")); return reply({ ok: true }); }
      const id = request.method === "POST" ? null : url.searchParams.get("id");
      if (url.pathname === "/sync" && request.method === "GET") {
        if (!SYNC_ID_RE.test(id || "")) return reply({ error: "hibás kód" }, 400);
        return reply({ keys: await this.keys(id) });
      }
      if (url.pathname === "/sync" && request.method === "POST") {
        const body = JSON.parse(await request.text() || "{}");
        if (!SYNC_ID_RE.test(body.id || "")) return reply({ error: "hibás kód" }, 400);
        return reply({ keys: await this.merge(body.id, body.keys || {}) });
      }
      if (url.pathname === "/publish" && request.method === "POST") return reply(await this.publish(request), 200);
      if (url.pathname === "/datameta") return reply((await this.state.storage.get("pub:meta")) || {});
      if (url.pathname === "/data") {
        const t = await this.pubText();
        return t ? new Response(t, { headers: { "content-type": "application/json; charset=utf-8" } }) : reply({ error: "nincs adat" }, 404);
      }
      if (url.pathname === "/widget") {
        if (!SYNC_ID_RE.test(id || "")) return reply({ error: "hibás kód" }, 400);
        return reply(await this.widget(id));
      }
      if (url.pathname === "/tginfo") {
        if (!SYNC_ID_RE.test(id || "")) return reply({ error: "hibás kód" }, 400);
        return reply({ enabled: !!this.env.TELEGRAM_BOT_TOKEN, bot: await this.bot(), linked: !!(await this.state.storage.get("chat:" + id)) });
      }
      if (url.pathname === "/tgtest" && request.method === "POST") {
        const body = JSON.parse(await request.text() || "{}");
        if (!SYNC_ID_RE.test(body.id || "")) return reply({ error: "hibás kód" }, 400);
        const chat = await this.state.storage.get("chat:" + body.id);
        if (!chat) return reply({ ok: false, error: "nincs összekapcsolva" });
        const last = (await this.state.storage.get("tgtest:" + body.id)) || 0;
        if (Date.now() - last < 30000) return reply({ ok: false, error: "várj fél percet" });
        await this.state.storage.put("tgtest:" + body.id, Date.now());
        if (body.what === "summary") return reply({ ok: await this.summary(body.id, chat, true) });
        if (body.what === "weekly") return reply({ ok: await this.weekly(body.id, chat) });
        if (body.what === "recap") return reply({ ok: await this.recap(body.id, chat) });
        return reply({ ok: await tgSend(this.env, chat, "✅ <b>TőzsdeRadar</b>: a Telegram-értesítések működnek.") });
      }
      return reply({ error: "ismeretlen" }, 404);
    } catch (e) {
      return reply({ error: String(e && e.message || e) }, 500);
    }
  }

  // ---- Közzétett napi kiadás: gzip-pel tömörítve, 120 KB-os darabokban a Durable Object tárolójában ----
  async publish(request) {
    const key = request.headers.get("x-publish-key") || "";
    if (await sha256(key) !== PUBLISH_KEY_SHA256) return { ok: false, error: "tiltott" };
    const text = await request.text();
    let j;
    try { j = JSON.parse(text); } catch { return { ok: false, error: "nem JSON" }; }
    if (!j || !Array.isArray(j.digests) || !j.builtAt) return { ok: false, error: "hiányos adat" };
    const old = (await this.state.storage.get("pub:meta")) || {};
    if (old.builtAt && Date.parse(old.builtAt) >= Date.parse(j.builtAt)) return { ok: true, unchanged: true, builtAt: old.builtAt };
    const gz = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    const CH = 120000, puts = {};
    const n = Math.ceil(gz.length / CH);
    for (let i = 0; i < n; i++) puts["pub:" + i] = gz.slice(i * CH, (i + 1) * CH).buffer;
    const meta = { builtAt: j.builtAt, n, size: text.length, gz: gz.length, at: new Date().toISOString(), digests: j.digests.length };
    puts["pub:meta"] = meta;
    await this.state.storage.put(puts);
    this.pubCache = { builtAt: j.builtAt, text, data: j };
    return { ok: true, ...meta };
  }

  async pubText() {
    const meta = await this.state.storage.get("pub:meta");
    if (!meta || !meta.n) return null;
    if (this.pubCache && this.pubCache.builtAt === meta.builtAt) return this.pubCache.text;
    const keys = Array.from({ length: meta.n }, (_, i) => "pub:" + i);
    const m = await this.state.storage.get(keys);
    const parts = keys.map((k) => new Uint8Array(m.get(k)));
    const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
    const text = await new Response(new Blob([all]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    this.pubCache = { builtAt: meta.builtAt, text, data: null };
    return text;
  }

  // ---- Hírfolyamok (Yahoo Finance, Investing.com): gzip-pel tömörítve a tárolóban ----
  async feedGet(name) {
    const v = await this.state.storage.get("feed:" + name);
    if (!v) return null;
    try { return JSON.parse(await new Response(new Blob([v]).stream().pipeThrough(new DecompressionStream("gzip"))).text()); } catch { return null; }
  }
  async feedPut(name, obj) {
    for (;;) {
      const gz = await new Response(new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
      // egy tárolt érték legfeljebb ~128 KB lehet: ha nem fér el, a legrégebbi hírek maradnak ki
      if (gz.byteLength <= 120000 || obj.items.length <= 20) { await this.state.storage.put("feed:" + name, gz); return; }
      obj = { ...obj, items: obj.items.slice(0, Math.floor(obj.items.length * 0.8)) };
    }
  }
  // A követett papírok: a tulajdonos figyelőlistája, ahogy az oldalon látja (a szinkronnal kerül ide), különben az oldal
  // alaplistája. Tulajdonos: a legrégebben összekapcsolt Telegram. A szövegek tisztítva, mert a hírfrissítők olvassák
  async followed() {
    const text = (v, n) => String(v || "").replace(/[^\p{L}\p{N} &().,:;'’/+%-]/gu, "").trim().slice(0, n);
    const clean = (list) => (Array.isArray(list) ? list : []).filter((w) => w && /^[A-Z0-9.-]{1,15}$/.test(String(w.symbol || "").toUpperCase())).slice(0, 80).map((w) => {
      const symbol = String(w.symbol).toUpperCase(), y = /^[A-Z0-9.-]{1,20}$/.test(w.y || "") ? w.y : null;
      return { symbol, name: text(w.name, 70) || symbol, type: text(w.type, 40), ...(y && y !== symbol ? { y } : {}), ...(Date.now() - (w.at || 0) < 86400000 ? { new: true } : {}) };
    });
    for (const id of await this.linked()) {
      const own = await this.state.storage.get("k:" + id + ":mywl"), items = clean(own && own.v);
      if (items.length) return { source: "saját figyelőlista", items };
    }
    return { source: "alaplista", items: clean(((await this.siteData()) || {}).watchlist) };
  }
  // 15 percenként (:11, :26, :41, :56), hogy a :30-as Claude-frissítések friss hírfolyamot kapjanak; kimaradás után azonnal
  async newsCron() {
    const st = (await this.state.storage.get("feed:meta")) || {};
    const now = Date.now();
    if (st.at && now - st.at < 5 * 60000) return;
    if (st.at && budapest().minute % 15 !== 11 && now - st.at < 20 * 60000) return;
    await this.state.storage.put("feed:meta", { ...st, at: now });
    // a figyelőlista Yahoo-jelöléssel: kriptónál -USD, európai ETF-nél a tőzsdei jelölés (prices.json)
    let watch = [], P = {};
    try { watch = (await this.followed()).items; } catch { watch = []; }
    try { const r = await fetch(SITE + "prices.json?t=" + now); P = r.ok ? (await r.json()).quotes || {} : {}; } catch { P = {}; }
    const syms = new Map();
    for (const w of watch) {
      const sym = w.symbol;
      if (w.type.toLowerCase().startsWith("kripto")) syms.set(sym + "-USD", sym);
      else if (w.y) syms.set(w.y, sym);
      else if (P[sym] && P[sym].listing) syms.set(P[sym].listing, sym);
      else syms.set(sym.replace(/\./g, "-"), sym);
    }
    const hl = (s) => "https://feeds.finance.yahoo.com/rss/2.0/headline?" + new URLSearchParams({ s, region: "US", lang: "en-US" });
    // az általános hírindex a Cloudflare felől 404-et ad a robot-azonosítóra, ezért ezt böngészőként kérjük
    const list = [["https://finance.yahoo.com/news/rssindex", null, FEED_BROWSER], [hl("^GSPC,^IXIC,^DJI,GC=F,CL=F,EURUSD=X"), null]];
    const keys = [...syms.keys()];
    for (let i = 0; i < keys.length; i += 8) { const c = keys.slice(i, i + 8); list.push([hl(c.join(",")), c.map((k) => syms.get(k))]); }
    // A GitHubon futó régi letöltő (tools/fetch_news.py) fájlja: első futáskor ebből indulunk (48 órás előzmény),
    // a Yahoo-nál pedig minden futáskor beolvassuk, mert az a Yahoo általános hírindexét is hozza, ha innen nem érhető el
    const seed = async (name) => { try { const r = await fetch("https://raw.githubusercontent.com/Adammagyar00/tozsderadar/main/" + name + "_news.json"); return r.ok ? await r.json() : null; } catch { return null; } };
    const iso = isoSec(now), same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
    const storedY = await this.feedGet("yahoo"), ghY = await seed("yahoo");
    const oldY = storedY || ghY || {};
    const y = await collectFeeds(mergeFeedItems(storedY && storedY.items, ghY && ghY.items), list, FEED_UA);
    if (y.ok) await this.feedPut("yahoo", { source: "Yahoo Finance RSS", updatedAt: same(oldY.items, y.keep) && oldY.updatedAt || iso, fetchedAt: iso, items: y.keep });
    // Investing.com: ami a Yahoo-hírek között már megvan (ugyanaz a link vagy szinte azonos cím), az kimarad
    const ykeep = y.ok ? y.keep : oldY.items || [];
    const oldI = (await this.feedGet("investing")) || (await seed("investing")) || {};
    const inv = await collectFeeds(oldI.items, INVESTING_FEEDS.map((u) => [u, null]), FEED_BROWSER);
    if (inv.ok) {
      const ylinks = new Set(ykeep.map((x) => x.link)), yw = ykeep.map((x) => feedWords(x.title));
      const keep = inv.keep.filter((x) => { const w = feedWords(x.title); return !ylinks.has(x.link) && !FEED_NOISE.test(x.title) && !yw.some((v) => sameStory(w, v)); });
      await this.feedPut("investing", { source: "Investing.com RSS", updatedAt: same(oldI.items, keep) && oldI.updatedAt || iso, fetchedAt: iso, items: keep });
    }
    const short = (u) => u.replace(/^https:\/\/(www\.)?/, "").replace(/\?s=([^&]*).*/, (m, s) => "?s=" + decodeURIComponent(s).slice(0, 24));
    await this.state.storage.put("feed:meta", { at: now, last: { at: iso, yahooFeeds: y.ok + "/" + list.length, yahooItems: ykeep.length, investingFeeds: inv.ok + "/" + INVESTING_FEEDS.length,
      detail: [...list.map(([u], i) => short(u) + ": " + y.log[i]), ...INVESTING_FEEDS.map((u, i) => short(u) + ": " + inv.log[i])] } });
  }

  // A napi kiadás: a közzétett (frissebb) példány, ha van, különben a GitHubos data.json
  async siteData() {
    try {
      const t = await this.pubText();
      if (t) {
        if (!this.pubCache.data) this.pubCache.data = JSON.parse(t);
        const pub = this.pubCache.data;
        if (!this.ghCache || Date.now() - this.ghCache.at > 300000) {
          const r = await fetch(SITE + "data.json?t=" + Date.now()).catch(() => null);
          const g = r && r.ok ? await r.json().catch(() => null) : null;
          this.ghCache = { at: Date.now(), data: g };
        }
        const gh = this.ghCache.data;
        return gh && gh.builtAt && Date.parse(gh.builtAt) > Date.parse(pub.builtAt) ? gh : pub;
      }
    } catch { /* GitHub */ }
    const r = await fetch(SITE + "data.json?t=" + Date.now());
    return r.ok ? r.json() : {};
  }

  // Android-widget: a portfolio értéke és napi változása, valamint a figyelőlistád friss hírei.
  // 3 percig tároljuk, hogy a sok widget-frissítés ne terhelje az árforrásokat.
  async widget(id) {
    this.wcache = this.wcache || new Map();
    const hit = this.wcache.get(id);
    if (hit && Date.now() - hit.at < 180000) return hit.v;
    const k = await this.keys(id);
    const srv = (k.srv && k.srv.v) || {};
    const pf = (srv.pf || []).filter((h) => h && h.symbol && h.qty > 0).map((h) => ({ ...h }));
    const [pv, fx, data] = await Promise.all([
      pf.length ? valuePf(pf, this.env, false, srv.px) : Promise.resolve({ rows: [], missing: [] }),
      freshQuotes(["USDHUF=X", "EURUSD=X"]),
      this.siteData().catch(() => ({})),
    ]);
    const rows = pv.rows;
    const total = rows.reduce((a, r) => a + r.now, 0);
    const wb = rows.filter((r) => r.base != null);
    const base = wb.reduce((a, r) => a + r.base, 0), day = wb.reduce((a, r) => a + r.now, 0) - base;
    const cur = (k.pfcur && k.pfcur.v) || "USD";
    const usdhuf = fx["USDHUF=X"] ? fx["USDHUF=X"].price : null, eurusd = fx["EURUSD=X"] ? fx["EURUSD=X"].price : null;
    const rate = cur === "HUF" && usdhuf ? usdhuf : cur === "EUR" && eurusd ? 1 / eurusd : 1;
    const shown = rate === 1 && cur !== "USD" ? "USD" : cur;
    // hírek: a figyelőlista, a portfolio és a kedvencek jelöléseit érintő tételek, a legfrissebb elöl
    const syms = new Set((srv.syms || []).map((x) => String(x).toUpperCase()));
    for (const w of data.watchlist || []) syms.add(String(w.symbol).toUpperCase());
    const news = [];
    for (const d of (data.digests || []).slice(0, 3)) for (const it of d.items || []) {
      const own = paperImpacts(it), hit2 = newsSyms(it).filter((x) => syms.has(x));
      if (!it.title || !hit2.length) continue;
      // a felhasználó papírjainak besorolása; ha az egyiknek jó, a másiknak rossz, a jelölés mellett nyíl mutatja
      const tones = new Set(hit2.map((s) => own.get(s) || it.impact).filter((v) => TONE[v])), mixed = tones.size > 1;
      news.push({ title: String(it.title), impact: mixed || !tones.size ? "semleges" : [...tones][0], syms: hit2.slice(0, 3).map((s) => mixed ? s + ({ "pozitív": " ▲", "negatív": " ▼" }[own.get(s) || it.impact] || "") : s), source: it.source || "", url: typeof it.url === "string" && /^https?:\/\//.test(it.url) ? it.url : null, date: d.date || "", verified: it.verified !== false });
    }
    const v = {
      updated: Date.now(),
      currency: shown,
      portfolio: {
        count: pf.length,
        total: total * rate, totalUsd: total, totalHuf: usdhuf ? total * usdhuf : null,
        day: day * rate, dayPct: base ? day / base * 100 : null,
        // az összes tétel, a legjobban teljesítőtől a leggyengébbig (ár nélküli változás a végén)
        movers: rows.slice().sort((a, b) => (b.ch == null ? -1e9 : b.ch) - (a.ch == null ? -1e9 : a.ch)).map((r) => ({ sym: r.sym, ch: r.ch, value: r.now * rate })),
        items: rows.map((r) => ({ sym: r.sym, value: r.now * rate, src: r.src })),
        missing: pv.missing,
      },
      news: news.slice(0, 12),
      site: SITE,
    };
    this.wcache.set(id, { at: Date.now(), v });
    return v;
  }

  async bot() {
    if (this.botName || !this.env.TELEGRAM_BOT_TOKEN) return this.botName;
    try {
      const r = await fetch("https://api.telegram.org/bot" + this.env.TELEGRAM_BOT_TOKEN + "/getMe");
      const j = await r.json();
      this.botName = j && j.result && j.result.username || null;
    } catch { /* később újra */ }
    return this.botName;
  }

  async keys(id) {
    const m = await this.state.storage.list({ prefix: "k:" + id + ":" });
    const out = {};
    for (const [k, v] of m) out[k.slice(id.length + 3)] = v;
    return out;
  }

  // Kulcsonként az újabb nyer (t: a módosítás ideje a böngészőben, ms)
  async merge(id, incoming) {
    const cur = await this.keys(id);
    const puts = {};
    let n = Object.keys(cur).length;
    for (const [k, e] of Object.entries(incoming)) {
      if (!SYNC_KEY_RE.test(k) || !e || typeof e.t !== "number") continue;
      if (cur[k] && cur[k].t >= e.t) continue;
      if (!cur[k] && ++n > MAX_KEYS) break;
      const v = e.v === undefined ? null : e.v;
      if (JSON.stringify(v).length > MAX_VALUE) continue;
      cur[k] = { t: Math.min(e.t, Date.now() + 60000), v };
      puts["k:" + id + ":" + k] = cur[k];
    }
    const entries = Object.entries(puts);
    for (let i = 0; i < entries.length; i += 100) await this.state.storage.put(Object.fromEntries(entries.slice(i, i + 100)));
    return cur;
  }

  async linked() { return (await this.state.storage.get("linked")) || []; }

  // Üzenet a Telegramra. Átmeneti hibánál sorba kerül, és a percenkénti futás újra elküldi, így nem vész el
  async send(chat, text) {
    const r = await tgPost(this.env, chat, text);
    if (r !== "retry") return r === "ok";
    const box = (await this.state.storage.get("outbox")) || [];
    await this.state.storage.put("outbox", [...box, { chat, text, at: Date.now() }].slice(0, 60));
    return true;
  }
  async flushOutbox() {
    const box = (await this.state.storage.get("outbox")) || [];
    if (!box.length || this.flushing) return;
    this.flushing = true;
    let n = 0;
    try {
      for (const m of box.slice(0, 15)) {
        const age = Date.now() - m.at;
        if (age < 12 * 3600000 && await tgPost(this.env, m.chat, (age > 5 * 60000 ? "⏱ <i>Késve, eredetileg " + hhmm(m.at) + "</i>\n" : "") + m.text) === "retry") break;
        n++;
      }
      // közben új üzenet is kerülhetett a sor végére
      if (n) await this.state.storage.put("outbox", ((await this.state.storage.get("outbox")) || []).slice(n));
    } finally { this.flushing = false; }
  }

  async telegram(upd) {
    const m = upd && (upd.message || upd.edited_message);
    if (!m || !m.chat || typeof m.text !== "string") return;
    const chat = m.chat.id, text = m.text.trim();
    const [cmd, arg] = text.split(/\s+/);
    if (cmd === "/start" && arg && SYNC_ID_RE.test(arg)) {
      const old = await this.state.storage.get("chatOf:" + chat);
      const list = (await this.linked()).filter((x) => x !== old);
      list.push(arg);
      await this.state.storage.put({ ["chat:" + arg]: chat, ["chatOf:" + chat]: arg, linked: [...new Set(list)] });
      if (old && old !== arg) await this.state.storage.delete("chat:" + old);
      await tgSend(this.env, chat, "✅ <b>Összekapcsolva a TőzsdeRadarral.</b>\nIde érkeznek a riasztásaid (percenkénti ellenőrzéssel, akkor is, ha az oldal nincs megnyitva), a nap kiemelt hírei és a megjelent fontos adatok, este 10-kor pedig az összefoglaló a nap legfontosabb híreivel és eseményeivel.\n\nParancsok: /riasztasok · /osszegzes · /heti · /elozetes · /stop");
      return;
    }
    const id = await this.state.storage.get("chatOf:" + chat);
    if (!id) { await tgSend(this.env, chat, "Ez a bot a TőzsdeRadar értesítéseit küldi. Az összekapcsoláshoz nyisd meg az oldalon a fent lévő ⚙ <b>Beállítások</b> gombot, és kattints a „Telegram összekapcsolása” gombra.\n" + SITE + "#beallitasok"); return; }
    if (cmd === "/stop") {
      await this.state.storage.delete(["chat:" + id, "chatOf:" + chat]);
      await this.state.storage.put("linked", (await this.linked()).filter((x) => x !== id));
      await tgSend(this.env, chat, "Leválasztva: több értesítés nem jön. Újra az oldalon a ⚙ Beállításoknál kapcsolhatod össze.");
      return;
    }
    if (cmd === "/osszegzes" || cmd === "/summary") { await this.summary(id, chat, true); return; }
    if (cmd === "/heti") { await this.weekly(id, chat); return; }
    if (cmd === "/elozetes" || cmd === "/attekintes") { await this.recap(id, chat); return; }
    if (cmd === "/riasztasok") {
      const k = await this.keys(id);
      const al = ((k.alerts && k.alerts.v) || []).filter((a) => a && a.y);
      await tgSend(this.env, chat, al.length ? "<b>Riasztásaid</b>\n" + al.map((a) => (a.off ? "🔕 " : "🔔 ") + esc(a.label || a.y) + ": " + esc(alertText(a))).join("\n") : "Nincs szinkronizált riasztásod. Az oldalon a Piacok menüben állíthatsz be.");
      return;
    }
    await tgSend(this.env, chat, "Parancsok: /riasztasok · /osszegzes · /heti · /elozetes · /stop");
  }

  async users() {
    const users = [];
    for (const id of await this.linked()) {
      const chat = await this.state.storage.get("chat:" + id);
      if (!chat) continue;
      const k = await this.keys(id);
      users.push({ id, chat, alerts: ((k.alerts && k.alerts.v) || []).filter((a) => a && a.y && !a.off), srv: (k.srv && k.srv.v) || {} });
    }
    return users;
  }

  // Riasztások: percenként egyszer kérjük le az érintett árakat
  async cron() {
    await this.flushOutbox();
    const users = await this.users();
    if (!users.length) return;
    const q = await freshQuotes(users.flatMap((u) => u.alerts.map((a) => a.y)));
    const now = Date.now();
    for (const u of users) {
      if (!u.alerts.length) continue;
      const st = (await this.state.storage.get("st:" + u.id)) || {};
      let changed = false;
      for (const a of u.alerts) {
        const x = q[a.y];
        if (!x) continue;
        // ha a riasztást átállították vagy visszakapcsolták (új kiinduló ár), a régi állapota nem érvényes
        const cfg = [a.type, a.value, a.base ?? ""].join("|"), old = st[a.id] || {}, s = old.cfg && old.cfg !== cfg ? { cfg } : { ...old, cfg };
        const before = JSON.stringify(old);
        const dir = evalAlert(a, x, s, now);
        st[a.id] = s;
        if (JSON.stringify(s) !== before) changed = true;
        if (dir == null) continue;
        const ch = x.prev ? (x.price / x.prev - 1) * 100 : null;
        await this.send(u.chat, "🔔 <b>" + esc(a.label || a.y) + "</b>: " + esc(alertText(a)) + esc(dir) + "\nMost: <b>" + fpx(x.price) + " " + esc(x.cur || "") + "</b>" + (ch != null ? " (" + pct(ch) + " ma)" : "") + (a.type === "trail" ? "\nA követő stop teljesült; ez a riasztás többet nem szól." : ""));
      }
      // a törölt riasztások állapotát kidobjuk
      for (const k of Object.keys(st)) if (!u.alerts.some((a) => a.id === k)) { delete st[k]; changed = true; }
      if (changed) await this.state.storage.put("st:" + u.id, st);
    }
  }

  // Összefoglalók, hírértesítések és az elakadás figyelése
  async dailyCron() {
    const users = await this.users();
    if (!users.length) return;
    const b = budapest();
    // Esti összefoglaló 22:00-kor (az utolsó, 21:50-es feltöltés után), heti összefoglaló vasárnap 20:00-kor, reggeli eseménylista 7:30-kor (budapesti idő)
    // Naponta egyszer. Csak akkor jegyezzük fel, ha lefutott: hiba után a következő percben újra próbáljuk (az időablakon belül)
    this.running = this.running || new Set();
    const once = async (u, key, fn) => {
      const k = key + ":" + u.id;
      if (this.running.has(k)) return;
      this.running.add(k);
      try { if ((await this.state.storage.get(k)) !== b.date) { await fn(); await this.state.storage.put(k, b.date); } }
      catch (e) { console.log(k + ": " + (e && e.message || e)); }
      finally { this.running.delete(k); }
    };
    const dow = new Date(Date.UTC(...b.date.split("-").map((v, i) => i === 1 ? v - 1 : +v))).getUTCDay();
    for (const u of users) {
      if (b.hour === 22 && b.minute < 10 && u.srv.summary !== false) await once(u, "sum", () => this.summary(u.id, u.chat, false));
      if (dow === 0 && b.hour === 20 && b.minute < 10 && u.srv.weekly !== false) await once(u, "week", () => this.weekly(u.id, u.chat));
      if (dow === 1 && b.hour === 7 && b.minute < 10 && u.srv.recap !== false) await once(u, "recap", () => this.recap(u.id, u.chat));
    }
    // A napi kiadás (data.json): 5 percenként hírek, reggel események, 10 percenként a frissítés ellenőrzése
    if (b.minute % 5 !== 0) return;
    let data = null;
    try { data = await this.siteData(); if (!data || !data.digests) data = null; } catch { data = null; }
    if (!data) return;
    for (const u of users) {
      if (u.srv.top !== false) await this.topAlerts(u, data);
      if (u.srv.results !== false) await this.resultAlerts(u, data);
      if (u.srv.news !== false) await this.newsAlerts(u, data);
      if (b.hour === 7 && b.minute >= 30 && b.minute < 40 && u.srv.events !== false) await once(u, "ev", () => this.events(u, data));
    }
    if (b.minute % 10 === 0) await this.staleCheck(users, data);
  }

  // A felhasználó eszközeinek jelölései (hírekhez, eseményekhez): portfolio, kedvencek, figyelőlista
  symsOf(u, data) {
    const s = new Set((u.srv.syms || []).map((x) => String(x).toUpperCase()));
    for (const w of data.watchlist || []) s.add(String(w.symbol).toUpperCase());
    return s;
  }

  async newsAlerts(u, data) {
    const syms = this.symsOf(u, data);
    const key = "news:" + u.id;
    const sent = (await this.state.storage.get(key)) || null;
    const items = [];
    for (const d of (data.digests || []).slice(0, 2)) for (const it of d.items || []) {
      if (!it.title) continue;
      // a saját papír besorolása számít: drágább olaj általában rossz, de az energia-ETF-nek jó
      const own = paperImpacts(it), by = { "pozitív": [], "negatív": [] };
      for (const s of newsSyms(it)) { const v = own.get(s) || it.impact; if (syms.has(s) && by[v]) by[v].push(s); }
      if (by["pozitív"].length || by["negatív"].length) items.push({ it, by, h: hashStr(it.title) });
    }
    // első alkalommal csak megjegyezzük a meglévőket, hogy ne zúdítsunk régi híreket
    if (!sent) { await this.state.storage.put(key, items.map((x) => x.h)); return; }
    const fresh = items.filter((x) => !sent.includes(x.h)).slice(0, 5);
    if (!fresh.length) return;
    for (const { it, by } of fresh) {
      const head = Object.entries(by).filter(([, l]) => l.length).map(([v, l]) => TONE[v] + " <b>" + esc(l.join(", ")) + "</b> · " + v).join("\n");
      const u2 = typeof it.url === "string" && /^https?:\/\//.test(it.url) ? it.url : null;
      await this.send(u.chat, head + "\n<b>" + esc(it.title) + "</b>\n" + esc(String(it.summary || "").slice(0, 300)) + "\n" + (u2 ? "<a href=\"" + esc(u2) + "\">" + esc(it.source || "Forrás") + "</a>" : esc(it.source || "")) + " · " + (it.verified === false ? "nem megerősített" : "✓ megerősített"));
    }
    await this.state.storage.put(key, [...sent, ...fresh.map((x) => x.h)].slice(-400));
  }

  // Kiemelt hírek: a mai kiadás important: true hírei, amint a feltöltés kiviszi őket.
  // Egy új hír részletesen jön, több egyszerre egy üzenetben (pl. a reggeli kiadás után).
  async topAlerts(u, data) {
    const d0 = (data.digests || [])[0];
    if (!d0 || d0.date !== budapest().date) return;
    const key = "top:" + u.id;
    const sent = (await this.state.storage.get(key)) || null;
    const items = topOf(d0).map((it) => ({ it, h: hashStr(it.title) }));
    // első alkalommal csak megjegyezzük a meglévőket
    if (!sent) { await this.state.storage.put(key, items.map((x) => x.h)); return; }
    const fresh = items.filter((x) => !sent.includes(x.h)).slice(0, 8);
    if (!fresh.length) return;
    const src = (it) => { const l = linkOf(it); return (l ? "<a href=\"" + esc(l) + "\">" + esc(it.source || "Forrás") + "</a>" : esc(it.source || "")); };
    let text;
    if (fresh.length === 1) {
      const it = fresh[0].it;
      text = "⭐ <b>Kiemelt hír</b>" + (it.category ? " · " + esc(it.category) : "") + "\n" + impactIcon(it) + " <b>" + esc(it.title) + "</b>\n" + esc(String(it.summary || "").slice(0, 400)) + "\n" + (impactNote(it) ? impactNote(it) + "\n" : "") + src(it) + " · ✓ megerősített";
    } else {
      text = fitTg(["⭐ <b>Kiemelt hírek</b> (" + fresh.length + ")", ...fresh.flatMap(({ it }) => ["", impactIcon(it) + " <b>" + esc(it.title) + "</b>" + (impactNote(it) ? " · " + impactNote(it) : ""), esc(String(it.summary || "").slice(0, 220)) + " " + src(it)])], 0);
    }
    await this.send(u.chat, text);
    await this.state.storage.put(key, [...sent, ...fresh.map((x) => x.h)].slice(-300));
    // a tételeket érintő hírértesítés ne küldje el még egyszer ugyanezt
    const nk = "news:" + u.id, ns = await this.state.storage.get(nk);
    if (ns) await this.state.storage.put(nk, [...ns, ...fresh.map((x) => x.h)].slice(-400));
  }

  // Megjelent fontos adatok: kiemelt (3-as fontosságú) vagy a tételeket érintő naptáresemény, amint kitöltődik a tényadata
  async resultAlerts(u, data) {
    const syms = this.symsOf(u, data);
    const days = [budapest().date, budapest(new Date(Date.now() - 86400000)).date];
    const ev = (data.calendar || []).filter((e) => days.includes(e.date) && e.actual && String(e.actual).trim() && ((e.importance || 1) >= 3 || (e.symbols || []).some((x) => syms.has(String(x).toUpperCase()))))
      .sort((a, b) => (a.date + (a.time || "99")).localeCompare(b.date + (b.time || "99")));
    const key = "res:" + u.id;
    const sent = (await this.state.storage.get(key)) || null;
    if (!sent) { await this.state.storage.put(key, ev.map(evId)); return; }
    const fresh = ev.filter((e) => !sent.includes(evId(e))).slice(0, 8);
    if (!fresh.length) return;
    const one = (e) => (e.country ? esc(e.country) + " — " : "") + evResult(e) + (e.previous ? "\nElőző: " + esc(e.previous) : "") + (e.surpriseNote ? "\n" + esc(e.surpriseNote) : "");
    const text = fresh.length === 1
      ? "📊 <b>Megjelent</b>" + (fresh[0].type ? " · " + esc(fresh[0].type) : "") + "\n" + one(fresh[0])
      : fitTg(["📊 <b>Megjelent fontos adatok</b>", ...fresh.map((e) => "• " + (e.country ? esc(e.country) + " — " : "") + evResult(e))], 0);
    await this.send(u.chat, text + "\n<a href=\"" + SITE + "#naptar\">Naptár</a>");
    await this.state.storage.put(key, [...sent, ...fresh.map(evId)].slice(-300));
  }

  async events(u, data) {
    const syms = this.symsOf(u, data);
    const today = budapest().date;
    const ev = (data.calendar || []).filter((e) => e.date === today && ((e.importance || 1) >= 3 || (e.symbols || []).some((x) => syms.has(String(x).toUpperCase()))))
      .sort((a, b) => String(a.time || "99").localeCompare(String(b.time || "99")));
    if (!ev.length) return;
    await this.send(u.chat, "📅 <b>Mai fontos események</b>\n" + ev.slice(0, 10).map((e) => "• " + (e.time || "egész nap") + " " + esc(e.country || "") + " — " + esc(e.event || "") + ((e.symbols || []).length ? " (" + esc(e.symbols.join(", ")) + ")" : "") + (e.forecast ? " · várható: " + esc(e.forecast) : "")).join("\n"));
  }

  async staleCheck(users, data) {
    const st = staleOf(data);
    const sent = await this.state.storage.get("staleSent");
    const to = users.filter((u) => u.srv.stale !== false);
    if (st.stale && sent !== st.slot) {
      await this.state.storage.put("staleSent", st.slot);
      const msg = "⚠️ <b>Elakadt a TőzsdeRadar frissítése.</b>\n" + (st.kind === "upload" ? "Elmaradt az adatfeltöltés (esedékes volt: " + hhmm(st.slot + 25 * 60000) + "). Legutóbbi feltöltés: " + hhmm(st.since) + "." : "Két egymás utáni frissítés sem hozott új hírt (utolsó: " + hhmm(st.since) + ").") + "\nSzólj Claude-nak a beszélgetésben, hogy nézze meg.";
      for (const u of to) await this.send(u.chat, msg);
    } else if (!st.stale && sent) {
      await this.state.storage.delete("staleSent");
      for (const u of to) await this.send(u.chat, "✅ A TőzsdeRadar frissítése újra rendben fut.");
    }
  }

  // Hétfő reggeli heti előzetes: a hét várható eseményei napokra bontva (a naptárból), és mire lehet számítani
  async recap(id, chat) {
    let j = {};
    try { j = await this.siteData(); } catch { j = {}; }
    const k = await this.keys(id);
    const srv = (k.srv && k.srv.v) || {};
    const mine = new Set((srv.syms || []).map((x) => String(x).toUpperCase()));
    for (const w of j.watchlist || []) mine.add(String(w.symbol).toUpperCase());
    const BIG = new Set(["NVDA", "MSFT", "AAPL", "GOOGL", "AMZN", "META", "TSLA"]);
    const day = (n) => budapest(new Date(Date.now() + n * 86400000)).date;
    const from = day(0), to = day(6);
    const dl = (iso) => iso.slice(5).replace("-", ".") + ".";
    const HU_DAY = ["vasárnap", "hétfő", "kedd", "szerda", "csütörtök", "péntek", "szombat"];
    const wd = (iso) => HU_DAY[new Date(iso + "T12:00:00Z").getUTCDay()];
    const isMine = (e) => (e.symbols || []).some((x) => mine.has(String(x).toUpperCase()));
    const ev = (j.calendar || []).filter((e) => e.date >= from && e.date <= to && ((e.importance || 1) >= 2 || isMine(e) || (e.symbols || []).some((x) => BIG.has(String(x).toUpperCase()))))
      .sort((a, b) => (a.date + (a.time || "99")).localeCompare(b.date + (b.time || "99")));
    const lines = ["📅 <b>TőzsdeRadar heti előzetes</b> · " + dl(from) + "–" + dl(to)];
    if (!ev.length) {
      lines.push("", "A naptárban még nincs kiemelt esemény erre a hétre.");
    } else {
      // Mire lehet számítani: a hét legnagyobb horderejű eseményei egy helyen
      const key = ev.filter((e) => (e.importance || 1) >= 3);
      const earn = ev.filter((e) => e.type === "Gyorsjelentés");
      const mineEv = ev.filter(isMine);
      const sum = [];
      if (key.some((e) => e.type === "Jegybank")) sum.push("jegybanki döntés: " + key.filter((e) => e.type === "Jegybank").map((e) => esc(e.event) + " (" + wd(e.date) + ")").join(", "));
      const macro = key.filter((e) => e.type !== "Jegybank" && e.type !== "Gyorsjelentés");
      if (macro.length) sum.push("kiemelt makroadat: " + macro.slice(0, 5).map((e) => esc(e.event) + " (" + wd(e.date) + ")").join(", "));
      if (earn.length) sum.push(earn.length + " gyorsjelentés" + (earn.length ? ", köztük " + earn.slice(0, 6).map((e) => esc(String(e.event || "").split(/ gyorsjelentés/i)[0] || (e.symbols || [])[0] || "")).join(", ") : ""));
      if (mineEv.length) sum.push("a tételeidet érinti: " + [...new Set(mineEv.flatMap((e) => (e.symbols || []).filter((x) => mine.has(String(x).toUpperCase()))))].map(esc).join(", "));
      if (sum.length) lines.push("", "<b>Mire lehet számítani</b>", sum.map((x) => "• " + x[0].toUpperCase() + x.slice(1)).join("\n"));
      // Napról napra
      let cur = null;
      for (const e of ev) {
        if (e.date !== cur) { cur = e.date; lines.push("", "<b>" + wd(e.date)[0].toUpperCase() + wd(e.date).slice(1) + ", " + dl(e.date) + "</b>"); }
        const mark = isMine(e) ? "⭐ " : (e.importance || 1) >= 3 ? "🔴 " : "🟠 ";
        const det = [e.forecast ? "várható: " + esc(e.forecast) : "", e.previous ? "előző: " + esc(e.previous) : ""].filter(Boolean).join(", ");
        lines.push(mark + (e.time || "egész nap") + " " + esc(e.country || "") + " — " + esc(e.event || "") + (det ? " (" + det + ")" : ""));
      }
      lines.push("", "🔴 magas fontosság · 🟠 közepes · ⭐ a portfoliódat, kedvenceidet vagy a figyelőlistát érinti. Az időpontok magyar idő szerint értendők.");
    }
    lines.push("<a href=\"" + SITE + "#naptar\">Teljes naptár</a>");
    let text = lines.join("\n");
    // a Telegram legfeljebb 4096 karaktert enged: a végéről sorokat hagyunk el
    while (text.length > 4000 && lines.length > 4) { lines.splice(lines.length - 3, 1); text = lines.join("\n"); }
    return this.send(chat, text);
  }

  // Heti összefoglaló: a portfolio heti változása, a hét legnagyobb mozgásai, a jövő hét eseményei
  async weekly(id, chat) {
    const k = await this.keys(id);
    const srv = (k.srv && k.srv.v) || {};
    const pf = (srv.pf || []).filter((h) => h && h.symbol && h.qty > 0).map((h) => ({ ...h }));
    const favs = (srv.favs || []).filter(Boolean).slice(0, 25);
    const fx = await freshQuotes(["USDHUF=X"]);
    const q = await weekQuotes(favs);
    const pv = await valuePf(pf, this.env, true, srv.px, q);
    const lines = ["📊 <b>TőzsdeRadar heti összefoglaló</b> · " + budapest().date.replace(/-/g, ".")];
    const rows = pv.rows;
    if (rows.length) {
      const now = rows.reduce((a, r) => a + r.now, 0);
      const wb = rows.filter((r) => r.base != null);
      const then = wb.reduce((a, r) => a + r.base, 0), d = wb.reduce((a, r) => a + r.now, 0) - then;
      lines.push("", "<b>Portfolio</b>: " + huNum(now, 2) + " $" + (fx["USDHUF=X"] ? " (" + huNum(Math.round(now * fx["USDHUF=X"].price), 0) + " Ft)" : ""), "A héten: " + (d >= 0 ? "+" : "−") + huNum(Math.abs(d), 2) + " $ (" + pct(then ? d / then * 100 : 0) + ")");
      lines.push(rows.filter((r) => r.ch != null).sort((a, b) => b.ch - a.ch).map((r) => (r.ch >= 0 ? "🟢 " : "🔴 ") + esc(r.sym) + " " + pct(r.ch)).join("\n"));
    }
    if (pv.missing.length) lines.push("⚠️ Ár nélkül, nincs az összegben: " + esc(pv.missing.join(", ")));
    const fv = favs.map((t) => q[t] ? { t, ch: (q[t].price / q[t].base - 1) * 100 } : null).filter(Boolean).sort((a, b) => b.ch - a.ch);
    if (fv.length >= 2) lines.push("", "<b>Kedvenceid a héten</b>", "Legjobb: " + fv.slice(0, 3).map((x) => esc(x.t) + " " + pct(x.ch)).join(", "), "Leggyengébb: " + fv.slice(-3).reverse().map((x) => esc(x.t) + " " + pct(x.ch)).join(", "));
    try {
      const j = await this.siteData();
      const from = budapest(new Date(Date.now() + 86400000)).date, to = budapest(new Date(Date.now() + 7 * 86400000)).date;
      const syms = new Set(pf.map((h) => String(h.symbol).toUpperCase()).concat((srv.syms || []).map((x) => String(x).toUpperCase())));
      const ev = (j.calendar || []).filter((e) => e.date >= from && e.date <= to && ((e.importance || 1) >= 3 || (e.symbols || []).some((x) => syms.has(String(x).toUpperCase()))))
        .sort((a, b) => (a.date + (a.time || "99")).localeCompare(b.date + (b.time || "99"))).slice(0, 12);
      lines.push("", "<b>Jövő hét</b>", ev.length ? ev.map((e) => "• " + e.date.slice(5).replace("-", ".") + ". " + (e.time || "") + " " + esc(e.country || "") + " — " + esc(e.event || "")).join("\n") : "Még nincs kiemelt esemény a naptárban.");
    } catch { /* naptár nélkül */ }
    lines.push("", "<a href=\"" + SITE + "\">TőzsdeRadar megnyitása</a>");
    return this.send(chat, fitTg(lines, 2));
  }

  // Esti összefoglaló: portfolio értéke és napi változása, a legnagyobb mozgások, a holnapi fontos események
  async summary(id, chat, manual) {
    const k = await this.keys(id);
    const srv = (k.srv && k.srv.v) || {};
    const pf = (srv.pf || []).filter((h) => h && h.symbol && h.qty > 0).map((h) => ({ ...h }));
    const favs = (srv.favs || []).filter(Boolean).slice(0, 25);
    const q = await freshQuotes(["USDHUF=X", ...favs]);
    const pv = await valuePf(pf, this.env, false, srv.px, q);
    const lines = ["🌙 <b>TőzsdeRadar esti összefoglaló</b> · " + budapest().date.replace(/-/g, ".")];
    const rows = pv.rows;
    if (rows.length) {
      const total = rows.reduce((a, r) => a + r.now, 0);
      const wb = rows.filter((r) => r.base != null);
      const base = wb.reduce((a, r) => a + r.base, 0), d = wb.reduce((a, r) => a + r.now, 0) - base;
      const huf = q["USDHUF=X"] ? " (" + huNum(Math.round(total * q["USDHUF=X"].price), 0) + " Ft)" : "";
      lines.push("", "<b>Portfolio</b>: " + huNum(total, 2) + " $" + huf, "Mai változás: " + (d >= 0 ? "+" : "−") + huNum(Math.abs(d), 2) + " $ (" + pct(base ? d / base * 100 : 0) + ")");
      const mv = rows.filter((r) => r.ch != null && !r.idle).sort((a, b) => Math.abs(b.ch) - Math.abs(a.ch)).slice(0, 4);
      if (rows.some((r) => r.idle) && !pf.some((h) => h.type !== "crypto" && rows.some((r) => r.sym === h.symbol && !r.idle))) lines.push("A részvényekkel és ETF-ekkel ma nem kereskedtek.");
      if (mv.length) lines.push(mv.map((r) => (r.ch >= 0 ? "🟢 " : "🔴 ") + esc(r.sym) + " " + pct(r.ch)).join("\n"));
    }
    if (pv.missing.length) lines.push("⚠️ Ár nélkül, nincs az összegben: " + esc(pv.missing.join(", ")));
    const fv = favs.map((t) => { const x = q[t]; return x && x.prev && tradedToday(x.t) ? { t, ch: (x.price / x.prev - 1) * 100 } : null; }).filter(Boolean).sort((a, b) => b.ch - a.ch);
    if (fv.length >= 2) {
      const top = fv.slice(0, 3), bot = fv.slice(-3).reverse().filter((x) => !top.includes(x));
      lines.push("", "<b>Kedvenceid</b>", "Legjobb: " + top.map((x) => esc(x.t) + " " + pct(x.ch)).join(", "), bot.length ? "Leggyengébb: " + bot.map((x) => esc(x.t) + " " + pct(x.ch)).join(", ") : "");
    }
    let day = false;
    try {
      const j = await this.siteData();
      const today = budapest().date;
      const syms = new Set(pf.map((h) => String(h.symbol).toUpperCase()).concat((srv.syms || []).map((x) => String(x).toUpperCase())));
      for (const w of j.watchlist || []) syms.add(String(w.symbol).toUpperCase());
      const mine = (e) => (e.symbols || []).some((s) => syms.has(String(s).toUpperCase()));
      // A nap röviden: a főcím és a nap legfontosabb hírei a mai kiadásból
      const d0 = (j.digests || [])[0];
      if (d0 && d0.date === today) {
        const top = dayTop(d0, 7);
        if (d0.headline || top.length) {
          day = true;
          lines.push("", "<b>A nap röviden</b>");
          if (d0.headline) lines.push("<i>" + esc(d0.headline) + "</i>");
          for (const it of top) { const l = linkOf(it); lines.push(impactIcon(it) + " " + (l ? "<a href=\"" + esc(l) + "\">" + esc(it.title) + "</a>" : esc(it.title)) + (impactNote(it) ? " · " + impactNote(it) : "")); }
        }
      }
      // A mai fontos események és az eredményük
      const evT = (j.calendar || []).filter((e) => e.date === today && ((e.importance || 1) >= 3 || mine(e)))
        .sort((a, b) => String(a.time || "99").localeCompare(String(b.time || "99"))).slice(0, 8);
      if (evT.length) {
        day = true;
        lines.push("", "<b>Ma a naptárban</b>");
        lines.push(evT.map((e) => "• " + (e.country ? esc(e.country) + " — " : "") + (e.actual && String(e.actual).trim() ? evResult(e) : esc(e.event || "") + ": " + (e.time ? e.time + "-kor jön" : "még nincs adat"))).join("\n"));
      }
      // Holnapi események a napi kiadás naptárából
      const tm = budapest(new Date(Date.now() + 86400000)).date;
      const ev = (j.calendar || []).filter((e) => e.date === tm && ((e.importance || 1) >= 2 || mine(e)))
        .sort((a, b) => String(a.time || "99").localeCompare(String(b.time || "99"))).slice(0, 8);
      lines.push("", "<b>Holnap</b> (" + tm.slice(5).replace("-", ".") + ".)");
      lines.push(ev.length ? ev.map((e) => "• " + (e.time || "egész nap") + " " + esc(e.country || "") + " — " + esc(e.event || "")).join("\n") : "Nincs kiemelt esemény a naptárban.");
    } catch { /* naptár nélkül */ }
    if (!rows.length && fv.length < 2 && !day && !manual) return false;
    lines.push("", "<a href=\"" + SITE + "\">TőzsdeRadar megnyitása</a>");
    return this.send(chat, fitTg(lines, 2));
  }
}

const AL_TYPES_TXT = { above: "≥ ", below: "≤ ", cross: "átlépi: " };
function alertText(a) {
  if (a.type === "move") return "napi változás ≥ ±" + huNum(a.value, 2) + "%";
  if (a.type === "pct") return "±" + huNum(a.value, 2) + "% elmozdulás";
  if (a.type === "trail") return "követő stop " + huNum(a.value, 2) + "%";
  if (a.type === "hl52") return "új 52 hetes csúcs vagy mélypont";
  if (a.type === "line") return "trendvonal átlépése";
  return (AL_TYPES_TXT[a.type] || "") + fpx(a.value);
}
