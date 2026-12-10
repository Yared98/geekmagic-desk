// Coletor de cotações configuráveis (tela Market): normalização de símbolos,
// roteamento por fonte (AwesomeAPI, brapi, Finnhub), janelas de pregão,
// cache por símbolo, backoff em 429 e formatação ASCII para o aparelho.

import fs from "node:fs";
import { getConfigPath } from "../config.mjs";
import { redactSecrets } from "../redact.mjs";

export const MARKET_MAX_SYMBOLS = 6;
export const MARKET_SYMBOL_MAX_LEN = 12;
export const MARKET_SYMBOLS_MAX_BYTES = 80;
export const MARKET_LABEL_MAX_BYTES = 7;
export const MARKET_PRICE_MAX_BYTES = 10;
export const MARKET_CHANGE_MAX_BYTES = 7;
export const MARKET_BODY_MAX_BYTES = 512;

export const AWESOME_INTERVAL_MS = 5 * 60_000;
export const BRAPI_OPEN_INTERVAL_MS = 15 * 60_000;
export const FINNHUB_OPEN_INTERVAL_MS = 5 * 60_000;
export const MARKET_CLOSED_INTERVAL_MS = 2 * 60 * 60_000;
export const MARKET_429_PAUSE_MS = 30 * 60_000;
export const MARKET_SYMBOLS_POLL_MS = 60_000; // GET na rede local: troca pelo celular vale em ~1 min
export const MARKET_FETCH_TIMEOUT_MS = 10_000;

export const KNOWN_CURRENCY_CRYPTO = Object.freeze(
  new Set([
    "USD",
    "EUR",
    "GBP",
    "JPY",
    "ARS",
    "CAD",
    "AUD",
    "CHF",
    "CNY",
    "BTC",
    "ETH",
    "SOL",
    "XRP",
    "DOGE",
    "LTC",
  ]),
);

const SYMBOL_TOKEN_RE = /^[A-Z0-9.-]{1,12}$/;
const B3_TICKER_RE = /^[A-Z]{4}\d{1,2}$/;

const tzFormatters = new Map();

function getMarketFormatter(timeZone) {
  let fmt = tzFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    tzFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function getZonedWeekdayMinutes(nowMs, timeZone) {
  const parts = getMarketFormatter(timeZone).formatToParts(new Date(nowMs));
  let weekday = "";
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "weekday") weekday = p.value;
    else if (p.type === "hour") hour = Number(p.value);
    else if (p.type === "minute") minute = Number(p.value);
  }
  const isWeekday =
    weekday === "Mon" ||
    weekday === "Tue" ||
    weekday === "Wed" ||
    weekday === "Thu" ||
    weekday === "Fri";
  return { isWeekday, minutes: hour * 60 + minute };
}

/** B3 aberta: seg–sex 10:00–18:30 (America/Sao_Paulo). */
export function isB3Open(nowMs = Date.now()) {
  const { isWeekday, minutes } = getZonedWeekdayMinutes(
    nowMs,
    "America/Sao_Paulo",
  );
  return isWeekday && minutes >= 10 * 60 && minutes < 18 * 60 + 30;
}

