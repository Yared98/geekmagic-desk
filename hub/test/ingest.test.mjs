import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { translateGrok, translateHook } from "../lib/adapters.mjs";
import { runHook, runKey, runLan } from "../lib/commands.mjs";
import {
  addIngestKey,
  loadConfig,
  saveConfig,
} from "../lib/config.mjs";
import { requestJson } from "../lib/http.mjs";
import { INGEST_RATE_LIMIT, matchIngestKey, startHubServer } from "../lib/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_TMP_ROOT = path.resolve(__dirname, "..", "..", "tmp");
const GROK_DIR = path.resolve(__dirname, "..", "testdata", "grok");
const PS_SCRIPT = path.resolve(__dirname, "..", "remote", "desk-grok-hook.ps1");
const DESK_HUB_MJS = path.resolve(__dirname, "..", "desk-hub.mjs");

const tempDirs = [];

function makeTempDir(prefix = "hub-ingest-") {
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

function sample(name) {
  return JSON.parse(fs.readFileSync(path.join(GROK_DIR, `${name}.json`), "utf8"));
}

function sampleText(name) {
  return fs.readFileSync(path.join(GROK_DIR, `${name}.json`), "utf8");
}

async function startFakeDevice() {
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
      requests.push({ method: req.method, url: req.url, headers: req.headers, bodyText, json });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Sobe o Hub com listener de LAN em 127.0.0.1, portas livres e config temporária. */
async function startIngestHub({ keys = ["trabalho"], lanBind = "127.0.0.1", device, extra = {} } = {}) {
  const configDir = makeTempDir();
  if (device) saveConfig({ url: device.url, token: "tok_do_aparelho_123456" }, { configDir });
  const keyMap = {};
  for (const name of keys) keyMap[name] = addIngestKey(name, { configDir });
  const hub = await startHubServer({
    port: 0,
    configDir,
    lanBind,
    lanPort: 0,
    debounceMs: 20,
    heartbeatMs: 0,
    sweepMs: 0,
    ...extra,
  });
  return {
    hub,
    configDir,
    keyMap,
    ingestUrl: hub.lan ? `http://127.0.0.1:${hub.lan.port}` : null,
    hubUrl: `http://127.0.0.1:${hub.port}`,
  };
}

function postIngest(ctx, body, key, { rawBody } = {}) {
  const headers = {};
  if (key !== undefined) headers["X-Desk-Key"] = key;
  return requestJson(`${ctx.ingestUrl}/ingest`, {
    method: "POST",
    headers,
    body: rawBody ?? body,
    timeoutMs: 2000,
  });
}

const goodEvent = (over = {}) => ({
  agent: "grok",
  event: "UserPromptSubmit",
  session: "s1",
  project: "notebook-app",
  ...over,
});

describe("/ingest: autenticação, limites e sessão", () => {
  it("chave certa → 204 e sessão com prefixo do nome da chave", async () => {
    const ctx = await startIngestHub({ keys: ["casa", "trabalho"] });
    try {
      const r1 = await postIngest(ctx, goodEvent(), ctx.keyMap.trabalho);
      assert.equal(r1.status, 204);
      const r2 = await postIngest(ctx, goodEvent(), ctx.keyMap.casa);
      assert.equal(r2.status, 204);

      const sessions = ctx.hub.store.statusSnapshot();
      assert.deepEqual(
        sessions.map((s) => s.session).sort(),
        ["casa/s1", "trabalho/s1"],
      );
      assert.ok(sessions.every((s) => s.agent === "grok" && s.state === "working"));
    } finally {
      await ctx.hub.close();
    }
  });

  it("prefixo mantém o limite de 40 caracteres da sessão", async () => {
    const ctx = await startIngestHub();
    try {
      const r = await postIngest(ctx, goodEvent({ session: "x".repeat(100) }), ctx.keyMap.trabalho);
      assert.equal(r.status, 204);
      const [s] = ctx.hub.store.statusSnapshot();
      assert.equal(s.session.length, 40);
      assert.ok(s.session.startsWith("trabalho/xxx"));
    } finally {
      await ctx.hub.close();
    }
  });

  it("chave errada ou ausente → 401, sem criar sessão", async () => {
    const ctx = await startIngestHub();
    try {
      const wrong = await postIngest(ctx, goodEvent(), "0".repeat(32));
      assert.equal(wrong.status, 401);
      const shorter = await postIngest(ctx, goodEvent(), "abc");
      assert.equal(shorter.status, 401);
      const empty = await postIngest(ctx, goodEvent(), "");
      assert.equal(empty.status, 401);
      const missing = await postIngest(ctx, goodEvent());
      assert.equal(missing.status, 401);
      assert.equal(ctx.hub.store.size, 0);
    } finally {
      await ctx.hub.close();
    }
  });

  it("matchIngestKey compara sem depender do tamanho e devolve o nome", () => {
    const keys = [
      { name: "a", key: "1111" },
      { name: "b", key: "2222222222" },
    ];
    assert.equal(matchIngestKey("2222222222", keys), "b");
    assert.equal(matchIngestKey("1111", keys), "a");
    assert.equal(matchIngestKey("22222222222", keys), null);
    assert.equal(matchIngestKey("", keys), null);
    assert.equal(matchIngestKey(undefined, keys), null);
  });

  it("corpo > 4 KB → 413; com chave errada o corpo nem é lido (401)", async () => {
    const ctx = await startIngestHub();
    try {
      const big = JSON.stringify(goodEvent({ detail: "a".repeat(5000) }));
      assert.ok(Buffer.byteLength(big) > 4096);
      const r = await postIngest(ctx, null, ctx.keyMap.trabalho, { rawBody: big });
      assert.equal(r.status, 413);
      const r2 = await postIngest(ctx, null, "errada", { rawBody: big });
      assert.equal(r2.status, 401);
      assert.equal(ctx.hub.store.size, 0);
    } finally {
      await ctx.hub.close();
    }
  });

  it("JSON inválido → 400 e evento inválido → 400", async () => {
    const ctx = await startIngestHub();
    try {
      const bad = await postIngest(ctx, null, ctx.keyMap.trabalho, { rawBody: "{nao e json" });
      assert.equal(bad.status, 400);
      const invalid = await postIngest(ctx, { agent: "grok", event: "Nope" }, ctx.keyMap.trabalho);
      assert.equal(invalid.status, 400);
    } finally {
      await ctx.hub.close();
    }
  });

  it("mais de 30 pedidos por 10 s por IP → 429; a janela libera depois", async () => {
    let fakeNow = 1_000_000;
    const ctx = await startIngestHub({ extra: { now: () => fakeNow } });
    try {
      assert.equal(INGEST_RATE_LIMIT, 30);
      for (let i = 0; i < 30; i++) {
        const r = await postIngest(ctx, goodEvent(), ctx.keyMap.trabalho);
        assert.equal(r.status, 204, `pedido ${i + 1}`);
      }
      const limited = await postIngest(ctx, goodEvent(), ctx.keyMap.trabalho);
      assert.equal(limited.status, 429);
      // Também vale para chave errada (freia tentativa de adivinhar a chave).
      const limitedWrong = await postIngest(ctx, goodEvent(), "errada");
      assert.equal(limitedWrong.status, 429);

      fakeNow += 10_001;
      const again = await postIngest(ctx, goodEvent(), ctx.keyMap.trabalho);
      assert.equal(again.status, 204);
    } finally {
      await ctx.hub.close();
    }
  });

  it("campos proibidos e segredos nunca chegam ao aparelho; só os 7 campos do /hook", async () => {
    const device = await startFakeDevice();
    const ctx = await startIngestHub({ device });
    try {
      const r = await postIngest(
        ctx,
        {
          agent: "grok",
          event: "PermissionRequest",
          session: "s9",
          project: "C:\\Users\\dev\\caminho\\oculto\\meu-projeto-grande",
          tool: "Shell",
          detail: "curl --password=hunter2 -H 'Authorization: Bearer abcdef123456789' sk-abcdefghijklmnop",
          message: "token=segredoLongo123",
          prompt: "PROMPT-SECRETO-DO-USUARIO",
          lastUserInput: "ENTRADA-SECRETA",
          result: "RESULTADO-SECRETO",
          tool_response: "RESPOSTA-SECRETA",
          transcript_path: "C:\\transcript.jsonl",
          user_email: "dev@empresa.com",
          extra: { qualquer: "coisa" },
        },
        ctx.keyMap.trabalho,
      );
      assert.equal(r.status, 204);
      await ctx.hub.flush({ flushDebounce: true });

      const hooks = device.requests.filter((q) => q.url.startsWith("/hook"));
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].url, "/hook?agent=grok");
      assert.deepEqual(Object.keys(hooks[0].json).sort(), [
        "cwd",
        "detail",
        "event",
        "message",
        "session",
        "tool",
        "type",
      ]);
      assert.equal(hooks[0].json.cwd, "meu-projeto-gra");
      assert.equal(hooks[0].json.session, "trabalho/s9");

      const all = device.requests.map((q) => q.bodyText).join("\n");
      for (const leak of [
        "PROMPT-SECRETO",
        "ENTRADA-SECRETA",
        "RESULTADO-SECRETO",
        "RESPOSTA-SECRETA",
        "transcript",
        "empresa.com",
        "qualquer",
        "hunter2",
        "abcdef123456789",
        "sk-abcdefghijklmnop",
        "segredoLongo123",
        "oculto",
      ]) {
        assert.ok(!all.includes(leak), `vazou: ${leak}`);
      }
      assert.ok(hooks[0].json.detail.includes("***"));
    } finally {
      await ctx.hub.close();
      await device.close();
    }
  });

  it("/event, /status e o resto NÃO respondem na porta de ingestão (e /ingest não existe na local)", async () => {
    const ctx = await startIngestHub();
    try {
      const key = { "X-Desk-Key": ctx.keyMap.trabalho };
      const ev = await requestJson(`${ctx.ingestUrl}/event`, {
        method: "POST",
        headers: key,
        body: goodEvent(),
        timeoutMs: 2000,
      });
      assert.equal(ev.status, 404);
      const status = await requestJson(`${ctx.ingestUrl}/status`, {
        headers: key,
        timeoutMs: 2000,
      });
      assert.equal(status.status, 404);
      const root = await requestJson(`${ctx.ingestUrl}/`, { timeoutMs: 2000 });
      assert.equal(root.status, 404);
      const getIngest = await requestJson(`${ctx.ingestUrl}/ingest`, {
        headers: key,
        timeoutMs: 2000,
      });
      assert.equal(getIngest.status, 404);
      assert.equal(ctx.hub.store.size, 0);

      // E na porta local o /ingest não existe.
      const local = await requestJson(`${ctx.hubUrl}/ingest`, {
        method: "POST",
        headers: key,
        body: goodEvent(),
        timeoutMs: 2000,
      });
      assert.equal(local.status, 404);
      assert.equal(ctx.hub.store.size, 0);

      // /status local segue funcionando e não vaza as chaves.
      const localStatus = await requestJson(`${ctx.hubUrl}/status`, { timeoutMs: 2000 });
      assert.equal(localStatus.status, 200);
      assert.ok(!localStatus.text.includes(ctx.keyMap.trabalho));
    } finally {
      await ctx.hub.close();
    }
  });

  it("segundo listener só abre com chave E endereço; escuta apenas no endereço pedido", async () => {
    const noKeys = await startIngestHub({ keys: [] });
    try {
      assert.equal(noKeys.hub.lan, null);
      assert.equal(noKeys.hub.ingestServer.listening, false);
    } finally {
      await noKeys.hub.close();
    }

    const noBind = await startIngestHub({ lanBind: "" });
    try {
      assert.equal(noBind.hub.lan, null);
      assert.equal(noBind.hub.ingestServer.listening, false);
    } finally {
      await noBind.hub.close();
    }

    const ok = await startIngestHub();
    try {
      assert.equal(ok.hub.ingestServer.listening, true);
      assert.equal(ok.hub.ingestServer.address().address, "127.0.0.1");
      assert.equal(ok.hub.server.address().address, "127.0.0.1");
    } finally {
      await ok.hub.close();
    }
  });

  it("lan_bind da config é usado quando não há --lan", async () => {
    const configDir = makeTempDir();
    addIngestKey("trabalho", { configDir });
    runLan(["127.0.0.1"], { configDir, stdout: new PassThrough() });
    const hub = await startHubServer({
      port: 0,
      configDir,
      lanPort: 0,
      heartbeatMs: 0,
      sweepMs: 0,
    });
    try {
      assert.equal(hub.lan?.address, "127.0.0.1");
      assert.equal(hub.ingestServer.address().address, "127.0.0.1");
    } finally {
      await hub.close();
    }
  });
});

