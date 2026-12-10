// Serviço HTTP local (127.0.0.1:47321): recebe POST /event e POST /notify, mantém as sessões,
// encaminha cartões para POST /hook e sincroniza POST /api/desk/state em fila serial.

import crypto from "node:crypto";
import http from "node:http";
import {
  createLogger,
  DEFAULT_INGEST_PORT,
  loadConfig,
  resolveHubPort,
} from "./config.mjs";
import { readHttpBody, requestJson } from "./http.mjs";
import { createFeedsManager, FEEDS_TICK_MS } from "./feeds.mjs";
import { createLimitsManager, LIMITS_TICK_MS } from "./limits/collector.mjs";
import { buildNotifyEvent, FALLBACK_SESSION, NOTIFY_PATH } from "./notify.mjs";
import { normalizeEvent, projectName, redactSecrets } from "./redact.mjs";
import { SessionStore, toDeviceHookBody } from "./sessions.mjs";

export const MAX_EVENT_BODY_BYTES = 4096;
export const INGEST_RATE_LIMIT = 30; // pedidos por janela, por IP
export const INGEST_RATE_WINDOW_MS = 10_000;
export const MAX_SESSION_LENGTH = 40;

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest();
}

/**
 * Compara a chave recebida com todas as configuradas em tempo constante
 * (hash de tamanho fixo + timingSafeEqual, sem sair no primeiro acerto).
 * Devolve o nome da chave ou null.
 */
export function matchIngestKey(provided, keys) {
  if (typeof provided !== "string" || provided === "") return null;
  const providedHash = sha256(provided);
  let matched = null;
  for (const entry of keys) {
    const ok = crypto.timingSafeEqual(providedHash, sha256(entry.key));
    if (ok && matched === null) matched = entry.name;
  }
  return matched;
}