/** NYSE aberta: seg–sex 09:30–16:00 (America/New_York). */
export function isNyseOpen(nowMs = Date.now()) {
  const { isWeekday, minutes } = getZonedWeekdayMinutes(
    nowMs,
    "America/New_York",
  );
  return isWeekday && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** Intervalo de atualização da fonte em ms conforme horário do pregão. */
export function sourceIntervalMs(source, nowMs = Date.now()) {
  if (source === "awesome") return AWESOME_INTERVAL_MS;
  if (source === "brapi") {
    return isB3Open(nowMs) ? BRAPI_OPEN_INTERVAL_MS : MARKET_CLOSED_INTERVAL_MS;
  }
  if (source === "finnhub") {
    return isNyseOpen(nowMs)
      ? FINNHUB_OPEN_INTERVAL_MS
      : MARKET_CLOSED_INTERVAL_MS;
  }
  return MARKET_CLOSED_INTERVAL_MS;
}

/**
 * Normaliza a lista de símbolos (mesma regra do aparelho):
 * maiúsculas, separador vírgula ou espaço, sem repetidos, máx. 6,
 * cada um `[A-Z0-9.-]{1,12}`, resultado `"PETR4,USD-BRL,BTC,AAPL"` <= 80 bytes.
 */
export function normalizeMarketSymbols(raw) {
  if (typeof raw !== "string" || !raw) return "";
  const tokens = raw.split(/[\s,]+/);
  const seen = new Set();
  const kept = [];
  let bytes = 0;

  for (const tok of tokens) {
    if (!tok) continue;
    const upper = tok.toUpperCase();
    if (!SYMBOL_TOKEN_RE.test(upper)) continue;
    if (seen.has(upper)) continue;
    const addBytes = (kept.length > 0 ? 1 : 0) + upper.length;
    if (bytes + addBytes > MARKET_SYMBOLS_MAX_BYTES) break;
    seen.add(upper);
    kept.push(upper);
    bytes += addBytes;
    if (kept.length >= MARKET_MAX_SYMBOLS) break;
  }

  return kept.join(",");
}

/** Retorna os símbolos já normalizados como array. */
export function parseMarketSymbols(raw) {
  const norm = normalizeMarketSymbols(raw);
  return norm ? norm.split(",") : [];
}

/**
 * Roteia um símbolo normalizado para sua fonte e rótulo na tela (1–7 bytes).
 */
export function routeSymbol(rawSymbol) {
  const symbol = String(rawSymbol ?? "").trim().toUpperCase();
  if (symbol.includes("-")) {
    const dash = symbol.indexOf("-");
    const left = symbol.slice(0, dash);
    const right = symbol.slice(dash + 1);
    const label = (left || symbol).slice(0, MARKET_LABEL_MAX_BYTES);
    const currency = right || "BRL";
    return {
      symbol,
      source: "awesome",
      pair: left && right ? `${left}-${right}` : symbol,
      label,
      currency,
    };
  }
  if (KNOWN_CURRENCY_CRYPTO.has(symbol)) {
    return {
      symbol,
      source: "awesome",
      pair: `${symbol}-BRL`,
      label: symbol.slice(0, MARKET_LABEL_MAX_BYTES),
      currency: "BRL",
    };
  }
  if (B3_TICKER_RE.test(symbol)) {
    return {
      symbol,
      source: "brapi",
      label: symbol.slice(0, MARKET_LABEL_MAX_BYTES),
      currency: "BRL",
    };
  }
  return {
    symbol,
    source: "finnhub",
    label: symbol.slice(0, MARKET_LABEL_MAX_BYTES),
    currency: "USD",
  };
}

/**
 * Formata preço para a tela (<= 10 bytes, só ASCII):
 * - BRL: prefixo `R$`, decimal `,`, milhar `.`
 * - USD: prefixo `$`, decimal `.`, milhar `,`
 * - Outra moeda: sem prefixo, estilo USD
 * - `< 10` -> 4 casas; `< 1000` -> 2 casas; `< 100000` -> 0 casas com milhar;
 *   `>= 100000` -> `K` com 1 casa; `>= 1e6` -> `M` com 2 casas.
 */
export function formatMarketPrice(price, currency = "USD") {
  if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
    return "";
  }
  const cur = String(currency || "").trim().toUpperCase();
  const isBrl = cur === "BRL";
  const isUsd = cur === "USD";
  const prefix = isBrl ? "R$" : isUsd ? "$" : "";
  const decSep = isBrl ? "," : ".";
  const thouSep = isBrl ? "." : ",";

  const formatDec = (num, decimals) => {
    const factor = 10 ** decimals;
    const rounded = Math.round(num * factor) / factor;
    const [intPart, fracPart] = rounded.toFixed(decimals).split(".");
    return decimals > 0 ? `${intPart}${decSep}${fracPart}` : intPart;
  };

  const addThousands = (intStr) =>
    intStr.replace(/\B(?=(\d{3})+(?!\d))/g, thouSep);

  if (Math.round(price * 10000) / 10000 < 10) {
    return `${prefix}${formatDec(price, 4)}`;
  }
  if (Math.round(price * 100) / 100 < 1000) {
    return `${prefix}${formatDec(price, 2)}`;
  }
  if (Math.round(price) < 100000) {
    return `${prefix}${addThousands(String(Math.round(price)))}`;
  }
  if (price < 1e6 && Math.round((price / 1000) * 10) / 10 < 1000) {
    return `${prefix}${formatDec(price / 1000, 1)}K`;
  }
  for (const dec of [2, 1, 0]) {
    const s = `${prefix}${formatDec(price / 1e6, dec)}M`;
    if (s.length <= MARKET_PRICE_MAX_BYTES) return s;
  }
  for (const dec of [2, 1, 0]) {
    const s = `${prefix}${formatDec(price / 1e9, dec)}B`;
    if (s.length <= MARKET_PRICE_MAX_BYTES) return s;
  }
  return `${prefix}${Math.round(price / 1e9)}B`.slice(
    0,
    MARKET_PRICE_MAX_BYTES,
  );
}

