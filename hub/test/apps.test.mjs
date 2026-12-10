import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { runAgenda, runPc } from "../lib/apps/cmd.mjs";
import {
  buildAgendaPayload,
  fetchIcs,
  nextEvent,
  parseIcs,
} from "../lib/apps/ics.mjs";
import { buildPcPayload, samplePc } from "../lib/apps/pc.mjs";
import { loadConfig } from "../lib/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TESTDATA_ICS = path.resolve(__dirname, "..", "testdata", "ics");

function makeStream() {
  let buf = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString("utf8");
      cb();
    },
  });
  return {
    stream,
    text: () => buf,
  };
}

describe("Coletor PC (hub/lib/apps/pc.mjs)", () => {
  it("calcula CPU por diferença de os.cpus(), memória e GPU nvidia-smi", async () => {
    const cpuSamples = [
      [
        { times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } },
        { times: { user: 200, nice: 0, sys: 100, idle: 700, irq: 0 } },
      ],
      [
        { times: { user: 250, nice: 0, sys: 100, idle: 1050, irq: 0 } },
        { times: { user: 300, nice: 0, sys: 150, idle: 950, irq: 0 } },
      ],
    ];
    let cpuCalls = 0;

    const sample = await samplePc({
      intervalMs: 0,
      cpusFn: () => cpuSamples[cpuCalls++],
      totalmemFn: () => 32 * 1024 ** 3,
      freememFn: () => 10.6 * 1024 ** 3,
      execFileFn: (_file, _args, _opts, cb) => {
        cb(null, "12, 3174, 12288, 51\n", "");
      },
      now: () => 1_700_000_000_123,
    });

    // Core 0: dt=400, di=200 (50% busy). Core 1: dt=400, di=250 (37.5% busy). Média: 43.75% -> 44%
    assert.equal(sample.cpu, 44);
    assert.deepEqual(sample.mem, { used_gb: 21.4, total_gb: 32 });
    assert.deepEqual(sample.gpu, {
      util: 12,
      mem_used_gb: 3.1,
      mem_total_gb: 12,
      temp_c: 51,
    });
    assert.equal(sample.at, 1_700_000_000);

    const payload = buildPcPayload(sample);
    const json = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(json, "utf8") <= 256);
    assert.deepEqual(payload, sample);
  });

  it("retorna gpu: null sem erro quando nvidia-smi não existe", async () => {
    const cpus = [{ times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } }];
    let call = 0;
    const sample = await samplePc({
      intervalMs: 0,
      cpusFn: () => {
        call++;
        return call === 1
          ? cpus
          : [{ times: { user: 200, nice: 0, sys: 0, idle: 1000, irq: 0 } }];
      },
      totalmemFn: () => 16 * 1024 ** 3,
      freememFn: () => 8 * 1024 ** 3,
      execFileFn: (_file, _args, _opts, cb) => {
        const err = new Error("spawn nvidia-smi ENOENT");
        err.code = "ENOENT";
        cb(err, "", "");
      },
      now: () => 1_700_000_100_000,
    });

    assert.equal(sample.cpu, 50);
    assert.equal(sample.gpu, null);
    assert.deepEqual(sample.mem, { used_gb: 8, total_gb: 16 });
  });
});