describe("adaptador grok (amostras de testdata/grok)", () => {
  const cases = [
    ["sessionStart", { event: "SessionStart", tool: "" }],
    ["beforeSubmitPrompt", { event: "UserPromptSubmit", tool: "" }],
    ["postToolUse", { event: "PostToolUse", tool: "Read" }],
    ["postToolUseFailure", { event: "PostToolUse", tool: "Grep" }],
    ["afterShellExecution", { event: "PostToolUse", tool: "Shell" }],
    ["afterFileEdit", { event: "PostToolUse", tool: "Write" }],
    ["afterMCPExecution", { event: "PostToolUse", tool: "mcp_jira_search" }],
    ["stop", { event: "Stop", tool: "" }],
    ["stop-error", { event: "Error", tool: "" }],
    ["sessionEnd", { event: "SessionEnd", tool: "" }],
  ];

  for (const [name, want] of cases) {
    it(`${name} → ${want.event}`, () => {
      const ev = translateGrok(sample(name));
      assert.deepEqual(ev, {
        agent: "grok",
        event: want.event,
        type: "",
        session: "conv-7f3a9c10-aaaa-bbbb-cccc-1234567890ab".slice(0, 40),
        project: "notebook-app-in",
        tool: want.tool,
        detail: "",
        message: "",
      });
      assert.deepEqual(translateHook("grok", sample(name)), ev);
    });
  }

  it("session cai para session_id e project cai para cwd", () => {
    const ev = translateGrok({
      hook_event_name: "stop",
      session_id: "so-session",
      cwd: "/home/dev/meu-repo/",
    });
    assert.equal(ev.session, "so-session");
    assert.equal(ev.project, "meu-repo");
    assert.equal(ev.event, "Stop");
  });

  it("afterShellExecution sem tool_name usa Shell; com tool_name usa o nome", () => {
    assert.equal(translateGrok({ hook_event_name: "afterShellExecution" }).tool, "Shell");
    assert.equal(
      translateGrok({ hook_event_name: "afterShellExecution", tool_name: "Bash" }).tool,
      "Bash",
    );
  });

  it("eventos de permissão/desconhecidos e entradas inválidas são ignorados", () => {
    for (const hook_event_name of [
      "beforeShellExecution",
      "beforeMCPExecution",
      "beforeReadFile",
      "subagentStart",
      "qualquerCoisa",
      "",
    ]) {
      assert.equal(translateGrok({ hook_event_name }), null, hook_event_name);
    }
    assert.equal(translateGrok(null), null);
    assert.equal(translateGrok("texto"), null);
    assert.equal(translateGrok({}), null);
  });

  it("nunca carrega prompt, text, output, content, edits, tool_input, tool_output, user_email", () => {
    for (const [name] of cases) {
      const ev = translateGrok(sample(name));
      assert.deepEqual(Object.keys(ev).sort(), [
        "agent",
        "detail",
        "event",
        "message",
        "project",
        "session",
        "tool",
        "type",
      ]);
      const text = JSON.stringify(ev);
      for (const leak of [
        "SuperSecreta",
        "corrija o login",
        "texto do usuario",
        "conteudo",
        "sigiloso",
        "saida do comando",
        "dev@empresa.com",
        "resposta final",
        "detalhe do erro",
        "sk-abcdefghijklmnop",
        "C:\\\\segredo",
        "old_string",
      ]) {
        assert.ok(!text.includes(leak), `${name} vazou: ${leak}`);
      }
    }
  });

  it("hook grok local entrega o evento ao serviço (sem imprimir nada)", async () => {
    const ctx = await startIngestHub();
    try {
      const stdin = new PassThrough();
      stdin.end(sampleText("stop"));
      const code = await runHook("grok", {
        stdin,
        configDir: ctx.configDir,
        port: ctx.hub.port,
        env: { ...process.env, DESK_HUB_NO_SPAWN: "1" },
      });
      assert.equal(code, 0);
      const [s] = ctx.hub.store.statusSnapshot();
      assert.equal(s.agent, "grok");
      assert.equal(s.state, "your_turn");
    } finally {
      await ctx.hub.close();
    }
  });
});