/**
 * Formata variação percentual (1 casa, sinal sempre exceto |pct| < 0.05 -> 0,0%/0.0%).
 */
export function formatMarketChange(pct, currency = "USD") {
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return "";
  }
  const isBrl = String(currency || "").trim().toUpperCase() === "BRL";
  const decSep = isBrl ? "," : ".";
  if (Math.abs(pct) < 0.05) {
    return `0${decSep}0%`;
  }
  const sign = pct > 0 ? "+" : "-";
  const abs = Math.abs(pct);
  const rounded1 = Math.round(abs * 10) / 10;
  const [i, f] = rounded1.toFixed(1).split(".");
  const s = `${sign}${i}${decSep}${f}%`;
  if (s.length <= MARKET_CHANGE_MAX_BYTES) return s;
  const s0 = `${sign}${Math.round(abs)}%`;
  return s0.length <= MARKET_CHANGE_MAX_BYTES ? s0 : `${sign}999${decSep}9%`;
}

/** Lê `brapi_token`, `finnhub_token` e `feeds.market` do `config.json` do Hub. */
export function readMarketConfig({
  cfg = {},
  configDir,
  homeDir,
  env = process.env,
  platform = process.platform,
  fs: fsImpl = fs,
} = {}) {
  let raw = {};
  try {
    const cfgPath =
      cfg.configPath ||
      getConfigPath(
        {
          configDir: configDir ?? cfg.configDir,
          homeDir,
        },
        env,
        platform,
      );
    if (cfgPath && fsImpl.existsSync(cfgPath)) {
      const parsed = JSON.parse(fsImpl.readFileSync(cfgPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        raw = parsed;
      }
    }
  } catch {
    raw = {};
  }

  const brapiToken = String(
    cfg.brapiToken ?? cfg.brapi_token ?? raw.brapi_token ?? "",
  ).trim();
  const finnhubToken = String(
    cfg.finnhubToken ?? cfg.finnhub_token ?? raw.finnhub_token ?? "",
  ).trim();

  let enabled = true;
  if (typeof cfg.feeds?.market === "boolean") {
    enabled = cfg.feeds.market;
  } else if (typeof raw.feeds?.market === "boolean") {
    enabled = raw.feeds.market;
  }

  return { brapiToken, finnhubToken, enabled };
}

function parseTimestampS(val, fallbackNowMs) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val > 1e11 ? Math.floor(val / 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e11 ? Math.floor(asNum / 1000) : Math.floor(asNum);
    }
    const parsedMs = Date.parse(val);
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.floor(parsedMs / 1000);
    }
  }
  return Math.floor(fallbackNowMs / 1000);
}

async function fetchJsonSafe(
  url,
  { fetchFn = fetch, headers = {}, timeoutMs = MARKET_FETCH_TIMEOUT_MS, secrets = [] } = {},
) {
  let res;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = redactSecrets(err?.message || "erro de rede", secrets);
    return { ok: false, status: 0, json: null, error: msg };
  }

  let json = null;
  try {
    if (typeof res.json === "function") {
      json = await res.json();
    } else if (typeof res.text === "function") {
      const t = await res.text();
      json = t ? JSON.parse(t) : null;
    }
  } catch {
    json = null;
  }

  return {
    ok: Boolean(res.ok ?? (res.status >= 200 && res.status < 300)),
    status: res.status ?? 0,
    json,
    error: "",
  };
}

/**
 * Monta o corpo `POST /api/desk/market` (`<= 512 B`) a partir da lista de símbolos e cache.
 */
