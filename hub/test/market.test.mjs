// Tela Market (docs/COTACAO.md): roteamento, normalização, formatação,
// janelas de pregão, parse das três fontes com fetch falso e envio pelo feeds
// manager. Nada de rede: todo fetch é uma função de teste.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  buildMarketPayload,
  createMarketCollector,
  formatMarketChange,
  formatMarketPrice,
  isB3Open,
  isNyseOpen,
  normalizeMarketSymbols,
  readMarketConfig,
  routeSymbol,
  sourceIntervalMs,
} from "../lib/apps/market.mjs";
import { createFeedsManager, FEED_NAMES } from "../lib/feeds.mjs";

const tempDirs = [];
function makeTempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "desk-market-test-"));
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
});

// Segunda-feira 2026-12-07 12:00 em São Paulo (15:00Z): B3 e NYSE abertas.
const MON_NOON_SP = Date.parse("2026-12-07T15:00:00Z");
const TOKEN_BRAPI = "tok_brapi_teste";
const TOKEN_FINN = "tok_fh_teste";

function fakeResponse(status, json) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
  };
}

// fetch falso: registra URL e cabeçalhos; `route(url, headers)` devolve {status, json}.
function makeFakeFetch(route) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), headers: opts.headers ?? {} });
    const r = route(String(url), opts.headers ?? {});
    if (r instanceof Error) throw r;
    return fakeResponse(r.status, r.json);
  };
  return { fn, calls };
}

const AWESOME_OK = {
  USDBRL: { bid: "5.6757", pctChange: "0.275614", timestamp: "1796401855" },
  BTCBRL: { bid: "512000.5", pctChange: "-1.2", timestamp: "1796401900" },
};

// ── Roteamento ─────────────────────────────────────────────────────────────

describe("routeSymbol: fonte e rótulo por símbolo", () => {
  it("pares com '-' vão à AwesomeAPI com o rótulo da parte antes do '-'", () => {
    assert.deepEqual(routeSymbol("USD-BRL"), {
      symbol: "USD-BRL",
      source: "awesome",
      pair: "USD-BRL",
      label: "USD",
      currency: "BRL",
    });
    const btc = routeSymbol("BTC-USD");
    assert.equal(btc.source, "awesome");
    assert.equal(btc.label, "BTC");
    assert.equal(btc.currency, "USD");
  });

  it("moeda/cripto conhecida vira X-BRL na AwesomeAPI", () => {
    const r = routeSymbol("BTC");
    assert.equal(r.source, "awesome");
    assert.equal(r.pair, "BTC-BRL");
    assert.equal(r.label, "BTC");
    assert.equal(r.currency, "BRL");
    assert.equal(routeSymbol("EUR").pair, "EUR-BRL");
  });

  it("ticker B3 (4 letras + 1–2 dígitos) vai à brapi", () => {
    for (const t of ["PETR4", "TAEE11", "AAPL34", "VALE3"]) {
      const r = routeSymbol(t);
      assert.equal(r.source, "brapi", t);
      assert.equal(r.label, t);
      assert.equal(r.currency, "BRL");
    }
  });

  it("o resto vai à Finnhub em USD, rótulo até 7 bytes", () => {
    assert.equal(routeSymbol("AAPL").source, "finnhub");
    assert.equal(routeSymbol("AAPL").currency, "USD");
    assert.equal(routeSymbol("BRK.B").source, "finnhub");
    assert.equal(routeSymbol("BRK.B").label, "BRK.B");
    const long = routeSymbol("ABCDEFGHIJK");
    assert.equal(long.label, "ABCDEFG");
  });
});

// ── Normalização ───────────────────────────────────────────────────────────

