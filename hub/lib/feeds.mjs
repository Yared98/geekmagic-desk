// Agendamento e envio dos feeds das telas novas (PC, Workers, Spend, Agenda)
// pela fila serial do Hub, com padrão "manda quando muda, reenvia a cada 5 min"
// e pausa de 30 min em HTTP 404 (firmware antigo).

import nodeFs from "node:fs";
import { buildAgendaPayload, fetchIcs, nextEvent, parseIcs } from "./apps/ics.mjs";
import {
  createMarketCollector,
  MARKET_SYMBOLS_POLL_MS,
  normalizeMarketSymbols,
  readMarketConfig,
} from "./apps/market.mjs";
import { buildPcPayload, samplePc } from "./apps/pc.mjs";
import { resolveHomeDir } from "./config.mjs";
import { requestJson } from "./http.mjs";
import { redactSecrets } from "./redact.mjs";
import { buildSpendPayload, readAllSpend } from "./spend.mjs";
import {
  buildWorkersPayload,
  readWorkerRoots,
  scanWorkers,
  WORKER_DEFAULT_ROOTS,
} from "./workers.mjs";

export const FEEDS_TICK_MS = 15_000;
export const PC_INTERVAL_MS = 15_000;
export const WORKERS_INTERVAL_MS = 30_000;
export const SPEND_INTERVAL_MS = 300_000;
export const AGENDA_INTERVAL_MS = 60_000;
export const MARKET_INTERVAL_MS = 60_000; // checagem; cada fonte tem a sua cadência
export const FEEDS_RESEND_MS = 300_000;
export const FEED_404_PAUSE_MS = 30 * 60 * 1000;

export const FEED_NAMES = Object.freeze([
  "pc",
  "workers",
  "spend",
  "agenda",
  "market",
]);

function createFeedState() {
  return {
    lastRunAtMs: null,
    lastSentAtMs: null,
    lastSentSig: null,
    pausedUntilMs: null,
    // só o feed market usa:
    symbols: "",
    symbolsAtMs: null,
    details: [],
  };
}

function workersSignature(payload) {
  const normalized = (payload.jobs || []).map((j) =>
    j.st === "running" || j.st === "stalled"
      ? { name: j.name, acct: j.acct, st: j.st }
      : j,
  );
  return JSON.stringify(normalized);
}

function spendSignature(payload) {
  return JSON.stringify({ date: payload.date, src: payload.src });
}

function agendaSignature(payload) {
  return JSON.stringify({
    title: payload.title,
    start: payload.start,
    end: payload.end,
    ongoing: payload.ongoing,
  });
}