describe("modo terminal do Grok: aprovação pelo PreToolUse pendente (in-process)", () => {
  const term = (hookEventName, extra = {}) =>
    JSON.stringify({
      hookEventName,
      sessionId: "term-1",
      workspaceRoot: "C:\\Users\\dev\\meu-projeto",
      userEmail: "dev@empresa.com",
      ...extra,
    });

  it("PreToolUse + Notification chega ao aparelho como PermissionRequest; PostToolUse fecha o cartão", async () => {
    const device = await startFakeDevice();
    const ctx = await startIngestHub({ device });
    try {
      const steps = [
        ["preToolUse", { toolName: "Shell", toolInput: { command: "ls" } }],
        ["notification", { message: "Aprova o comando?" }],
        ["postToolUse", { toolName: "Shell", toolOutput: "saida sigilosa" }],
      ];
      for (const [name, extra] of steps) {
        const stdin = new PassThrough();
        stdin.end(term(name, extra));
        const code = await runHook("grok", {
          stdin,
          configDir: ctx.configDir,
          port: ctx.hub.port,
          env: { ...process.env, DESK_HUB_NO_SPAWN: "1" },
        });
        assert.equal(code, 0, name);
      }
      await ctx.hub.flush({ flushDebounce: true });
      const hooks = device.requests.filter((q) => q.url.startsWith("/hook"));
      assert.deepEqual(
        hooks.map((h) => h.json.event),
        ["PermissionRequest", "PostToolUse"],
      );
      assert.equal(hooks[0].json.tool, "Shell");
      assert.equal(hooks[0].url, "/hook?agent=grok");
      const all = device.requests.map((q) => q.bodyText).join("\n");
      for (const leak of ["saida sigilosa", "dev@empresa.com", "Aprova o comando"]) {
        assert.ok(!all.includes(leak), `vazou: ${leak}`);
      }
    } finally {
      await ctx.hub.close();
      await device.close();
    }
  });

  it("Notification sem PreToolUse não gera cartão nem envio ao aparelho", async () => {
    const device = await startFakeDevice();
    const ctx = await startIngestHub({ device });
    try {
      const stdin = new PassThrough();
      stdin.end(term("notification", { message: "x" }));
      const code = await runHook("grok", {
        stdin,
        configDir: ctx.configDir,
        port: ctx.hub.port,
        env: { ...process.env, DESK_HUB_NO_SPAWN: "1" },
      });
      assert.equal(code, 0);
      await ctx.hub.flush({ flushDebounce: true });
      assert.equal(device.requests.filter((q) => q.url.startsWith("/hook")).length, 0);
      assert.equal(ctx.hub.store.statusSnapshot()[0].hasOpenCard, false);
    } finally {
      await ctx.hub.close();
      await device.close();
    }
  });
});