export function buildMarketPayload(symbols, cache, nowMs = Date.now()) {
  const list = Array.isArray(symbols) ? symbols : parseMarketSymbols(symbols);
  const q = [];
  for (const sym of list.slice(0, MARKET_MAX_SYMBOLS)) {
    const route = routeSymbol(sym);
    const entry = cache instanceof Map ? cache.get(sym) : cache?.[sym];
    if (
      entry &&
      typeof entry.price === "number" &&
      Number.isFinite(entry.price) &&
      entry.price >= 0
    ) {
      const currency = entry.currency || route.currency;
      const pct =
        typeof entry.pct === "number" && Number.isFinite(entry.pct)
          ? entry.pct
          : 0;
      const p = formatMarketPrice(entry.price, currency);
      const cs = formatMarketChange(pct, currency);
      const c = Math.round(pct * 100) / 100 || 0;
      q.push({ s: route.label, p, c, cs });
    } else {
      q.push({ s: route.label, p: "", c: 0, cs: "" });
    }
  }
  return {
    at: Math.floor(nowMs / 1000),
    q,
  };
}

/** Assinatura de envio: `(s, p, cs)` de todos os itens. */
export function marketSignature(payload) {
  const items = (payload?.q || []).map(({ s, p, cs }) => ({ s, p, cs }));
  return JSON.stringify(items);
}

/**
 * Cria coletor com cache por símbolo (`{price, pct, currency, t, err}`),
 * cadências por fonte/pregão e pausa de 30 min por fonte em HTTP 429.
 */