export async function startHubServer(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => Date.now());
  const port = resolveHubPort(options, env);
  const debounceMs = options.debounceMs ?? 1000;
  const heartbeatMs = options.heartbeatMs ?? 60_000;
  const sweepMs = options.sweepMs ?? 10_000;
  const limitsTickMs = options.limitsTickMs ?? LIMITS_TICK_MS;
  const feedsTickMs = options.feedsTickMs ?? FEEDS_TICK_MS;
  const deviceTimeoutMs = options.deviceTimeoutMs ?? 3000;
  const lanPort = options.lanPort ?? DEFAULT_INGEST_PORT;
  const rateLimit = options.rateLimit ?? INGEST_RATE_LIMIT;
  const rateWindowMs = options.rateWindowMs ?? INGEST_RATE_WINDOW_MS;

  const getConfig = () => loadConfig(options, env, platform);
  const logger = createLogger(
    {
      ...options,
      getSecrets: () => {
        const cfg = getConfig();
        return [
          ...(cfg.token ? [cfg.token] : []),
          ...(cfg.icsUrl ? [cfg.icsUrl] : []),
          ...cfg.ingestKeys.map((k) => k.key),
        ];
      },
    },
    env,
    platform,
  );

  const store = new SessionStore({ now });
  const startedAt = now();
  const limitsManager = createLimitsManager({
    ...options,
    env,
    platform,
    now,
    logger,
    getConfig,
  });
  const feedsManager = createFeedsManager({
    ...options,
    env,
    platform,
    now,
    logger,
    getConfig,
  });
  let closed = false;

  let lastSendAt = null;
  let lastSendKind = null;
  let lastError = null;

  // Fila serial: no máximo 1 envio HTTP ao aparelho por vez.
  const queue = [];
  let draining = false;
  const drainWaiters = [];

  function enqueue(task) {
    queue.push(task);
    void drainQueue();
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const task = queue.shift();
        try {
          await task();
        } catch (err) {
          const cfg = getConfig();
          const msg = redactSecrets(
            err?.message || String(err),
            cfg.token ? [cfg.token] : [],
          );
          lastError = msg;
          logger.error(`fila erro inesperado: ${msg}`);
        }
      }
    } finally {
      draining = false;
      while (drainWaiters.length > 0) {
        const resolve = drainWaiters.shift();
        resolve();
      }
    }
  }

  async function postToDeviceDetailed(
    kind,
    pathWithQuery,
    bodyPayload,
    { quiet404 = false } = {},
  ) {
    const cfg = getConfig();
    if (!cfg.url) {
      return { ok: false, status: 0 };
    }
    const headers = {
      "Content-Type": "application/json",
    };
    if (cfg.token) {
      headers.Authorization = `Bearer ${cfg.token}`;
    }
    const targetUrl = `${cfg.url}${pathWithQuery}`;
    try {
      const res = await requestJson(targetUrl, {
        method: "POST",
        headers,
        body: bodyPayload,
        timeoutMs: deviceTimeoutMs,
      });
      if (res.status >= 200 && res.status < 300) {
        lastSendAt = new Date(now()).toISOString();
        lastSendKind = kind;
        lastError = null;
        return { ok: true, status: res.status };
      }
      const safeErr = redactSecrets(
        `HTTP ${res.status} em ${pathWithQuery}`,
        cfg.token ? [cfg.token] : [],
      );
      lastError = safeErr;
      if (!(quiet404 && res.status === 404)) {
        logger.warn(`aparelho respondeu com erro: ${safeErr}`);
      }
      return { ok: false, status: res.status };
    } catch (err) {
      const safeErr = redactSecrets(
        `${pathWithQuery}: ${err?.message || String(err)}`,
        cfg.token ? [cfg.token] : [],
      );
      lastError = safeErr;
      logger.warn(`falha ao enviar para o aparelho: ${safeErr}`);
      return { ok: false, status: 0 };
    }
  }

  async function postToDevice(kind, pathWithQuery, bodyPayload) {
    const res = await postToDeviceDetailed(kind, pathWithQuery, bodyPayload);
    return res.ok;
  }

  function enqueueHookSend(ev, elapsedS) {
    const body = toDeviceHookBody(ev, { elapsedS });
    const query = `/hook?agent=${encodeURIComponent(ev.agent)}`;
    enqueue(() => postToDevice("hook", query, body));
  }

  function enqueueStateSend() {
    enqueue(() => {
      const { json } = store.buildDeviceState(now());
      return postToDevice("state", "/api/desk/state", json);
    });
  }

  let debounceTimer = null;

  function scheduleStateSend() {
    if (debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      enqueueStateSend();
    }, debounceMs);
    debounceTimer.unref?.();
  }

  function flushPendingDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      enqueueStateSend();
    }
  }

  const sweepTimer =
    sweepMs > 0
      ? setInterval(() => {
          if (store.sweep(now())) {
            scheduleStateSend();
          }
        }, sweepMs)
      : null;
  sweepTimer?.unref?.();

  const heartbeatTimer =
    heartbeatMs > 0
      ? setInterval(() => {
          store.sweep(now());
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          enqueueStateSend();
        }, heartbeatMs)
      : null;
  heartbeatTimer?.unref?.();

  // Aplica um evento normalizado: sessões + fila de envio ao aparelho.
  function acceptEvent(ev, origin) {
    const { forwardToHook, listChanged, elapsedS, forwardEvent } = store.applyEvent(ev, now());
    limitsManager.markActivity(ev.agent);
    logger.info(
      `${origin} agent=${ev.agent} event=${ev.event} project=${ev.project} forward=${forwardToHook}`,
    );
    if (forwardToHook) {
      enqueueHookSend(forwardEvent ?? ev, elapsedS);
    }
    if (listChanged) {
      scheduleStateSend();
    }
  }

  // Rate limit por IP: janela deslizante de `rateWindowMs`.
  const rateHits = new Map();

  function rateLimited(ip) {
    const t = now();
    const fresh = (rateHits.get(ip) ?? []).filter((h) => t - h < rateWindowMs);
    if (fresh.length >= rateLimit) {
      rateHits.set(ip, fresh);
      return true;
    }
    fresh.push(t);
    rateHits.set(ip, fresh);
    if (rateHits.size > 1024) {
      for (const [k, hits] of rateHits) {
        if (hits.every((h) => t - h >= rateWindowMs)) rateHits.delete(k);
      }
    }
    return false;
  }

  function sendJson(res, status, text) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(text);
  }

  // Listener de LAN: só existe POST /ingest.
  const ingestServer = http.createServer(async (req, res) => {
    try {
      const ip = req.socket.remoteAddress || "?";
      if (rateLimited(ip)) {
        sendJson(res, 429, '{"error":"too many requests"}');
        return;
      }

      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method !== "POST" || reqUrl.pathname !== "/ingest") {
        sendJson(res, 404, '{"error":"not found"}');
        return;
      }

      const cfg = getConfig();
      const headerKey = req.headers["x-desk-key"];
      const keyName = matchIngestKey(
        Array.isArray(headerKey) ? headerKey[0] : headerKey,
        cfg.ingestKeys,
      );
      if (keyName === null) {
        req.resume();
        logger.warn(`ingest recusado (401) de ${ip}`);
        sendJson(res, 401, '{"error":"unauthorized"}');
        return;
      }

      const { tooLarge, text } = await readHttpBody(req, MAX_EVENT_BODY_BYTES);
      if (tooLarge) {
        sendJson(res, 413, '{"error":"payload too large"}');
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendJson(res, 400, '{"error":"bad json"}');
        return;
      }

      const secrets = [
        ...(cfg.token ? [cfg.token] : []),
        ...cfg.ingestKeys.map((k) => k.key),
      ];
      const ev = normalizeEvent(parsed, secrets);
      if (!ev) {
        sendJson(res, 400, '{"error":"invalid event"}');
        return;
      }
      ev.session = `${keyName}/${ev.session}`.slice(0, MAX_SESSION_LENGTH);

      acceptEvent(ev, `ingest key=${keyName}`);
      res.writeHead(204);
      res.end();
    } catch (err) {
      logger.error(
        `erro HTTP interno (ingest): ${redactSecrets(err?.message || String(err))}`,
      );
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      res.end('{"error":"internal error"}');
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

      if (req.method === "POST" && reqUrl.pathname === "/event") {
        const { tooLarge, text } = await readHttpBody(req, MAX_EVENT_BODY_BYTES);
        if (tooLarge) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end('{"error":"payload too large"}');
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"bad json"}');
          return;
        }

        const cfg = getConfig();
        const ev = normalizeEvent(parsed, cfg.token ? [cfg.token] : []);
        if (!ev) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"invalid event"}');
          return;
        }

        acceptEvent(ev, "event");

        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === NOTIFY_PATH) {
        const { tooLarge, text } = await readHttpBody(req, MAX_EVENT_BODY_BYTES);
        if (tooLarge) {
          sendJson(res, 413, '{"error":"payload too large"}');
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          sendJson(res, 400, '{"error":"bad json"}');
          return;
        }
        const built = buildNotifyEvent(parsed);
        if (!built.ok) {
          sendJson(res, 400, JSON.stringify({ error: built.error }));
          return;
        }
        const cfg = getConfig();
        const raw = built.ev;
        const proj = projectName(raw.project || "");
        if (!raw.session) {
          raw.session = store.latestSession(raw.agent, proj) || FALLBACK_SESSION;
        }
        const ev = normalizeEvent(raw, cfg.token ? [cfg.token] : []);
        if (!ev) {
          sendJson(res, 400, '{"error":"invalid event"}');
          return;
        }
        acceptEvent(ev, `notify kind=${built.kind}`);
        sendJson(
          res,
          200,
          JSON.stringify({ ok: true, agent: ev.agent, kind: built.kind, session: ev.session }),
        );
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/status") {
        const cfg = getConfig();
        const currentNow = now();
        const sessions = store.statusSnapshot(currentNow);
        const body = JSON.stringify({
          ok: true,
          pid: process.pid,
          port: server.address()?.port ?? port,
          uptime_s: Math.max(0, Math.floor((currentNow - startedAt) / 1000)),
          device_url: cfg.url || "",
          configured: Boolean(cfg.url && cfg.token),
          sessions,
          limits: limitsManager.statusSnapshot(Math.floor(currentNow / 1000)),
          feeds: feedsManager.statusSnapshot(currentNow),
          last_send_at: lastSendAt,
          last_send_kind: lastSendKind,
          last_error: lastError,
          lan_listening: lanInfo ? `${lanInfo.address}:${lanInfo.port}` : null,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(body);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end('{"error":"not found"}');
    } catch (err) {
      const cfg = getConfig();
      logger.error(
        `erro HTTP interno: ${redactSecrets(err?.message || String(err), cfg.token ? [cfg.token] : [])}`,
      );
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      res.end('{"error":"internal error"}');
    }
  });

  let lanInfo = null;

  const listenResult = await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err && err.code === "EADDRINUSE") {
        resolve({ alreadyRunning: true });
        return;
      }
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve({ alreadyRunning: false });
    });
  });

  if (listenResult.alreadyRunning) {
    if (sweepTimer) clearInterval(sweepTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    return {
      alreadyRunning: true,
      lan: null,
      port,
      server: null,
      store,
      close: async () => {},
      flush: async () => {},
      triggerHeartbeat: () => {},
      tickLimits: async () => {},
      tickFeeds: async () => {},
    };
  }

  const actualPort = server.address().port;
  logger.info(`desk-hub serve escutando em 127.0.0.1:${actualPort}`);

  let limitsTicking = false;
  async function runLimitsTick() {
    if (closed || limitsTicking) return;
    limitsTicking = true;
    try {
      await limitsManager.tick();
      if (closed) return;
      const payload = limitsManager.nextPayloadToSend(now());
      if (payload) {
        enqueue(async () => {
          if (closed) return;
          const ok = await postToDevice("limits", "/api/desk/limits", payload.body);
          if (ok) limitsManager.markSent(payload.json, now());
        });
      }
    } finally {
      limitsTicking = false;
    }
  }

  limitsManager.init();
  if (options.initialLimitsTick !== false) {
    const initTimer = setImmediate(() => {
      void runLimitsTick();
    });
    initTimer.unref?.();
  }
  const limitsTimer =
    limitsTickMs > 0
      ? setInterval(() => {
          void runLimitsTick();
        }, limitsTickMs)
      : null;
  limitsTimer?.unref?.();

  let feedsTicking = false;
  async function runFeedsTick() {
    if (closed || feedsTicking) return;
    feedsTicking = true;
    try {
      const items = await feedsManager.collectDue(now());
      if (closed) return;
      for (const item of items) {
        enqueue(async () => {
          if (closed) return;
          const res = await postToDeviceDetailed(
            item.name,
            item.path,
            item.body,
            { quiet404: true },
          );
          if (res.ok) {
            feedsManager.markSent(item.name, item.sig, now());
          } else if (res.status === 404) {
            feedsManager.mark404(item.name, now());
          }
        });
      }
    } finally {
      feedsTicking = false;
    }
  }

  if (options.initialFeedsTick !== false) {
    const initFeedsTimer = setImmediate(() => {
      void runFeedsTick();
    });
    initFeedsTimer.unref?.();
  }
  const feedsTimer =
    feedsTickMs > 0
      ? setInterval(() => {
          void runFeedsTick();
        }, feedsTickMs)
      : null;
  feedsTimer?.unref?.();

  // Segundo listener (LAN): só com chave de ingestão e endereço explícito.
  const initialCfg = getConfig();
  const lanBind = (options.lanBind ?? initialCfg.lanBind ?? "").trim();
  if (initialCfg.ingestKeys.length > 0) {
    if (!lanBind) {
      logger.warn(
        "há chaves de ingestão, mas nenhum endereço de LAN (desk-hub lan <ip>): /ingest desligado",
      );
    } else {
      const bound = await new Promise((resolve) => {
        const onError = (err) => {
          logger.error(
            `não foi possível abrir /ingest em ${lanBind}:${lanPort}: ${err?.code || err?.message}`,
          );
          resolve(false);
        };
        ingestServer.once("error", onError);
        ingestServer.listen(lanPort, lanBind, () => {
          ingestServer.removeListener("error", onError);
          resolve(true);
        });
      });
      if (bound) {
        const addr = ingestServer.address();
        lanInfo = { address: lanBind, port: addr.port };
        logger.info(`/ingest escutando em ${lanBind}:${addr.port}`);
      }
    }
  }

  async function flush({ flushDebounce = false } = {}) {
    if (flushDebounce) {
      flushPendingDebounce();
    }
    if (!draining && queue.length === 0) return;
    await new Promise((resolve) => drainWaiters.push(resolve));
  }

  function triggerHeartbeat() {
    store.sweep(now());
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    enqueueStateSend();
  }

  async function close() {
    closed = true;
    if (sweepTimer) clearInterval(sweepTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (limitsTimer) clearInterval(limitsTimer);
    if (feedsTimer) clearInterval(feedsTimer);
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (lanInfo) {
      await new Promise((resolve) => ingestServer.close(() => resolve()));
      lanInfo = null;
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    alreadyRunning: false,
    port: actualPort,
    address: "127.0.0.1",
    lan: lanInfo,
    server,
    ingestServer,
    store,
    logger,
    flush,
    triggerHeartbeat,
    tickLimits: runLimitsTick,
    limitsManager,
    tickFeeds: runFeedsTick,
    feedsManager,
    close,
  };
}
