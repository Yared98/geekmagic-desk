import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { saveConfig } from "../lib/config.mjs";
import { createFeedsManager } from "../lib/feeds.mjs";
import { requestJson } from "../lib/http.mjs";
import { startHubServer } from "../lib/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_TMP_ROOT = path.resolve(__dirname, "..", "..", "tmp");

const tempDirs = [];

function makeTempDir(prefix = "hub-feeds-") {
  fs.mkdirSync(REPO_TMP_ROOT, { recursive: true });
  const d = fs.mkdtempSync(path.join(REPO_TMP_ROOT, prefix));
  tempDirs.push(d);
  return d;
}

after(() => {
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  try {
    if (
      fs.existsSync(REPO_TMP_ROOT) &&
      fs.readdirSync(REPO_TMP_ROOT).length === 0
    ) {
      fs.rmdirSync(REPO_TMP_ROOT);
    }
  } catch {
    // ignore
  }
});

function createFakeLogger() {
  const entries = [];
  return {
    entries,
    info: (msg) => entries.push({ level: "INFO", msg }),
    warn: (msg) => entries.push({ level: "WARN", msg }),
    error: (msg) => entries.push({ level: "ERROR", msg }),
  };
}

function formatIcsUtc(epochS) {
  const d = new Date(epochS * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

function makeFakeIcs(events) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN"];
  for (const ev of events) {
    lines.push("BEGIN:VEVENT");
    lines.push(`SUMMARY:${ev.title}`);
    lines.push(`DTSTART:${formatIcsUtc(ev.startS)}`);
    lines.push(`DTEND:${formatIcsUtc(ev.endS)}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

async function startFakeDevice(onRequest) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        json = null;
      }
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        bodyText,
        json,
      };
      requests.push(entry);

      const finish = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };

      if (onRequest && onRequest(entry, finish)) return;

      if (req.method === "POST" && req.url?.startsWith("/hook")) {
        finish(200, { ok: true });
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/desk/")) {
        finish(200, { ok: true });
        return;
      }
      finish(404, { error: "not found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("createFeedsManager: agendamento, reenvio 5 min, 404 e privacidade", () => {
  it("não coleta nem envia nada quando falta url ou token", async () => {
    let clockMs = 1_764_800_000_000;
    const mgr = createFeedsManager({
      now: () => clockMs,
      getConfig: () => ({ url: "http://127.0.0.1:9999", token: "", feeds: { pc: true, workers: true, spend: true, agenda: true } }),
      samplePc: async () => {
        throw new Error("não deveria rodar");
      },
    });
    const items = await mgr.collectDue();
    assert.deepEqual(items, []);
  });

  it("respeita cadências (PC 15s sempre, Workers 30s, Agenda 60s/15m, Spend 5m) e reenvio 5m", async () => {
    let clockMs = 1_764_800_000_000; // epoch em s = 1764800000
    const startS = Math.floor(clockMs / 1000) + 900;
    let workerJobs = [{ name: "task-a", acct: "agy", st: "running", s: 60, mt: clockMs }];
    let spendValue = 100;
    let icsFetches = 0;
    let icsEvents = [{ title: "Daily do time", startS, endS: startS + 1800 }];

    const mgr = createFeedsManager({
      now: () => clockMs,
      getConfig: () => ({
        url: "http://127.0.0.1:9999",
        token: "tok",
        icsUrl: "https://secret.example.com/cal.ics",
        feeds: { pc: true, workers: true, spend: true, agenda: true },
      }),
      samplePc: async (t) => ({
        cpu: 25,
        mem: { used_gb: 16, total_gb: 64 },
        gpu: null,
        at: Math.floor(t / 1000),
      }),
      scanWorkers: () => workerJobs,
      readAllSpend: async ({ now }) => ({
        date: "2026-12-04",
        now,
        sources: [
          {
            agent: "claude",
            status: "ok",
            in: spendValue,
            out: 50,
            cache_r: 0,
            cache_w: 0,
            sessions: 1,
            models: ["sonnet"],
          },
        ],
      }),
      fetchFn: async () => {
        icsFetches++;
        return {
          ok: true,
          status: 200,
          text: async () => makeFakeIcs(icsEvents),
        };
      },
    });

    // t = 0: todos os 4 feeds disparam
    let items = await mgr.collectDue(clockMs);
    assert.deepEqual(
      items.map((i) => i.name),
      ["pc", "workers", "spend", "agenda"],
    );
    assert.equal(icsFetches, 1);
    const spendItem = items.find((i) => i.name === "spend");
    assert.equal(spendItem.body.src[0].in, 100);
    assert.equal("models" in spendItem.body.src[0], false);
    for (const it of items) mgr.markSent(it.name, it.sig, clockMs);

    // +15s: apenas PC (sempre manda)
    clockMs += 15_000;
    items = await mgr.collectDue(clockMs);
    assert.deepEqual(items.map((i) => i.name), ["pc"]);
    mgr.markSent("pc", items[0].sig, clockMs);

    // +30s: PC manda; Workers varre mas job continua running (só s mudou) -> não reenvia
    clockMs += 15_000;
    workerJobs = [{ name: "task-a", acct: "agy", st: "running", s: 90, mt: clockMs }];
    items = await mgr.collectDue(clockMs);
    assert.deepEqual(items.map((i) => i.name), ["pc"]);
    mgr.markSent("pc", items[0].sig, clockMs);

    // +60s: PC manda; Agenda recalcula usando cache do ICS (sem novo fetch!), evento igual -> não reenvia
    clockMs += 30_000;
    items = await mgr.collectDue(clockMs);
    assert.deepEqual(items.map((i) => i.name), ["pc"]);
    assert.equal(icsFetches, 1);
    mgr.markSent("pc", items[0].sig, clockMs);

    // +90s: Workers muda de estado (running -> done) -> manda imediatamente!
    clockMs += 30_000;
    workerJobs = [{ name: "task-a", acct: "agy", st: "done", s: 120, mt: clockMs }];
    items = await mgr.collectDue(clockMs);
    assert.deepEqual(items.map((i) => i.name), ["pc", "workers"]);
    for (const it of items) mgr.markSent(it.name, it.sig, clockMs);

    // +300s (5 min desde t=0): Spend lê novamente (mesmo valor -> reenvio de 5 min), Agenda reenvia (5 min)
    clockMs += 210_000;
    items = await mgr.collectDue(clockMs);
    assert.deepEqual(
      items.map((i) => i.name),
      ["pc", "spend", "agenda"],
    );
    assert.equal(icsFetches, 1); // ainda no cache de 15 min
    for (const it of items) mgr.markSent(it.name, it.sig, clockMs);

    // +15 min (900s desde t=0): cache do ICS expira, busca novamente e sem eventos -> manda {"none":true} uma vez
    clockMs += 600_000;
    icsEvents = [];
    items = await mgr.collectDue(clockMs);
    const agendaItem = items.find((i) => i.name === "agenda");
    assert.ok(agendaItem);
    assert.equal(agendaItem.body.none, true);
    assert.equal(icsFetches, 2);
    for (const it of items) mgr.markSent(it.name, it.sig, clockMs);

    // +6 min depois: sem eventos continua -> NÃO reenvia {"none":true}
    clockMs += 360_000;
    items = await mgr.collectDue(clockMs);
    assert.equal(items.find((i) => i.name === "agenda"), undefined);
  });

  it("nunca vaza ics_url em logs quando fetchIcs falha e respeita config feeds.*", async () => {
    let clockMs = 1_764_800_000_000;
    const secretUrl = "https://calendar.example.com/private/super-secret-token-123.ics";
    const logger = createFakeLogger();

    const mgr = createFeedsManager({
      now: () => clockMs,
      logger,
      getConfig: () => ({
        url: "http://127.0.0.1:9999",
        token: "tok",
        icsUrl: secretUrl,
        feeds: { pc: false, workers: false, spend: false, agenda: true },
      }),
      fetchFn: async () => {
        throw new Error(`ENOTFOUND ${secretUrl}`);
      },
    });

    const items = await mgr.collectDue(clockMs);
    assert.deepEqual(items, []);
    assert.equal(logger.entries.length, 1);
    assert.equal(logger.entries[0].msg.includes(secretUrl), false);
    assert.equal(logger.entries[0].msg.includes("super-secret-token-123"), false);
  });
});

describe("Integração no serve: feeds, 404 pause, /status e elapsed_s no Stop", () => {
  it("envia feeds pela fila serial, pausa 30 min em 404, expõe idades em /status e manda elapsed_s no Stop", async () => {
    const configDir = makeTempDir("cfg-");
    const homeDir = makeTempDir("home-");
    let clockMs = 1_764_800_000_000;
    let pcStatus = 200;

    const device = await startFakeDevice((entry, finish) => {
      if (entry.url === "/api/desk/pc") {
        finish(pcStatus, pcStatus === 200 ? { ok: true } : { error: "not found" });
        return true;
      }
      return false;
    });

    const secretIcsUrl = "https://cal.example.com/secret/my-calendar.ics";
    saveConfig({ url: device.url, token: "tok-segredo" }, { configDir, homeDir });
    const rawCfg = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
    rawCfg.ics_url = secretIcsUrl;
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(rawCfg));

    const hub = await startHubServer({
      port: 0,
      configDir,
      homeDir,
      now: () => clockMs,
      limitsTickMs: 0,
      initialLimitsTick: false,
      feedsTickMs: 0,
      initialFeedsTick: false,
      sweepMs: 0,
      heartbeatMs: 0,
      samplePc: async (t) => ({
        cpu: 12,
        mem: { used_gb: 8, total_gb: 32 },
        gpu: null,
        at: Math.floor(t / 1000),
      }),
      scanWorkers: () => [],
      readAllSpend: async ({ now }) => ({ date: "2026-12-04", now, sources: [] }),
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          makeFakeIcs([
            {
              title: "Review",
              startS: Math.floor(clockMs / 1000) + 600,
              endS: Math.floor(clockMs / 1000) + 1800,
            },
          ]),
      }),
    });

    try {
      // 1. Primeiro tickFeeds envia os 4 feeds
      await hub.tickFeeds();
      await hub.flush();

      assert.equal(device.requests.filter((r) => r.url === "/api/desk/pc").length, 1);
      assert.equal(device.requests.filter((r) => r.url === "/api/desk/workers").length, 1);
      assert.equal(device.requests.filter((r) => r.url === "/api/desk/spend").length, 1);
      assert.equal(device.requests.filter((r) => r.url === "/api/desk/agenda").length, 1);

      // 2. /status mostra idade dos feeds
      clockMs += 20_000;
      const st = await requestJson(`http://127.0.0.1:${hub.port}/status`);
      assert.equal(st.status, 200);
      assert.equal(st.json.feeds.pc.age_s, 20);
      assert.equal(st.json.feeds.workers.age_s, 20);
      assert.equal(st.json.feeds.spend.age_s, 20);
      assert.equal(st.json.feeds.agenda.age_s, 20);

      // 3. PC retorna 404 -> pausa 30 min e loga uma vez
      pcStatus = 404;
      await hub.tickFeeds();
      await hub.flush();
      assert.equal(device.requests.filter((r) => r.url === "/api/desk/pc").length, 2);

      // +15s e +15m: PC NÃO tenta enviar (pausado 30 min)
      clockMs += 15_000;
      await hub.tickFeeds();
      await hub.flush();
      clockMs += 15 * 60_000;
      await hub.tickFeeds();
      await hub.flush();
      assert.equal(device.requests.filter((r) => r.url === "/api/desk/pc").length, 2);

      // +15m (passou 30 min): PC volta a enviar
      pcStatus = 200;
      clockMs += 15 * 60_000;
      await hub.tickFeeds();
      await hub.flush();
      assert.equal(device.requests.filter((r) => r.url === "/api/desk/pc").length, 3);

      // 4. UserPromptSubmit -> Stop envia elapsed_s no /hook
      await requestJson(`http://127.0.0.1:${hub.port}/event`, {
        method: "POST",
        body: { agent: "claude", event: "UserPromptSubmit", session: "s1", project: "desk" },
      });
      clockMs += 640_000;
      await requestJson(`http://127.0.0.1:${hub.port}/event`, {
        method: "POST",
        body: { agent: "claude", event: "Stop", session: "s1", project: "desk" },
      });
      await hub.flush();

      const hooks = device.requests.filter((r) => r.url.startsWith("/hook"));
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].json.event, "Stop");
      assert.equal(hooks[0].json.elapsed_s, 640);

      // Log tem só 1 aviso de 404 para pc e nunca vaza ics_url nem token
      const logText = fs.readFileSync(hub.logger.logPath, "utf8");
      const pauseMatches = logText.match(/feed pc pausado por 30 min/g) || [];
      assert.equal(pauseMatches.length, 1);
      assert.equal(logText.includes(secretIcsUrl), false);
      assert.equal(logText.includes("tok-segredo"), false);
    } finally {
      await hub.close();
      await device.close();
    }
  });
});