export function createMarketCollector(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? MARKET_FETCH_TIMEOUT_MS;
  const pause429Ms = options.pause429Ms ?? MARKET_429_PAUSE_MS;

  // sym -> { price, pct, currency, t, err, fetchedAtMs, hadToken }
  const cache = new Map();
  const pausedUntilMs = {
    awesome: null,
    brapi: null,
    finnhub: null,
  };

  function getCached(sym, fallbackCurrency) {
    return (
      cache.get(sym) || {
        price: null,
        pct: null,
        currency: fallbackCurrency,
        t: 0,
        err: "",
        fetchedAtMs: null,
        hadToken: false,
      }
    );
  }

  function setErrorKeepLast(sym, route, errMsg, fetchedAtMs, hadToken = false) {
    const prev = getCached(sym, route.currency);
    cache.set(sym, {
      ...prev,
      err: errMsg,
      fetchedAtMs,
      hadToken,
    });
  }

  function isSourcePaused(source, nowMs) {
    const until = pausedUntilMs[source];
    if (until === null) return false;
    if (nowMs < until) return true;
    pausedUntilMs[source] = null;
    return false;
  }

  function pauseSource(source, nowMs) {
    pausedUntilMs[source] = nowMs + pause429Ms;
  }

  function applyAwesomeQuote(route, dataObj, nowMs) {
    const key = route.pair.replace(/-/g, "");
    const item = dataObj?.[key];
    const bid = Number(item?.bid);
    if (item && Number.isFinite(bid) && bid > 0) {
      const pct = Number(item.pctChange);
      const t = parseTimestampS(item.timestamp, nowMs);
      cache.set(route.symbol, {
        price: bid,
        pct: Number.isFinite(pct) ? pct : 0,
        currency: route.currency,
        t,
        err: "",
        fetchedAtMs: nowMs,
        hadToken: false,
      });
    } else {
      setErrorKeepLast(route.symbol, route, "cotação indisponível", nowMs);
    }
  }

  async function fetchAwesomeBatch(routes, nowMs, secrets) {
    if (routes.length === 0) return;
    if (isSourcePaused("awesome", nowMs)) {
      for (const r of routes) {
        const prev = getCached(r.symbol, r.currency);
        if (!prev.err) {
          cache.set(r.symbol, { ...prev, err: "HTTP 429 (fonte pausada)" });
        }
      }
      return;
    }

    const uniquePairs = [...new Set(routes.map((r) => r.pair))];
    const batchUrl = `https://economia.awesomeapi.com.br/json/last/${uniquePairs.join(",")}`;
    const res = await fetchJsonSafe(batchUrl, {
      fetchFn,
      timeoutMs,
      secrets,
    });

    if (res.status === 429) {
      pauseSource("awesome", nowMs);
      for (const r of routes) {
        setErrorKeepLast(r.symbol, r, "HTTP 429", nowMs);
      }
      return;
    }

    if (res.status === 404 && uniquePairs.length > 1) {
      // Repete um por um para isolar o par inválido.
      for (const pair of uniquePairs) {
        if (isSourcePaused("awesome", nowMs)) break;
        const matching = routes.filter((r) => r.pair === pair);
        const singleRes = await fetchJsonSafe(
          `https://economia.awesomeapi.com.br/json/last/${pair}`,
          { fetchFn, timeoutMs, secrets },
        );
        if (singleRes.status === 429) {
          pauseSource("awesome", nowMs);
          for (const r of matching) {
            setErrorKeepLast(r.symbol, r, "HTTP 429", nowMs);
          }
          break;
        }
        if (singleRes.ok && singleRes.json && typeof singleRes.json === "object") {
          for (const r of matching) applyAwesomeQuote(r, singleRes.json, nowMs);
        } else {
          const msg =
            singleRes.status === 404
              ? "par não encontrado (404)"
              : singleRes.error || `HTTP ${singleRes.status}`;
          for (const r of matching) {
            setErrorKeepLast(r.symbol, r, msg, nowMs);
          }
        }
      }
      return;
    }

    if (res.ok && res.json && typeof res.json === "object") {
      for (const r of routes) {
        applyAwesomeQuote(r, res.json, nowMs);
      }
      return;
    }

    const msg =
      res.status === 404
        ? "par não encontrado (404)"
        : res.error || `HTTP ${res.status}`;
    for (const r of routes) {
      setErrorKeepLast(r.symbol, r, msg, nowMs);
    }
  }

  async function fetchBrapiQuotes(routes, brapiToken, nowMs, secrets) {
    if (routes.length === 0) return;
    const hasToken = Boolean(brapiToken);
    for (const r of routes) {
      if (isSourcePaused("brapi", nowMs)) {
        const prev = getCached(r.symbol, r.currency);
        if (!prev.err) {
          cache.set(r.symbol, { ...prev, err: "HTTP 429 (fonte pausada)" });
        }
        continue;
      }
      const headers = hasToken ? { Authorization: `Bearer ${brapiToken}` } : {};
      const res = await fetchJsonSafe(
        `https://brapi.dev/api/quote/${encodeURIComponent(r.symbol)}`,
        { fetchFn, headers, timeoutMs, secrets },
      );

      if (res.status === 429) {
        pauseSource("brapi", nowMs);
        setErrorKeepLast(r.symbol, r, "HTTP 429", nowMs, hasToken);
        break;
      }

      if (res.json?.error || res.json?.code === "MISSING_TOKEN" || !res.ok) {
        const code = res.json?.code || "";
        const errMsg =
          code === "MISSING_TOKEN"
            ? "MISSING_TOKEN (configure brapi_token)"
            : res.error || (code ? String(code) : `HTTP ${res.status}`);
        setErrorKeepLast(
          r.symbol,
          r,
          redactSecrets(errMsg, secrets),
          nowMs,
          hasToken,
        );
        continue;
      }

      const item = Array.isArray(res.json?.results) ? res.json.results[0] : null;
      const price = Number(item?.regularMarketPrice);
      if (item && Number.isFinite(price) && price > 0) {
        const pct = Number(item.regularMarketChangePercent);
        const currency =
          typeof item.currency === "string" && item.currency.trim()
            ? item.currency.trim().toUpperCase()
            : "BRL";
        const t = parseTimestampS(item.regularMarketTime, nowMs);
        cache.set(r.symbol, {
          price,
          pct: Number.isFinite(pct) ? pct : 0,
          currency,
          t,
          err: "",
          fetchedAtMs: nowMs,
          hadToken: hasToken,
        });
      } else {
        setErrorKeepLast(r.symbol, r, "cotação indisponível", nowMs, hasToken);
      }
    }
  }

  async function fetchFinnhubQuotes(routes, finnhubToken, nowMs, secrets) {
    if (routes.length === 0) return;
    if (!finnhubToken) {
      for (const r of routes) {
        setErrorKeepLast(r.symbol, r, "sem finnhub_token", null, false);
      }
      return;
    }

    for (const r of routes) {
      if (isSourcePaused("finnhub", nowMs)) {
        const prev = getCached(r.symbol, r.currency);
        if (!prev.err) {
          cache.set(r.symbol, { ...prev, err: "HTTP 429 (fonte pausada)" });
        }
        continue;
      }
      const res = await fetchJsonSafe(
        `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(r.symbol)}`,
        {
          fetchFn,
          headers: { "X-Finnhub-Token": finnhubToken },
          timeoutMs,
          secrets,
        },
      );

      if (res.status === 429) {
        pauseSource("finnhub", nowMs);
        setErrorKeepLast(r.symbol, r, "HTTP 429", nowMs, true);
        break;
      }

      if (!res.ok) {
        const errMsg = res.error || `HTTP ${res.status}`;
        setErrorKeepLast(
          r.symbol,
          r,
          redactSecrets(errMsg, secrets),
          nowMs,
          true,
        );
        continue;
      }

      const c = Number(res.json?.c);
      const dp = Number(res.json?.dp);
      const tRaw = Number(res.json?.t);
      if (c === 0 && tRaw === 0) {
        setErrorKeepLast(r.symbol, r, "símbolo desconhecido", nowMs, true);
        continue;
      }
      if (Number.isFinite(c) && c > 0) {
        cache.set(r.symbol, {
          price: c,
          pct: Number.isFinite(dp) ? dp : 0,
          currency: "USD",
          t: tRaw > 0 ? Math.floor(tRaw) : Math.floor(nowMs / 1000),
          err: "",
          fetchedAtMs: nowMs,
          hadToken: true,
        });
      } else {
        setErrorKeepLast(r.symbol, r, "cotação indisponível", nowMs, true);
      }
    }
  }

  function isSymbolDue(route, nowMs, { brapiToken = "", finnhubToken = "", force = false } = {}) {
    if (force) return true;
    const entry = cache.get(route.symbol);
    if (!entry || entry.fetchedAtMs === null) return true;
    if (route.source === "brapi" && Boolean(brapiToken) && !entry.hadToken && entry.err) {
      return true;
    }
    if (route.source === "finnhub" && Boolean(finnhubToken) && !entry.hadToken) {
      return true;
    }
    const interval = sourceIntervalMs(route.source, nowMs);
    return nowMs - entry.fetchedAtMs >= interval;
  }

  /**
   * Atualiza cotações vencidas (ou novas) para `rawSymbols` e devolve
   * `{ symbols, payload, sig, details }`.
   */
  async function collect(
    rawSymbols,
    {
      nowMs = Date.now(),
      brapiToken = "",
      finnhubToken = "",
      extraSecrets = [],
      force = false,
    } = {},
  ) {
    const symbols = Array.isArray(rawSymbols)
      ? parseMarketSymbols(rawSymbols.join(","))
      : parseMarketSymbols(rawSymbols);

    const secrets = [
      ...(brapiToken ? [brapiToken] : []),
      ...(finnhubToken ? [finnhubToken] : []),
      ...extraSecrets.filter(Boolean),
    ];

    const routes = symbols.map(routeSymbol);
    const dueAwesome = [];
    const dueBrapi = [];
    const dueFinnhub = [];

    for (const r of routes) {
      if (!isSymbolDue(r, nowMs, { brapiToken, finnhubToken, force })) continue;
      if (r.source === "awesome") dueAwesome.push(r);
      else if (r.source === "brapi") dueBrapi.push(r);
      else dueFinnhub.push(r);
    }

    await fetchAwesomeBatch(dueAwesome, nowMs, secrets);
    await fetchBrapiQuotes(dueBrapi, brapiToken, nowMs, secrets);
    await fetchFinnhubQuotes(dueFinnhub, finnhubToken, nowMs, secrets);

    const payload = buildMarketPayload(symbols, cache, nowMs);
    const sig = marketSignature(payload);
    const details = routes.map((r, idx) => {
      const entry = cache.get(r.symbol) || null;
      const qItem = payload.q[idx];
      return {
        symbol: r.symbol,
        label: r.label,
        source: r.source,
        price: entry?.price ?? null,
        pct: entry?.pct ?? null,
        currency: entry?.currency ?? r.currency,
        t: entry?.t ?? 0,
        err: entry?.err ?? "",
        formattedPrice: qItem.p,
        formattedChange: qItem.cs,
      };
    });

    return { symbols, payload, sig, details };
  }

  function getSnapshot(sym) {
    const entry = cache.get(sym);
    if (!entry) return null;
    return {
      price: entry.price,
      pct: entry.pct,
      currency: entry.currency,
      t: entry.t,
      err: entry.err,
    };
  }

  // Troca da lista no aparelho: as cotações guardadas deixam de valer.
  function clear() {
    cache.clear();
  }

  return {
    collect,
    getSnapshot,
    clear,
    cache,
    pausedUntilMs,
  };
}