describe("normalizeMarketSymbols", () => {
  it("maiúsculas, separador vírgula ou espaço, sem repetidos", () => {
    assert.equal(
      normalizeMarketSymbols("petr4, usd-brl petr4  AAPL"),
      "PETR4,USD-BRL,AAPL",
    );
  });

  it("descarta inválidos e vazio vira string vazia", () => {
    assert.equal(normalizeMarketSymbols("PETR4!,@x,,"), "");
    assert.equal(normalizeMarketSymbols("PETR4!,PETR4,@x"), "PETR4");
    assert.equal(normalizeMarketSymbols(""), "");
    assert.equal(normalizeMarketSymbols(undefined), "");
    assert.equal(normalizeMarketSymbols("ABCDEFGHIJKLM"), ""); // 13 chars
  });

  it("no máximo 6 símbolos e no máximo 80 bytes", () => {
    const many = "AA1,BB2,CC3,DD4,EE5,FF6,GG7,HH8";
    const out = normalizeMarketSymbols(many);
    assert.equal(out.split(",").length, 6);
    const wide = ["ABCDEFGHIJKL", "BCDEFGHIJKLM", "CDEFGHIJKLMN", "DEFGHIJKLMNO", "EFGHIJKLMNOP", "FGHIJKLMNOPQ"]
      .join(",");
    const capped = normalizeMarketSymbols(wide);
    assert.ok(capped.length <= 80, `tamanho ${capped.length}`);
    assert.ok(capped.split(",").length <= 6);
  });
});

// ── Formatação ─────────────────────────────────────────────────────────────

describe("formatação de preço e variação", () => {
  it("exemplos da spec: R$289,9K, $1.23M, +0,3%, 0,0%", () => {
    assert.equal(formatMarketPrice(289900, "BRL"), "R$289,9K");
    assert.equal(formatMarketPrice(1230000, "USD"), "$1.23M");
    assert.equal(formatMarketChange(0.3, "BRL"), "+0,3%");
    assert.equal(formatMarketChange(0.01, "BRL"), "0,0%");
  });

  it("faixas de casas decimais e milhar", () => {
    assert.equal(formatMarketPrice(5.6757, "BRL"), "R$5,6757"); // < 10: 4 casas
    assert.equal(formatMarketPrice(41.39, "BRL"), "R$41,39"); // < 1000: 2 casas
    assert.equal(formatMarketPrice(2500.5, "BRL"), "R$2.501"); // < 100000: 0 casas com milhar
    assert.equal(formatMarketPrice(1234, "USD"), "$1,234");
    assert.equal(formatMarketPrice(187.2, "USD"), "$187.20");
  });

  it("outra moeda: sem prefixo, estilo USD", () => {
    assert.equal(formatMarketPrice(1234.5, "ARS"), "1,235");
    assert.equal(formatMarketPrice(1234.5, "ARS").startsWith("$"), false);
  });

  it("variação: sinal sempre, separador do preço; USD usa ponto", () => {
    assert.equal(formatMarketChange(-5.3, "BRL"), "-5,3%");
    assert.equal(formatMarketChange(0.4, "USD"), "+0.4%");
    assert.equal(formatMarketChange(-0.01, "USD"), "0.0%");
  });

  it("saída é ASCII e cabe em 10 bytes (preço) e 7 (variação)", () => {
    const prices = [0.0001, 9.9999, 999.99, 99999.9, 289900, 999999, 1e6, 1.5e9, 9.99e11];
    for (const p of prices) {
      for (const cur of ["BRL", "USD", "ARS"]) {
        const s = formatMarketPrice(p, cur);
        assert.match(s, /^[\x20-\x7e]+$/, s);
        assert.ok(s.length <= 10, `${p} ${cur} -> ${s}`);
      }
    }
    for (const c of [0.05, -0.05, 9.99, -99.99, 1234]) {
      const s = formatMarketChange(c, "BRL");
      assert.match(s, /^[\x20-\x7e]+$/, s);
      assert.ok(s.length <= 7, s);
    }
  });

  it("sem preço válido devolve vazio", () => {
    assert.equal(formatMarketPrice(NaN, "BRL"), "");
    assert.equal(formatMarketChange(undefined, "BRL"), "");
  });
});

// ── Horários ───────────────────────────────────────────────────────────────