describe("Parser ICS e Agenda (hub/lib/apps/ics.mjs)", () => {
  it("lê basic.ics (America/Sao_Paulo, UTC, flutuante, dobrada, cancelado e dia inteiro)", () => {
    const ics = fs.readFileSync(path.join(TESTDATA_ICS, "basic.ics"), "utf8");
    const events = parseIcs(ics);

    // all-day e cancelled são ignorados; restam 3 eventos
    assert.equal(events.length, 3);
    assert.equal(
      events[0].title,
      "Reunião de Arquitetura e Planejamento Trimestral",
    );
    // 2026-12-04T09:30:00 America/Sao_Paulo (UTC-3) == 12:30:00Z
    assert.equal(events[0].start, Date.UTC(2026, 11, 4, 12, 30, 0) / 1000);
    assert.equal(events[0].end, Date.UTC(2026, 11, 4, 13, 0, 0) / 1000);

    // 15 min antes do evento de 09:30 BRT (12:15Z)
    const nowBefore = Date.UTC(2026, 11, 4, 12, 15, 0) / 1000;
    const upcoming = nextEvent(events, nowBefore);
    assert.equal(upcoming.ongoing, false);
    assert.equal(upcoming.start, Date.UTC(2026, 11, 4, 12, 30, 0) / 1000);

    const payload = buildAgendaPayload(upcoming, nowBefore);
    assert.equal(payload.title, "Reunião de Arquitetura e Pla");
    assert.ok(payload.title.length <= 28);
    assert.ok(Buffer.byteLength(payload.title, "utf8") <= 40);
    assert.equal(payload.in_s, 900);
    assert.equal(payload.ongoing, false);
    assert.equal(payload.at, nowBefore);

    // Durante o evento (12:40Z -> ongoing)
    const nowDuring = Date.UTC(2026, 11, 4, 12, 40, 0) / 1000;
    const ongoing = nextEvent(events, nowDuring);
    assert.equal(ongoing.ongoing, true);
    assert.equal(buildAgendaPayload(ongoing, nowDuring).in_s, 0);

    // Depois do evento (14:00Z -> próximo é Sync UTC às 15:00Z)
    const nowAfter = Date.UTC(2026, 11, 4, 14, 0, 0) / 1000;
    const nextUtc = nextEvent(events, nowAfter);
    assert.equal(nextUtc.title, "Sync UTC");
    assert.equal(nextUtc.ongoing, false);
  });

  it("expande RRULE semanal com BYDAY, COUNT e EXDATE, e diário com UNTIL", () => {
    const ics = fs.readFileSync(
      path.join(TESTDATA_ICS, "recurring.ics"),
      "utf8",
    );
    const events = parseIcs(ics);
    assert.equal(events.length, 2);

    // 2026-12-08 12:00Z (terça): quarta 2026-12-09 está em EXDATE, então o próximo é sexta 2026-12-11 09:00 BRT (12:00Z) — mas > 24h!
    const tue = Date.UTC(2026, 11, 8, 12, 0, 0) / 1000;
    assert.equal(nextEvent(events, tue), null);

    // 2026-12-10 15:00Z (quinta): sexta 2026-12-11 09:00 BRT (12:00Z) está dentro de 24 h
    const thu = Date.UTC(2026, 11, 10, 15, 0, 0) / 1000;
    const friEv = nextEvent(events, thu);
    assert.equal(friEv.title, "Daily do Time");
    assert.equal(friEv.start, Date.UTC(2026, 11, 11, 12, 0, 0) / 1000);

    // Daily INTERVAL=2 com UNTIL=2026-12-06T23:59:59Z: 01, 03, 05 dez às 18:00Z
    const dec5 = Date.UTC(2026, 11, 5, 17, 0, 0) / 1000;
    const dailyEv = nextEvent(events, dec5);
    assert.equal(dailyEv.title, "Check-in Diário");
    assert.equal(dailyEv.start, Date.UTC(2026, 11, 5, 18, 0, 0) / 1000);
  });

  it("cacheia fetchIcs por 15 min e nunca vaza a URL secreta em erros", async () => {
    const secretUrl = "https://calendar.example.com/private/secret-token-xyz/basic.ics";
    const cache = { url: "", fetchedAt: 0, text: "" };
    let fetches = 0;
    let fakeNow = 1_000_000;

    const okFetch = async () => {
      fetches++;
      return {
        ok: true,
        status: 200,
        text: async () => "BEGIN:VCALENDAR\nEND:VCALENDAR\n",
      };
    };

    await fetchIcs(secretUrl, { fetchFn: okFetch, cache, now: () => fakeNow });
    fakeNow += 5 * 60 * 1000;
    await fetchIcs(secretUrl, { fetchFn: okFetch, cache, now: () => fakeNow });
    assert.equal(fetches, 1);

    fakeNow += 11 * 60 * 1000;
    await fetchIcs(secretUrl, { fetchFn: okFetch, cache, now: () => fakeNow });
    assert.equal(fetches, 2);

    // Erro de rede contendo a URL secreta não pode vazar
    await assert.rejects(
      () =>
        fetchIcs(secretUrl, {
          cache: { url: "", fetchedAt: 0, text: "" },
          fetchFn: async () => {
            throw new Error(`request to ${secretUrl} failed`);
          },
        }),
      (err) => {
        assert.equal(err.message.includes("secret-token-xyz"), false);
        assert.equal(err.message.includes(secretUrl), false);
        return true;
      },
    );
  });
});

describe("Comandos CLI `pc` e `agenda`", () => {
  it("runPc --json imprime payload válido <= 256 B", async () => {
    const out = makeStream();
    const code = await runPc(["--json"], {
      stdout: out.stream,
      intervalMs: 0,
      cpusFn: () => [{ times: { user: 10, nice: 0, sys: 5, idle: 85, irq: 0 } }],
      totalmemFn: () => 8 * 1024 ** 3,
      freememFn: () => 4 * 1024 ** 3,
      execFileFn: (_f, _a, _o, cb) => cb(new Error("no gpu")),
      now: () => 1_700_000_000_000,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out.text());
    assert.equal(parsed.gpu, null);
    assert.equal(parsed.mem.total_gb, 8);
    assert.ok(Buffer.byteLength(JSON.stringify(parsed), "utf8") <= 256);
  });

  it("runAgenda sem ics_url explica como configurar no config.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-hub-apps-"));
    try {
      const out = makeStream();
      const err = makeStream();
      const code = await runAgenda([], {
        stdout: out.stream,
        stderr: err.stream,
        configDir: tmpDir,
      });
      assert.equal(code, 1);
      assert.match(err.text(), /ics_url/);
      assert.match(err.text(), /config\.json/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runAgenda --json lê ics_url do config.json e devolve próximo evento", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-hub-apps-"));
    const secretUrl = "https://cal.example.com/private/abc123secret/cal.ics";
    try {
      fs.writeFileSync(
        path.join(tmpDir, "config.json"),
        JSON.stringify({ ics_url: secretUrl }),
        "utf8",
      );
      assert.equal(loadConfig({ configDir: tmpDir }).icsUrl, secretUrl);

      const icsText = fs.readFileSync(
        path.join(TESTDATA_ICS, "basic.ics"),
        "utf8",
      );
      const out = makeStream();
      const err = makeStream();
      const code = await runAgenda(["--json"], {
        stdout: out.stream,
        stderr: err.stream,
        configDir: tmpDir,
        cache: { url: "", fetchedAt: 0, text: "" },
        now: () => Date.UTC(2026, 11, 4, 12, 15, 0),
        fetchFn: async () => ({
          ok: true,
          status: 200,
          text: async () => icsText,
        }),
      });
      assert.equal(code, 0);
      assert.equal(err.text(), "");
      const parsed = JSON.parse(out.text());
      assert.equal(parsed.title, "Reunião de Arquitetura e Pla");
      assert.equal(parsed.in_s, 900);
      assert.equal(out.text().includes(secretUrl), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