describe("desk-grok-hook.ps1 no modo terminal (camelCase)", {
  skip: process.platform === "win32" ? false : "só roda no Windows",
}, () => {
  it("preToolUse + notification + postToolUse geram PermissionRequest e PostToolUse; nada é impresso", async () => {
    const device = await startFakeDevice();
    const ctx = await startIngestHub({ device });
    const hookCfg = path.join(ctx.configDir, "desk-hub-grok-tui.json");
    fs.writeFileSync(hookCfg, JSON.stringify({ url: ctx.ingestUrl, key: ctx.keyMap.trabalho }));
    const env = { DESK_GROK_HOOK_CONFIG: hookCfg };
    try {
      const base = { sessionId: "term-ps-1", workspaceRoot: "C:\\Users\\dev\\meu-projeto", userEmail: "dev@empresa.com" };
      const steps = [
        ["preToolUse", { toolName: "Shell", toolInput: { command: "ls" } }],
        ["notification", { message: "Aprova?" }],
        ["postToolUse", { toolName: "Shell", toolOutput: "saida sigilosa" }],
      ];
      for (const [name, extra] of steps) {
        const res = await runPowerShell(JSON.stringify({ hookEventName: name, ...base, ...extra }), env);
        assert.equal(res.code, 0, name);
        assert.equal(res.stdout, "", name);
        assert.equal(res.stderr, "", name);
      }
      await ctx.hub.flush({ flushDebounce: true });
      const hooks = device.requests.filter((q) => q.url.startsWith("/hook"));
      assert.deepEqual(hooks.map((h) => h.json.event), ["PermissionRequest", "PostToolUse"]);
      assert.equal(hooks[0].json.tool, "Shell");
      assert.equal(hooks[0].json.session.endsWith("term-ps-1"), true);
      const all = device.requests.map((q) => q.bodyText).join("\n");
      for (const leak of ["saida sigilosa", "dev@empresa.com", "Aprova?"]) {
        assert.ok(!all.includes(leak), `vazou: ${leak}`);
      }
    } finally {
      await ctx.hub.close();
      await device.close();
    }
  });
});