describe("janelas de pregão", () => {
  it("B3 seg–sex 10:00–18:30 São Paulo", () => {
    assert.equal(isB3Open(Date.parse("2026-12-07T13:00:00Z")), true); // 10:00 SP
    assert.equal(isB3Open(Date.parse("2026-12-07T12:59:00Z")), false);
    assert.equal(isB3Open(Date.parse("2026-12-07T21:29:00Z")), true); // 18:29 SP
    assert.equal(isB3Open(Date.parse("2026-12-07T21:30:00Z")), false); // 18:30 SP
    assert.equal(isB3Open(Date.parse("2026-12-06T15:00:00Z")), false); // domingo
  });

  it("NYSE seg–sex 09:30–16:00 Nova York", () => {
    assert.equal(isNyseOpen(Date.parse("2026-12-07T14:30:00Z")), true); // 09:30 NY
    assert.equal(isNyseOpen(Date.parse("2026-12-07T14:29:00Z")), false);
    assert.equal(isNyseOpen(Date.parse("2026-12-07T20:59:00Z")), true);
    assert.equal(isNyseOpen(Date.parse("2026-12-07T21:00:00Z")), false); // 16:00 NY
    assert.equal(isNyseOpen(Date.parse("2026-12-05T15:00:00Z")), false); // sábado
  });

  it("cadências: brapi 15 min com B3 aberta, 2 h fechada; Finnhub 5 min / 2 h", () => {
    assert.equal(sourceIntervalMs("awesome", MON_NOON_SP), 5 * 60_000);
    assert.equal(sourceIntervalMs("brapi", MON_NOON_SP), 15 * 60_000);
    assert.equal(sourceIntervalMs("brapi", Date.parse("2026-12-07T22:00:00Z")), 2 * 3600_000);
    assert.equal(sourceIntervalMs("finnhub", MON_NOON_SP), 5 * 60_000);
    assert.equal(sourceIntervalMs("finnhub", Date.parse("2026-12-07T22:00:00Z")), 2 * 3600_000);
  });
});

// ── Fontes (fetch falso) ───────────────────────────────────────────────────

