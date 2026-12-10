import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PassThrough } from "node:stream";
import { main as cliMain } from "../desk-hub.mjs";
import { saveConfig } from "../lib/config.mjs";
import {
  parseLocalCountdownEpoch,
  runRoutineCommand,
  sanitizeNoteText,
} from "../lib/routine-cmd.mjs";

const tempDirs = [];
const servers = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-hub-routine-"));
  tempDirs.push(dir);
  return dir;
}

function makeCaptureStream() {
  const stream = new PassThrough();
  let buf = "";
  stream.on("data", (c) => {
    buf += c.toString("utf8");
  });
  return {
    stream,
    read: () => buf,
  };
}

async function startFakeDevice({ statusOverride = null, routineResponse = null } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let json = null;
      if (raw) {
        try {
          json = JSON.parse(raw);
        } catch {
          json = null;
        }
      }
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        json,
      });

      if (statusOverride) {
        res.writeHead(statusOverride, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const payload =
        routineResponse ?? {
          ok: true,
          mode: "focus",
          remaining_s: 1495,
          label: "deep work",
          cycle: true,
          round: 2,
          note: "Volto ja",
          meeting: true,
          countdown: { label: "ferias", at: 1798156800, days_left: 21 },
        };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, requests };
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise((resolve) => s.close(resolve));
  }
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Comandos da rotina (hub/lib/routine-cmd.mjs)", () => {
  it("foco: envia padrão (25, cycle:true) e opções customizadas com --sem-ciclo", async () => {
    const configDir = makeTempDir();
    const token = "tok_rotina_secreto_12345";
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token }, { configDir });

    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const code1 = await runRoutineCommand("foco", [], {
      configDir,
      stdout: out1.stream,
      stderr: err1.stream,
    });
    assert.equal(code1, 0);
    assert.equal(err1.read(), "");
    assert.match(out1.read(), /25 min/);

    const out2 = makeCaptureStream();
    const err2 = makeCaptureStream();
    const code2 = await runRoutineCommand(
      "foco",
      ["50", "api", "--sem-ciclo"],
      {
        configDir,
        stdout: out2.stream,
        stderr: err2.stream,
      },
    );
    assert.equal(code2, 0);
    assert.equal(err2.read(), "");
    assert.match(out2.read(), /50 min/);

    assert.equal(dev.requests.length, 2);
    assert.equal(dev.requests[0].method, "POST");
    assert.equal(dev.requests[0].url, "/api/desk/routine");
    assert.equal(dev.requests[0].headers.authorization, `Bearer ${token}`);
    assert.deepEqual(dev.requests[0].json, {
      mode: "focus",
      minutes: 25,
      label: "",
      cycle: true,
    });
    assert.deepEqual(dev.requests[1].json, {
      mode: "focus",
      minutes: 50,
      label: "api",
      cycle: false,
    });
  });

  it("timer e parar: enviam payloads corretos e validam minutos (1..180)", async () => {
    const configDir = makeTempDir();
    const token = "tok_timer_secreto_999";
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token }, { configDir });

    const out = makeCaptureStream();
    const err = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("timer", ["15", "cafe"], {
        configDir,
        stdout: out.stream,
        stderr: err.stream,
      }),
      0,
    );
    assert.equal(
      await runRoutineCommand("parar", [], {
        configDir,
        stdout: out.stream,
        stderr: err.stream,
      }),
      0,
    );

    assert.deepEqual(dev.requests[0].json, {
      mode: "timer",
      minutes: 15,
      label: "cafe",
    });
    assert.deepEqual(dev.requests[1].json, { mode: "off" });

    // Argumentos inválidos -> código 2 sem chamar aparelho
    for (const bad of [
      ["foco", ["0"]],
      ["foco", ["181"]],
      ["foco", ["abc"]],
      ["foco", ["25.5"]],
      ["foco", ["--desconhecida"]],
      ["timer", []],
      ["timer", ["0"]],
      ["timer", ["200"]],
      ["parar", ["extra"]],
    ]) {
      const e = makeCaptureStream();
      const c = await runRoutineCommand(bad[0], bad[1], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: e.stream,
      });
      assert.equal(c, 2, `Esperado código 2 para ${bad[0]} ${bad[1].join(" ")}`);
      assert.ok(e.read().length > 0);
    }
    assert.equal(dev.requests.length, 2);
  });

  it("recado: mantém acentos, troca pontuação com aviso e rejeita >39 bytes ou emoji", async () => {
    const configDir = makeTempDir();
    const token = "tok_recado_secreto";
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token }, { configDir });

    // ASCII + ° + · sem aviso
    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("recado", ["23° · em foco"], {
        configDir,
        stdout: out1.stream,
        stderr: err1.stream,
      }),
      0,
    );
    assert.equal(err1.read(), "");
    assert.deepEqual(dev.requests[0].json, { text: "23° · em foco" });

    // Acentos do português ficam, sem aviso; travessão vira "-" com aviso
    const err2 = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("recado", ["Reunião às 15h, atenção!"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: err2.stream,
      }),
      0,
    );
    assert.equal(err2.read(), "");
    assert.deepEqual(dev.requests[1].json, { text: "Reunião às 15h, atenção!" });
    const err2b = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("recado", ["Almoço — volto às 14h"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: err2b.stream,
      }),
      0,
    );
    assert.match(err2b.read(), /caracteres trocados/i);
    assert.deepEqual(dev.requests[2].json, { text: "Almoço - volto às 14h" });

    // recado off -> ""
    const out3 = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("recado", ["off"], {
        configDir,
        stdout: out3.stream,
        stderr: makeCaptureStream().stream,
      }),
      0,
    );
    assert.equal(dev.requests[3].url, "/api/desk/note");
    assert.deepEqual(dev.requests[3].json, { text: "" });

    // > 39 bytes e emoji -> código 2 (letra acentuada conta 2 bytes)
    assert.equal(sanitizeNoteText("a".repeat(39)).ok, true);
    assert.equal(sanitizeNoteText("a".repeat(40)).ok, false);
    assert.equal(sanitizeNoteText("ç".repeat(19) + "a").ok, true);
    assert.equal(sanitizeNoteText("ç".repeat(20)).ok, false);
    assert.equal(sanitizeNoteText("中文").ok, false);
    assert.equal(sanitizeNoteText("foco 🚀").ok, false);
    assert.equal(
      await runRoutineCommand("recado", ["a".repeat(41)], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      2,
    );
    assert.equal(
      await runRoutineCommand("recado", ["foco 🚀"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      2,
    );
  });

  it("reuniao: envia on/off e rejeita argumento inválido com código 2", async () => {
    const configDir = makeTempDir();
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token: "tok_reuniao" }, { configDir });

    assert.equal(
      await runRoutineCommand("reuniao", ["on"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      0,
    );
    assert.equal(
      await runRoutineCommand("reuniao", ["off"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      0,
    );
    assert.equal(dev.requests[0].url, "/api/desk/meeting");
    assert.deepEqual(dev.requests[0].json, { on: true });
    assert.deepEqual(dev.requests[1].json, { on: false });

    assert.equal(
      await runRoutineCommand("reuniao", ["talvez"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      2,
    );
  });

  it("contagem: converte data/hora local para epoch, suporta off e rejeita data inválida", async () => {
    const configDir = makeTempDir();
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token: "tok_contagem" }, { configDir });

    const expectedEpoch = Math.floor(
      new Date(2026, 11, 25, 14, 30, 0, 0).getTime() / 1000,
    );
    assert.equal(
      await runRoutineCommand("contagem", ["ferias", "2026-12-25T14:30"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      0,
    );
    assert.equal(dev.requests[0].url, "/api/desk/countdown");
    assert.deepEqual(dev.requests[0].json, {
      label: "ferias",
      at: expectedEpoch,
    });

    assert.equal(
      await runRoutineCommand("contagem", ["off"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      0,
    );
    assert.deepEqual(dev.requests[1].json, { label: "", at: 0 });

    assert.equal(parseLocalCountdownEpoch("2026-02-30").ok, false);
    assert.equal(parseLocalCountdownEpoch("25/12/2026").ok, false);
    assert.equal(
      await runRoutineCommand("contagem", ["ferias", "2026-02-30"], {
        configDir,
        stdout: makeCaptureStream().stream,
        stderr: makeCaptureStream().stream,
      }),
      2,
    );
  });

  it("rotina: consulta GET /api/desk/routine e imprime estado legível", async () => {
    const configDir = makeTempDir();
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token: "tok_rotina_get" }, { configDir });

    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const code = await runRoutineCommand("rotina", [], {
      configDir,
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.equal(code, 0);
    assert.equal(err.read(), "");
    assert.equal(dev.requests[0].method, "GET");
    assert.equal(dev.requests[0].url, "/api/desk/routine");

    const text = out.read();
    assert.match(text, /focus/);
    assert.match(text, /24m 55s/);
    assert.match(text, /Volto ja/);
    assert.match(text, /ligada/);
    assert.match(text, /ferias/);
  });

  it("aparelho 401, fora do ar ou sem config: retorna código 1 sem vazar o token", async () => {
    const token = "tok_super_secreto_nao_imprimir_999";

    // 1. Sem configuração
    const emptyDir = makeTempDir();
    const errEmpty = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("rotina", [], {
        configDir: emptyDir,
        stdout: makeCaptureStream().stream,
        stderr: errEmpty.stream,
      }),
      1,
    );
    assert.match(errEmpty.read(), /não configurado/i);

    // 2. HTTP 401
    const dir401 = makeTempDir();
    const dev401 = await startFakeDevice({ statusOverride: 401 });
    saveConfig({ url: dev401.url, token }, { configDir: dir401 });
    const out401 = makeCaptureStream();
    const err401 = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("parar", [], {
        configDir: dir401,
        stdout: out401.stream,
        stderr: err401.stream,
      }),
      1,
    );
    assert.match(err401.read(), /401/);
    assert.ok(!out401.read().includes(token));
    assert.ok(!err401.read().includes(token));

    // 3. Aparelho fora do ar (porta fechada)
    const dirDown = makeTempDir();
    saveConfig({ url: "http://127.0.0.1:1", token }, { configDir: dirDown });
    const outDown = makeCaptureStream();
    const errDown = makeCaptureStream();
    assert.equal(
      await runRoutineCommand("rotina", [], {
        configDir: dirDown,
        stdout: outDown.stream,
        stderr: errDown.stream,
        timeoutMs: 500,
      }),
      1,
    );
    assert.ok(errDown.read().length > 0);
    assert.ok(!outDown.read().includes(token));
    assert.ok(!errDown.read().includes(token));
  });

  it("CLI main(): despacha comandos de rotina usando DESK_HUB_HOME", async () => {
    const configDir = makeTempDir();
    const dev = await startFakeDevice();
    saveConfig({ url: dev.url, token: "tok_cli_main" }, { configDir });

    const prev = process.env.DESK_HUB_HOME;
    process.env.DESK_HUB_HOME = configDir;
    try {
      const code = await cliMain(["parar"]);
      assert.equal(code, 0);
      assert.equal(dev.requests.length, 1);
      assert.deepEqual(dev.requests[0].json, { mode: "off" });
    } finally {
      if (prev === undefined) delete process.env.DESK_HUB_HOME;
      else process.env.DESK_HUB_HOME = prev;
    }
  });
});