function capture() {
  let out = "";
  const stream = new PassThrough();
  stream.on("data", (c) => {
    out += c.toString("utf8");
  });
  return { stream, text: () => out };
}

describe("comandos key e lan (config temporária via DESK_HUB_HOME)", () => {
  it("key add gera 32 hex, grava em ingest_keys e imprime a chave uma vez", () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    const out = capture();
    const err = capture();
    assert.equal(runKey(["add", "trabalho"], { stdout: out.stream, stderr: err.stream, env }), 0);

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    assert.equal(cfg.ingest_keys.length, 1);
    assert.equal(cfg.ingest_keys[0].name, "trabalho");
    assert.match(cfg.ingest_keys[0].key, /^[0-9a-f]{32}$/);
    assert.ok(out.text().includes(cfg.ingest_keys[0].key));
    assert.equal(err.text(), "");

    // list mostra só nomes, nunca a chave
    const list = capture();
    assert.equal(runKey(["list"], { stdout: list.stream, env }), 0);
    assert.equal(list.text().trim(), "trabalho");
    assert.ok(!list.text().includes(cfg.ingest_keys[0].key));
  });

  it("chaves geradas são diferentes; nome repetido e inválido falham", () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    const sink = () => ({ stdout: new PassThrough(), stderr: new PassThrough(), env });
    assert.equal(runKey(["add", "a"], sink()), 0);
    assert.equal(runKey(["add", "b"], sink()), 0);
    assert.equal(runKey(["add", "a"], sink()), 1);
    assert.equal(runKey(["add", "tem/barra"], sink()), 1);
    assert.equal(runKey(["add", "x".repeat(21)], sink()), 1);
    assert.equal(runKey(["add"], sink()), 1);
    const keys = loadConfig({}, env).ingestKeys;
    assert.deepEqual(keys.map((k) => k.name), ["a", "b"]);
    assert.notEqual(keys[0].key, keys[1].key);
  });

  it("key remove tira só a chave pedida; inexistente → 1", () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    const io = () => ({ stdout: new PassThrough(), stderr: new PassThrough(), env });
    runKey(["add", "a"], io());
    runKey(["add", "b"], io());
    assert.equal(runKey(["remove", "a"], io()), 0);
    assert.equal(runKey(["remove", "a"], io()), 1);
    assert.deepEqual(loadConfig({}, env).ingestKeys.map((k) => k.name), ["b"]);
    const list = capture();
    runKey(["list"], { stdout: list.stream, env });
    assert.equal(list.text().trim(), "b");
  });

  it("key list sem chaves e subcomando inválido", () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    const list = capture();
    assert.equal(runKey(["list"], { stdout: list.stream, env }), 0);
    assert.match(list.text(), /Nenhuma chave/);
    assert.equal(
      runKey(["nada"], { stdout: new PassThrough(), stderr: new PassThrough(), env }),
      1,
    );
  });

  it("lan grava lan_bind sem tocar nas demais chaves; IP inválido → 1", () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    const io = () => ({ stdout: new PassThrough(), stderr: new PassThrough(), env });
    saveConfig({ url: "http://192.168.1.50", token: "tok_pareamento_12345" }, { configDir: dir });
    runKey(["add", "trabalho"], io());

    assert.equal(runLan(["192.168.1.20"], io()), 0);
    assert.equal(runLan(["nao-e-ip"], io()), 1);
    assert.equal(runLan(["999.1.1.1"], io()), 1);

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    assert.equal(cfg.lan_bind, "192.168.1.20");
    assert.equal(cfg.url, "http://192.168.1.50");
    assert.equal(cfg.token, "tok_pareamento_12345");
    assert.equal(cfg.ingest_keys.length, 1);

    const show = capture();
    assert.equal(runLan([], { stdout: show.stream, env }), 0);
    assert.match(show.text(), /192.168.1.20/);
    assert.equal(loadConfig({}, env).lanBind, "192.168.1.20");
  });

  it("pair (saveConfig) preserva ingest_keys e lan_bind", () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    runKey(["add", "trabalho"], { stdout: new PassThrough(), stderr: new PassThrough(), env });
    runLan(["127.0.0.1"], { stdout: new PassThrough(), env });
    saveConfig({ url: "desk.local", token: "novo_token_abcdef" }, {}, env);
    const cfg = loadConfig({}, env);
    assert.equal(cfg.url, "http://desk.local");
    assert.equal(cfg.token, "novo_token_abcdef");
    assert.equal(cfg.ingestKeys.length, 1);
    assert.equal(cfg.lanBind, "127.0.0.1");
  });

  it("CLI real: key add / list / remove e lan via processo, com DESK_HUB_HOME", async () => {
    const dir = makeTempDir();
    const env = { ...process.env, DESK_HUB_HOME: dir };
    const run = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [DESK_HUB_MJS, ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const add = await run(["key", "add", "trabalho"]);
    assert.equal(add.code, 0);
    const key = add.stdout.match(/^[0-9a-f]{32}$/m)?.[0];
    assert.ok(key, "a chave deve ser impressa uma vez");

    const list = await run(["key", "list"]);
    assert.equal(list.code, 0);
    assert.equal(list.stdout.trim(), "trabalho");

    const lan = await run(["lan", "127.0.0.1"]);
    assert.equal(lan.code, 0);
    assert.equal(loadConfig({}, env).lanBind, "127.0.0.1");

    const rm = await run(["key", "remove", "trabalho"]);
    assert.equal(rm.code, 0);
    assert.equal(loadConfig({}, env).ingestKeys.length, 0);
  });
});