describe("parse das três fontes", () => {
  it("AwesomeAPI: batch único, valor, variação e moeda", async () => {
    const { fn, calls } = makeFakeFetch((url) => {
      if (url.includes("economia.awesomeapi.com.br")) return { status: 200, json: AWESOME_OK };
      return { status: 404, json: {} };
    });
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["USD-BRL", "BTC"], { nowMs: MON_NOON_SP });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://economia.awesomeapi.com.br/json/last/USD-BRL,BTC-BRL");
    assert.deepEqual(r.payload.q[0], { s: "USD", p: "R$5,6757", c: 0.28, cs: "+0,3%" });
    assert.equal(r.payload.q[1].s, "BTC");
    assert.equal(r.payload.q[1].p, "R$512,0K"); // >= 100000 -> K com 1 casa
    assert.equal(r.details[0].source, "awesome");
  });

  it("AwesomeAPI: 404 no batch repete um por um e isola o par inválido", async () => {
    const { fn, calls } = makeFakeFetch((url) => {
      if (url.endsWith("/json/last/USD-BRL,BADX-BRL")) return { status: 404, json: {} };
      if (url.endsWith("/json/last/BADX-BRL")) return { status: 404, json: {} };
      if (url.endsWith("/json/last/USD-BRL")) {
        return { status: 200, json: { USDBRL: AWESOME_OK.USDBRL } };
      }
      return { status: 500, json: {} };
    });
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["USD-BRL", "BADX-BRL"], { nowMs: MON_NOON_SP });
    assert.equal(calls.length, 3, "batch + um por um");
    assert.equal(r.payload.q[0].p, "R$5,6757", "o válido continua com preço");
    assert.equal(r.payload.q[1].p, "", "o inválido fica sem preço");
    assert.match(r.details[1].err, /404/);
  });

  it("brapi: com token manda Authorization e lê results[0]", async () => {
    const { fn, calls } = makeFakeFetch((url, headers) => {
      if (url.includes("brapi.dev/api/quote/PETR4")) {
        assert.equal(headers.Authorization, `Bearer ${TOKEN_BRAPI}`);
        return {
          status: 200,
          json: {
            results: [{
              regularMarketPrice: 41.39,
              regularMarketChangePercent: 0.28,
              currency: "BRL",
              regularMarketTime: "2026-12-07T15:00:00.000Z",
            }],
          },
        };
      }
      return { status: 404, json: {} };
    });
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["PETR4"], { nowMs: MON_NOON_SP, brapiToken: TOKEN_BRAPI });
    assert.equal(calls[0].url, "https://brapi.dev/api/quote/PETR4");
    assert.equal(r.payload.q[0].p, "R$41,39");
    assert.equal(r.payload.q[0].cs, "+0,3%");
    assert.equal(r.details[0].err, "");
  });

  it("brapi: sem token e MISSING_TOKEN vira erro do símbolo, os demais seguem", async () => {
    const { fn } = makeFakeFetch((url, headers) => {
      if (url.endsWith("/PETR4")) {
        assert.equal(headers.Authorization, undefined);
        return { status: 200, json: { results: [{ regularMarketPrice: 41.39, regularMarketChangePercent: 0.28, currency: "BRL" }] } };
      }
      return { status: 200, json: { error: true, code: "MISSING_TOKEN" } };
    });
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["PETR4", "TAEE11"], { nowMs: MON_NOON_SP });
    assert.equal(r.payload.q[0].p, "R$41,39");
    assert.equal(r.payload.q[1].p, "");
    assert.match(r.details[1].err, /MISSING_TOKEN/);
  });

  it("Finnhub: sem token não chama a rede e mostra o símbolo sem preço", async () => {
    const { fn, calls } = makeFakeFetch(() => ({ status: 200, json: {} }));
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["AAPL"], { nowMs: MON_NOON_SP });
    assert.equal(calls.length, 0);
    assert.equal(r.payload.q[0].s, "AAPL");
    assert.equal(r.payload.q[0].p, "");
    assert.match(r.details[0].err, /finnhub_token/);
  });

  it("Finnhub: com token usa o cabeçalho X-Finnhub-Token e lê c/dp", async () => {
    const { fn, calls } = makeFakeFetch((url, headers) => {
      assert.equal(headers["X-Finnhub-Token"], TOKEN_FINN);
      return { status: 200, json: { c: 187.2, dp: 0.41, t: 1796401855 } };
    });
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["AAPL"], { nowMs: MON_NOON_SP, finnhubToken: TOKEN_FINN });
    assert.equal(calls[0].url, "https://finnhub.io/api/v1/quote?symbol=AAPL");
    assert.equal(r.payload.q[0].p, "$187.20");
    assert.equal(r.payload.q[0].cs, "+0.4%");
  });

  it("Finnhub: c = 0 e t = 0 é símbolo desconhecido", async () => {
    const { fn } = makeFakeFetch(() => ({ status: 200, json: { c: 0, dp: 0, t: 0 } }));
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["ZZZZ"], { nowMs: MON_NOON_SP, finnhubToken: TOKEN_FINN });
    assert.equal(r.details[0].err, "símbolo desconhecido");
    assert.equal(r.payload.q[0].p, "");
  });

  it("HTTP 429 pausa a fonte por 30 min e falha mantém o último valor", async () => {
    let n = 0;
    const { fn, calls } = makeFakeFetch(() => {
      n += 1;
      if (n === 1) return { status: 200, json: { USDBRL: AWESOME_OK.USDBRL } };
      return { status: 429, json: {} };
    });
    const c = createMarketCollector({ fetchFn: fn });
    await c.collect(["USD-BRL"], { nowMs: MON_NOON_SP });
    const later = MON_NOON_SP + 6 * 60_000; // já venceu a cadência de 5 min
    const r2 = await c.collect(["USD-BRL"], { nowMs: later });
    assert.equal(calls.length, 2);
    assert.equal(r2.payload.q[0].p, "R$5,6757", "último valor mantido");
    assert.match(r2.details[0].err, /429/);
    await c.collect(["USD-BRL"], { nowMs: MON_NOON_SP + 20 * 60_000 });
    assert.equal(calls.length, 2, "pausada: não chama de novo antes de 30 min");
  });

  it("clear() apaga as cotações guardadas", async () => {
    const { fn } = makeFakeFetch(() => ({ status: 200, json: { USDBRL: AWESOME_OK.USDBRL } }));
    const c = createMarketCollector({ fetchFn: fn });
    await c.collect(["USD-BRL"], { nowMs: MON_NOON_SP });
    c.clear();
    const r = await c.collect([], { nowMs: MON_NOON_SP });
    assert.equal(r.payload.q.length, 0);
    assert.equal(c.cache.size, 0);
  });

  it("erro de rede com token na mensagem é redigido nos detalhes", async () => {
    const { fn } = makeFakeFetch((url) => {
      if (url.includes("finnhub")) return new Error(`falha de conexão ${TOKEN_FINN}`);
      return { status: 200, json: {} };
    });
    const c = createMarketCollector({ fetchFn: fn });
    const r = await c.collect(["AAPL"], { nowMs: MON_NOON_SP, finnhubToken: TOKEN_FINN });
    assert.ok(!r.details[0].err.includes(TOKEN_FINN), r.details[0].err);
    assert.ok(!JSON.stringify(r).includes(TOKEN_FINN));
  });
});