export function createFeedsManager(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => Date.now());
  const fsImpl = options.fs ?? nodeFs;
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const getConfig = options.getConfig ?? (() => ({}));
  const homeDir = options.homeDir ?? resolveHomeDir(options, env);

  const resendIntervalMs = options.resendIntervalMs ?? FEEDS_RESEND_MS;
  const pauseOn404Ms = options.pauseOn404Ms ?? FEED_404_PAUSE_MS;

  const intervals = {
    pc: options.pcIntervalMs ?? PC_INTERVAL_MS,
    workers: options.workersIntervalMs ?? WORKERS_INTERVAL_MS,
    spend: options.spendIntervalMs ?? SPEND_INTERVAL_MS,
    agenda: options.agendaIntervalMs ?? AGENDA_INTERVAL_MS,
    market: options.marketIntervalMs ?? MARKET_INTERVAL_MS,
  };
  const symbolsPollMs = options.marketSymbolsPollMs ?? MARKET_SYMBOLS_POLL_MS;

  const samplePcFn =
    options.samplePc ??
    ((currentNowMs) =>
      samplePc({
        intervalMs: options.pcSampleIntervalMs ?? 1000,
        cpusFn: options.cpusFn,
        totalmemFn: options.totalmemFn,
        freememFn: options.freememFn,
        execFileFn: options.execFile,
        sleepFn: options.sleepFn,
        now: () => currentNowMs,
      }));

  const scanWorkersFn = options.scanWorkers ?? scanWorkers;
  const readAllSpendFn = options.readAllSpend ?? readAllSpend;
  const fetchIcsFn = options.fetchIcs ?? fetchIcs;
  const marketCollector = createMarketCollector({
    fetchFn: options.marketFetchFn,
  });
  // Lê a lista de símbolos que mora no aparelho (GET /api/desk/market).
  const fetchDeviceMarketFn =
    options.fetchDeviceMarket ??
    ((cfg) =>
      requestJson(`${cfg.url}/api/desk/market`, {
        method: "GET",
        headers: { Authorization: `Bearer ${cfg.token}` },
        timeoutMs: options.deviceTimeoutMs ?? 3000,
      }));

  const states = {
    pc: createFeedState(),
    workers: createFeedState(),
    spend: createFeedState(),
    agenda: createFeedState(),
    market: createFeedState(),
  };

  const icsCache = { url: "", fetchedAt: 0, text: "" };
  let lastIcsText = "";
  let cachedEvents = [];

  function shouldSend(state, sig, currentNowMs) {
    if (sig !== state.lastSentSig) return true;
    return (
      state.lastSentAtMs !== null &&
      currentNowMs - state.lastSentAtMs >= resendIntervalMs
    );
  }

  function marketConfig(cfg) {
    return readMarketConfig({
      cfg,
      configDir: options.configDir ?? cfg.configDir,
      homeDir,
      env,
      platform,
      fs: fsImpl,
    });
  }

  function marketEnabled(cfg) {
    if (typeof cfg.feeds?.market === "boolean") return cfg.feeds.market;
    return marketConfig(cfg).enabled;
  }

  // Atualiza a lista do aparelho a cada 5 min (e no start). Devolve false
  // quando o feed deve parar nesta rodada (404 = firmware antigo).
  async function refreshSymbols(cfg, currentNowMs) {
    const state = states.market;
    if (
      state.symbolsAtMs !== null &&
      currentNowMs - state.symbolsAtMs < symbolsPollMs
    ) {
      return true;
    }
    let res;
    try {
      res = await fetchDeviceMarketFn(cfg);
    } catch {
      return state.symbols !== "";
    }
    if (res.status === 404) {
      mark404("market", currentNowMs);
      return false;
    }
    if (res.status >= 200 && res.status < 300 && res.json) {
      state.symbolsAtMs = currentNowMs;
      const norm = normalizeMarketSymbols(String(res.json.symbols ?? ""));
      if (norm !== state.symbols) {
        state.symbols = norm;
        state.lastSentSig = null; // o aparelho apaga as cotações ao trocar a lista
        state.details = [];
        marketCollector.clear();
      }
    }
    return state.symbols !== "";
  }

  function isDue(name, currentNowMs, cfg) {
    if (cfg.feeds?.[name] === false) return false;
    if (name === "agenda" && !cfg.icsUrl) return false;
    if (name === "market" && !marketEnabled(cfg)) return false;
    const state = states[name];
    if (state.pausedUntilMs !== null) {
      if (currentNowMs < state.pausedUntilMs) return false;
      state.pausedUntilMs = null;
    }
    return (
      state.lastRunAtMs === null ||
      currentNowMs - state.lastRunAtMs >= intervals[name]
    );
  }

  async function collectOne(name, currentNowMs, cfg) {
    const state = states[name];
    state.lastRunAtMs = currentNowMs;

    if (name === "pc") {
      const sample = await samplePcFn(currentNowMs);
      const body = buildPcPayload(sample);
      return { name, path: "/api/desk/pc", body, sig: "always" };
    }

    if (name === "workers") {
      const roots =
        options.workerRoots ??
        readWorkerRoots({
          configDir: options.configDir ?? cfg.configDir,
          homeDir,
          env,
          platform,
          fs: fsImpl,
        }) ??
        WORKER_DEFAULT_ROOTS;
      const jobs = scanWorkersFn({ roots, now: currentNowMs, fs: fsImpl });
      const body = buildWorkersPayload(jobs, currentNowMs);
      const sig = workersSignature(body);
      if (!shouldSend(state, sig, currentNowMs)) return null;
      return { name, path: "/api/desk/workers", body, sig };
    }

    if (name === "spend") {
      const result = await readAllSpendFn({
        now: currentNowMs,
        home: homeDir,
        fs: fsImpl,
        claudeRoot: options.claudeRoot,
        agyRoot: options.agyRoot,
        opencodeDb: options.opencodeDb,
        openDb: options.openDb,
      });
      // `models` fica fora: o aparelho ignora e o corpo tem limite de 512 B.
      const { src, ...rest } = buildSpendPayload(result);
      const body = { ...rest, src: src.map(({ models, ...s }) => s) };
      const sig = spendSignature(body);
      if (!shouldSend(state, sig, currentNowMs)) return null;
      return { name, path: "/api/desk/spend", body, sig };
    }

    if (name === "agenda") {
      const text = await fetchIcsFn(cfg.icsUrl, {
        fetchFn: options.fetchFn,
        now: () => currentNowMs,
        cache: icsCache,
      });
      if (text !== lastIcsText) {
        cachedEvents = parseIcs(text);
        lastIcsText = text;
      }
      const ev = nextEvent(cachedEvents, currentNowMs);
      if (ev) {
        const body = buildAgendaPayload(ev, currentNowMs);
        const sig = agendaSignature(body);
        if (!shouldSend(state, sig, currentNowMs)) return null;
        return { name, path: "/api/desk/agenda", body, sig };
      }
      if (state.lastSentSig === "none") return null;
      return {
        name,
        path: "/api/desk/agenda",
        body: { none: true, at: Math.floor(currentNowMs / 1000) },
        sig: "none",
      };
    }

    if (name === "market") {
      if (!(await refreshSymbols(cfg, currentNowMs))) return null;
      const mc = marketConfig(cfg);
      const result = await marketCollector.collect(state.symbols, {
        nowMs: currentNowMs,
        brapiToken: mc.brapiToken,
        finnhubToken: mc.finnhubToken,
        extraSecrets: cfg.token ? [cfg.token] : [],
      });
      state.details = result.details;
      if (result.payload.q.length === 0) return null;
      if (!shouldSend(state, result.sig, currentNowMs)) return null;
      return {
        name,
        path: "/api/desk/market",
        body: result.payload,
        sig: result.sig,
      };
    }

    return null;
  }

  async function collectDue(currentNowMs = now()) {
    const cfg = getConfig();
    if (!cfg.url || !cfg.token) return [];

    const out = [];
    for (const name of FEED_NAMES) {
      if (!isDue(name, currentNowMs, cfg)) continue;
      try {
        const item = await collectOne(name, currentNowMs, cfg);
        if (item) out.push(item);
      } catch (err) {
        const secrets = [
          ...(cfg.token ? [cfg.token] : []),
          ...(cfg.icsUrl ? [cfg.icsUrl] : []),
        ];
        if (name === "market") {
          const mc = marketConfig(cfg);
          if (mc.brapiToken) secrets.push(mc.brapiToken);
          if (mc.finnhubToken) secrets.push(mc.finnhubToken);
        }
        const safeMsg = redactSecrets(err?.message || String(err), secrets);
        logger.warn(`feed ${name} erro: ${safeMsg}`);
      }
    }
    return out;
  }

  function markSent(name, sig, currentNowMs = now()) {
    const state = states[name];
    if (!state) return;
    state.lastSentSig = sig;
    state.lastSentAtMs = currentNowMs;
    state.pausedUntilMs = null;
  }

  function mark404(name, currentNowMs = now()) {
    const state = states[name];
    if (!state) return;
    state.pausedUntilMs = currentNowMs + pauseOn404Ms;
    logger.warn(`feed ${name} pausado por 30 min (HTTP 404 — firmware antigo)`);
  }

  function statusSnapshot(currentNowMs = now()) {
    const out = {};
    for (const name of FEED_NAMES) {
      const last = states[name].lastSentAtMs;
      out[name] =
        last !== null
          ? { age_s: Math.max(0, Math.floor((currentNowMs - last) / 1000)) }
          : null;
    }
    // Market: fonte, valor formatado e erro de cada símbolo (sem tokens).
    const details = states.market.details;
    if (details.length > 0) {
      out.market = {
        ...(out.market ?? {}),
        symbols: details.map((d) => ({
          symbol: d.symbol,
          source: d.source,
          price: d.formattedPrice,
          change: d.formattedChange,
          err: d.err,
        })),
      };
    }
    return out;
  }

  return {
    collectDue,
    markSent,
    mark404,
    statusSnapshot,
  };
}