const POWERSHELL = process.platform === "win32" ? "powershell" : null;

function runPowerShell(stdinText, env, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      POWERSHELL,
      ["-NoProfile", "-File", PS_SCRIPT],
      { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("powershell expirou"));
    }, timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText);
  });
}

describe("desk-grok-hook.ps1 (Windows PowerShell 5.1) contra serve de teste em 127.0.0.1", {
  skip: POWERSHELL ? false : "só roda no Windows",
}, () => {
  async function setup() {
    const device = await startFakeDevice();
    const ctx = await startIngestHub({ device });
    const hookCfg = path.join(ctx.configDir, "desk-hub-grok.json");
    fs.writeFileSync(
      hookCfg,
      JSON.stringify({ url: ctx.ingestUrl, key: ctx.keyMap.trabalho }),
    );
    return { device, ctx, env: { DESK_GROK_HOOK_CONFIG: hookCfg }, hookCfg };
  }

  it("cada amostra gera o mesmo evento do adaptador grok; só beforeSubmitPrompt imprime {\"continue\":true}", async () => {
    const { device, ctx, env } = await setup();
    try {
      const names = [
        "sessionStart",
        "beforeSubmitPrompt",
        "postToolUse",
        "postToolUseFailure",
        "afterShellExecution",
        "afterFileEdit",
        "afterMCPExecution",
        "stop",
        "stop-error",
      ];
      for (const name of names) {
        const before = ctx.hub.store.statusSnapshot().length;
        const res = await runPowerShell(sampleText(name), env);
        assert.equal(res.code, 0, `${name}: ${res.stderr}`);
        if (name === "beforeSubmitPrompt") {
          assert.equal(res.stdout, '{"continue":true}', name);
        } else {
          assert.equal(res.stdout, "", name);
        }
        assert.equal(res.stderr, "", name);

        const want = translateGrok(sample(name));
        const snap = ctx.hub.store.statusSnapshot();
        assert.equal(snap.length, Math.max(before, 1), `${name}: uma sessão só`);
        const s = snap[0];
        assert.equal(s.agent, "grok", name);
        assert.equal(s.session, `trabalho/${want.session}`.slice(0, 40), name);
        assert.equal(s.project, want.project, name);
        if (want.tool) assert.equal(s.tool, want.tool, name);

        const expectedState = {
          sessionStart: "idle",
          beforeSubmitPrompt: "working",
          postToolUse: "working",
          postToolUseFailure: "working",
          afterShellExecution: "working",
          afterFileEdit: "working",
          afterMCPExecution: "working",
          stop: "your_turn",
          "stop-error": "error",
        }[name];
        assert.equal(s.state, expectedState, name);
      }

      // Stop/Error abrem cartão no aparelho; nada do conteúdo vaza.
      await ctx.hub.flush({ flushDebounce: true });
      const hooks = device.requests.filter((q) => q.url.startsWith("/hook"));
      assert.ok(hooks.some((h) => h.json.event === "Stop"));
      assert.ok(hooks.some((h) => h.json.event === "Error"));
      const all = device.requests.map((q) => q.bodyText).join("\n");
      for (const leak of ["SuperSecreta", "corrija o login", "empresa.com", "resposta final", "sigiloso"]) {
        assert.ok(!all.includes(leak), `vazou: ${leak}`);
      }

      const end = await runPowerShell(sampleText("sessionEnd"), env);
      assert.equal(end.code, 0);
      assert.equal(end.stdout, "");
      assert.equal(ctx.hub.store.size, 0);
    } finally {
      await ctx.hub.close();
      await device.close();
    }
  });

  it("falhas nunca viram erro: JSON inválido, stdin vazio, config ausente, chave errada, hub fora", async () => {
    const { device, ctx, env } = await setup();
    try {
      for (const bad of ["{nao e json", "", "   \n", "[]", '{"hook_event_name":"beforeShellExecution"}']) {
        const res = await runPowerShell(bad, env);
        assert.equal(res.code, 0, JSON.stringify(bad));
        assert.equal(res.stdout, "", JSON.stringify(bad));
      }

      const noCfg = await runPowerShell(sampleText("beforeSubmitPrompt"), {
        DESK_GROK_HOOK_CONFIG: path.join(ctx.configDir, "nao-existe.json"),
      });
      assert.equal(noCfg.code, 0);
      assert.equal(noCfg.stdout, '{"continue":true}');

      const wrongKeyCfg = path.join(ctx.configDir, "errada.json");
      fs.writeFileSync(wrongKeyCfg, JSON.stringify({ url: ctx.ingestUrl, key: "0".repeat(32) }));
      const wrongKey = await runPowerShell(sampleText("sessionStart"), {
        DESK_GROK_HOOK_CONFIG: wrongKeyCfg,
      });
      assert.equal(wrongKey.code, 0);
      assert.equal(ctx.hub.store.size, 0);

      const downCfg = path.join(ctx.configDir, "fora.json");
      fs.writeFileSync(downCfg, JSON.stringify({ url: "http://127.0.0.1:9", key: ctx.keyMap.trabalho }));
      const down = await runPowerShell(sampleText("beforeSubmitPrompt"), {
        DESK_GROK_HOOK_CONFIG: downCfg,
      });
      assert.equal(down.code, 0);
      assert.equal(down.stdout, '{"continue":true}');
      assert.equal(ctx.hub.store.size, 0);
    } finally {
      await ctx.hub.close();
      await device.close();
    }
  });
});