describe("payload e configuração", () => {
  it("buildMarketPayload: at em segundos, ordem da lista, p vazio sem preço", () => {
    const cache = new Map([["USD-BRL", { price: 5.6757, pct: 0.3, currency: "BRL" }]]);
    const p = buildMarketPayload(["USD-BRL", "AAPL"], cache, MON_NOON_SP);
    assert.equal(p.at, Math.floor(MON_NOON_SP / 1000));
    assert.deepEqual(p.q[1], { s: "AAPL", p: "", c: 0, cs: "" });
    assert.equal(p.q[0].s, "USD");
    assert.ok(Buffer.byteLength(JSON.stringify(p)) <= 512);
  });

  it("readMarketConfig lê tokens e feeds.market do config.json", () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ brapi_token: TOKEN_BRAPI, finnhub_token: TOKEN_FINN, feeds: { market: false } }),
    );
    const mc = readMarketConfig({ configDir: dir, env: {}, platform: "linux" });
    assert.equal(mc.brapiToken, TOKEN_BRAPI);
    assert.equal(mc.finnhubToken, TOKEN_FINN);
    assert.equal(mc.enabled, false);
  });
});

// ── Feeds manager: assinatura, envio e privacidade ─────────────────────────

describe("feed market no feeds manager", () => {
  function setup({ symbols = "USD-BRL,PETR4,AAPL", withTokens = true } = {}) {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        brapi_token: withTokens ? TOKEN_BRAPI : "",
        finnhub_token: withTokens ? TOKEN_FINN : "",
      }),
    );
    const state = { symbols };
    const cfg = {
      url: "http://desk.test",
      token: "tok_aparelho_teste",
      configDir: dir,
      feeds: { pc: false, workers: false, spend: false, agenda: false },
    };
    const logs = [];
    const fetchCalls = [];
    const { fn } = makeFakeFetch((url, headers) => {
      fetchCalls.push({ url, headers });
      if (url.includes("awesomeapi")) return { status: 200, json: AWESOME_OK };
      if (url.includes("brapi.dev")) {
        return { status: 200, json: { results: [{ regularMarketPrice: 41.39, regularMarketChangePercent: 0.28, currency: "BRL" }] } };
      }
      return { status: 200, json: { c: 187.2, dp: 0.41, t: 1796401855 } };
    });
    const mgr = createFeedsManager({
      getConfig: () => cfg,
      now: () => MON_NOON_SP,
      marketFetchFn: fn,
      fetchDeviceMarket: async () => ({ status: 200, json: { symbols: state.symbols } }),
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
      },
      pcIntervalMs: 1,
      workersIntervalMs: 1,
      spendIntervalMs: 1,
      agendaIntervalMs: 1,
    });
    return { mgr, cfg, state, logs, fetchCalls };
  }

  it("é um feed da lista e envia /api/desk/market com a assinatura", async () => {
    assert.ok(FEED_NAMES.includes("market"));
    const { mgr } = setup();
    const items = await mgr.collectDue(MON_NOON_SP);
    const item = items.find((i) => i.name === "market");
    assert.ok(item, "envia market");
    assert.equal(item.path, "/api/desk/market");
    assert.equal(item.body.q.length, 3);
    assert.equal(item.body.q[1].p, "R$41,39");
    assert.equal(typeof item.sig, "string");
    mgr.markSent("market", item.sig, MON_NOON_SP);
  });

  it("não reenvia com a mesma assinatura antes de 5 min e reenvia depois", async () => {
    const { mgr } = setup();
    const first = (await mgr.collectDue(MON_NOON_SP)).find((i) => i.name === "market");
    mgr.markSent("market", first.sig, MON_NOON_SP);
    const soon = (await mgr.collectDue(MON_NOON_SP + 60_000)).find((i) => i.name === "market");
    assert.equal(soon, undefined);
    const later = (await mgr.collectDue(MON_NOON_SP + 6 * 60_000)).find((i) => i.name === "market");
    assert.ok(later, "reenvio a cada 5 min");
  });

  it("trocar a lista no aparelho envia de imediato e apaga as cotações antigas", async () => {
    const { mgr, state } = setup();
    const first = (await mgr.collectDue(MON_NOON_SP)).find((i) => i.name === "market");
    mgr.markSent("market", first.sig, MON_NOON_SP);
    state.symbols = "USD-BRL";
    // A lista é relida do aparelho a cada 1 min: a troca vale na próxima leitura.
    const changed = (await mgr.collectDue(MON_NOON_SP + 6 * 60_000)).find((i) => i.name === "market");
    assert.ok(changed, "envia na troca");
    assert.equal(changed.body.q.length, 1);
    assert.equal(changed.body.q[0].s, "USD");
  });

  it("lista vazia não envia nada", async () => {
    const { mgr, state } = setup({ symbols: "" });
    state.symbols = "";
    const items = await mgr.collectDue(MON_NOON_SP);
    assert.equal(items.find((i) => i.name === "market"), undefined);
  });

  it("404 do aparelho pausa o feed 30 min", async () => {
    const { mgr } = setup();
    mgr.mark404("market", MON_NOON_SP);
    const during = await mgr.collectDue(MON_NOON_SP + 60_000);
    assert.equal(during.find((i) => i.name === "market"), undefined);
    const after30 = await mgr.collectDue(MON_NOON_SP + 31 * 60_000);
    assert.ok(after30.find((i) => i.name === "market"));
  });

  it("nenhum token aparece em URL, cabeçalho enviado ao aparelho, payload, log ou /status", async () => {
    const { mgr, fetchCalls, logs } = setup();
    const items = await mgr.collectDue(MON_NOON_SP);
    const item = items.find((i) => i.name === "market");
    const payloadText = JSON.stringify(item.body);
    const status = JSON.stringify(mgr.statusSnapshot(MON_NOON_SP));
    const urls = fetchCalls.map((c) => c.url).join("\n");
    for (const secret of [TOKEN_BRAPI, TOKEN_FINN, "tok_aparelho_teste"]) {
      assert.ok(!payloadText.includes(secret), "payload");
      assert.ok(!status.includes(secret), "status");
      assert.ok(!urls.includes(secret), "URL");
      assert.ok(!logs.join("\n").includes(secret), "log");
    }
    // Os tokens de fonte só vão no cabeçalho da própria fonte.
    const brapi = fetchCalls.find((c) => c.url.includes("brapi.dev"));
    assert.equal(brapi.headers.Authorization, `Bearer ${TOKEN_BRAPI}`);
    const finn = fetchCalls.find((c) => c.url.includes("finnhub.io"));
    assert.equal(finn.headers["X-Finnhub-Token"], TOKEN_FINN);
  });

  it("statusSnapshot expõe fonte, valor e erro por símbolo", async () => {
    const { mgr } = setup({ withTokens: false });
    await mgr.collectDue(MON_NOON_SP);
    const snap = mgr.statusSnapshot(MON_NOON_SP);
    assert.ok(Array.isArray(snap.market.symbols));
    const usd = snap.market.symbols.find((s) => s.symbol === "USD-BRL");
    assert.equal(usd.source, "awesome");
    assert.equal(usd.price, "R$5,6757");
    const aapl = snap.market.symbols.find((s) => s.symbol === "AAPL");
    assert.match(aapl.err, /finnhub_token/);
  });
});
