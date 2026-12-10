import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { runHook, runPair, runStatus, runTest } from "../lib/commands.mjs";
import { createLogger, saveConfig } from "../lib/config.mjs";
import { requestJson } from "../lib/http.mjs";
import { DEFAULT_DESK_HUB_MJS } from "../lib/install.mjs";
import { startHubServer } from "../lib/server.mjs";
import deskHubPluginV2, { DeskHubPlugin } from "../opencode/desk-hub.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_TMP_ROOT = path.resolve(__dirname, "..", "..", "tmp");

const tempDirs = [];

function makeTempDir(prefix = "hub-srv-") {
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

async function startFakeDevice(handlerOverrides = {}) {
  const requests = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let failMode = false;

  const server = http.createServer((req, res) => {
    inFlight++;
    if (inFlight > maxConcurrent) maxConcurrent = inFlight;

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
        inFlight--;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };

      if (failMode) {
        finish(503, { error: "offline" });
        return;
      }

      if (handlerOverrides.onRequest) {
        const handled = handlerOverrides.onRequest(entry, finish);
        if (handled) return;
      }

      if (req.method === "GET" && req.url === "/api/state") {
        finish(200, {
          fw: "0.24.0-desk",
          active_channel: "Sessions",
          ip: "127.0.0.1",
          heap: 28400,
        });
        return;
      }

      if (req.method === "POST" && req.url?.startsWith("/hook")) {
        finish(200, {});
        return;
      }

      if (req.method === "POST" && req.url === "/api/desk/state") {
        finish(200, { ok: true, n: json?.sessions?.length ?? 0 });
        return;
      }

      finish(404, { error: "not found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    getMaxConcurrent: () => maxConcurrent,
    setFailMode: (v) => {
      failMode = v;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function captureStream() {
  let out = "";
  const stream = new PassThrough();
  stream.on("data", (c) => {
    out += c.toString("utf8");
  });
  return {
    stream,
    read: () => out,
  };
}

function runCliSubprocess(args, { stdinText = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DEFAULT_DESK_HUB_MJS, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdinText);
  });
}

describe("serve contra aparelho HTTP local falso", () => {
  it("encaminha só eventos relevantes ao /hook, sincroniza /api/desk/state em fila serial e nunca expõe o token", async () => {
    const configDir = makeTempDir();
    const secretToken = "tok_secreto_1234567890abcdef";
    const device = await startFakeDevice();

    saveConfig({ url: device.url, token: secretToken }, { configDir });

    let fakeNow = 100_000;
    const hub = await startHubServer({
      port: 0,
      configDir,
      now: () => fakeNow,
      debounceMs: 30,
      heartbeatMs: 0,
      sweepMs: 0,
    });

    try {
      const hubBase = `http://127.0.0.1:${hub.port}`;

      const postEv = (ev) =>
        requestJson(`${hubBase}/event`, {
          method: "POST",
          body: ev,
          timeoutMs: 1000,
        });

      // 1. SessionStart -> 204, NÃO vai para /hook
      const r1 = await postEv({
        agent: "claude",
        event: "SessionStart",
        session: "s1",
        project: "/caminho/oculto/meu-app",
      });
      assert.equal(r1.status, 204);

      // 2. PreToolUse -> NÃO vai para /hook
      await postEv({
        agent: "claude",
        event: "PreToolUse",
        session: "s1",
        project: "meu-app",
        tool: "Read",
      });

      // 3. PostToolUse sem cartão aberto -> NÃO vai para /hook
      await postEv({
        agent: "claude",
        event: "PostToolUse",
        session: "s1",
        project: "meu-app",
        tool: "Read",
      });

      // 4. UserPromptSubmit sem cartão aberto -> NÃO vai para /hook
      await postEv({
        agent: "claude",
        event: "UserPromptSubmit",
        session: "s1",
        project: "meu-app",
      });

      await hub.flush({ flushDebounce: true });
      const hooksInitial = device.requests.filter((r) =>
        r.url.startsWith("/hook"),
      );
      assert.equal(hooksInitial.length, 0);

      // Mas o estado foi enviado ao /api/desk/state com Authorization: Bearer
      const stateInitial = device.requests.filter(
        (r) => r.url === "/api/desk/state",
      );
      assert.equal(stateInitial.length, 1);
      assert.equal(
        stateInitial[0].headers.authorization,
        `Bearer ${secretToken}`,
      );
      assert.deepEqual(stateInitial[0].json, {
        sessions: [
          {
            agent: "claude",
            project: "meu-app",
            state: "working",
            tool: "Read",
            age_s: 0,
          },
        ],
      });

      // 5. PermissionRequest -> VAI para /hook e abre cartão
      fakeNow += 5000;
      await postEv({
        agent: "claude",
        event: "PermissionRequest",
        session: "s1",
        project: "meu-app",
        tool: "Bash",
        detail: "rm -rf build",
      });

      // PreToolUse no meio não limpa cartão nem vai ao /hook
      await postEv({
        agent: "claude",
        event: "PreToolUse",
        session: "s1",
        project: "meu-app",
        tool: "Bash",
      });

      // Primeiro PostToolUse depois do cartão -> VAI para /hook e fecha o cartão
      await postEv({
        agent: "claude",
        event: "PostToolUse",
        session: "s1",
        project: "meu-app",
        tool: "Bash",
      });

      // Segundo PostToolUse seguido (cartão já fechado) -> NÃO vai para /hook
      await postEv({
        agent: "claude",
        event: "PostToolUse",
        session: "s1",
        project: "meu-app",
        tool: "Bash",
      });

      // SessionEnd -> SEMPRE vai para /hook, mesmo sem cartão aberto
      await postEv({
        agent: "claude",
        event: "SessionEnd",
        session: "s1",
        project: "meu-app",
      });

      await hub.flush({ flushDebounce: true });

      const hookCalls = device.requests.filter((r) => r.url.startsWith("/hook"));
      assert.deepEqual(
        hookCalls.map((r) => ({ url: r.url, ev: r.json.event, cwd: r.json.cwd })),
        [
          { url: "/hook?agent=claude", ev: "PermissionRequest", cwd: "meu-app" },
          { url: "/hook?agent=claude", ev: "PostToolUse", cwd: "meu-app" },
          { url: "/hook?agent=claude", ev: "SessionEnd", cwd: "meu-app" },
        ],
      );

      // Fila serial: no máximo 1 requisição simultânea ao aparelho
      assert.equal(device.getMaxConcurrent(), 1);

      // Heartbeat (60 s) envia estado mesmo sem mudança
      const countBeforeHb = device.requests.filter(
        (r) => r.url === "/api/desk/state",
      ).length;
      hub.triggerHeartbeat();
      await hub.flush();
      const countAfterHb = device.requests.filter(
        (r) => r.url === "/api/desk/state",
      ).length;
      assert.equal(countAfterHb, countBeforeHb + 1);

      // Payload > 4 KB -> 413
      const hugeRes = await requestJson(`${hubBase}/event`, {
        method: "POST",
        body: JSON.stringify({
          agent: "claude",
          event: "Stop",
          detail: "a".repeat(5000),
        }),
        timeoutMs: 1000,
      });
      assert.equal(hugeRes.status, 413);

      // Erro do aparelho não derruba o serviço e GET /status nunca expõe o token
      device.setFailMode(true);
      await postEv({
        agent: "agy",
        event: "Error",
        session: "s2",
        project: "demo",
        message: "falha",
      });
      await hub.flush({ flushDebounce: true });

      const st = await requestJson(`${hubBase}/status`, { timeoutMs: 1000 });
      assert.equal(st.status, 200);
      assert.equal(st.json.configured, true);
      assert.ok(!st.text.includes(secretToken));

      // Porta já em uso: segunda instância sai com alreadyRunning: true (código 0 na CLI)
      const second = await startHubServer({ port: hub.port, configDir });
      assert.equal(second.alreadyRunning, true);

      const cliDup = await runCliSubprocess(
        ["serve", "--port", String(hub.port)],
        { env: { DESK_HUB_HOME: configDir } },
      );
      assert.equal(cliDup.code, 0);
    } finally {
      await hub.close();
      await device.close();
    }
  });
});

describe("hook CLI, fallback sem serviço, plugin opencode, pair, status, test e rotação de log", () => {
  it("cai direto no aparelho quando o serviço está fora e sempre sai com 0 e stdout vazio", async () => {
    const configDir = makeTempDir("hub-hook-");
    const secretToken = "tok_fallback_abcdef123456";
    const device = await startFakeDevice();

    // Descobre uma porta livre e fecha imediatamente para simular serviço fora do ar
    const probe = http.createServer();
    await new Promise((r) => probe.listen(0, "127.0.0.1", r));
    const closedPort = probe.address().port;
    await new Promise((r) => probe.close(r));

    saveConfig({ url: device.url, token: secretToken }, { configDir });

    try {
      let spawnedArgs = null;
      const stdin = new PassThrough();
      stdin.end(
        JSON.stringify({
          session_id: "fb-1",
          cwd: "/workspace/backend",
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "git push" },
        }),
      );

      const code = await runHook("claude", {
        stdin,
        configDir,
        port: closedPort,
        env: { ...process.env, DESK_HUB_HOME: configDir },
        spawnFn: (exe, args, opts) => {
          spawnedArgs = { exe, args, opts };
          return { unref() {} };
        },
      });

      assert.equal(code, 0);
      assert.ok(spawnedArgs, "Deveria tentar subir o serve destacado");
      assert.equal(spawnedArgs.opts.detached, true);
      assert.equal(spawnedArgs.opts.windowsHide, true);

      const hookReqs = device.requests.filter((r) => r.url.startsWith("/hook"));
      assert.equal(hookReqs.length, 1);
      assert.equal(hookReqs[0].url, "/hook?agent=claude");
      assert.equal(
        hookReqs[0].headers.authorization,
        `Bearer ${secretToken}`,
      );
      assert.equal(hookReqs[0].json.event, "PermissionRequest");
      assert.equal(hookReqs[0].json.cwd, "backend");

      // Subprocesso real com JSON inválido, IA desconhecida e sem configuração: sempre código 0 e stdout vazio
      const emptyCfgDir = makeTempDir("hub-empty-");
      const badJsonRun = await runCliSubprocess(["hook", "claude"], {
        stdinText: "{ json invalido",
        env: {
          DESK_HUB_HOME: emptyCfgDir,
          DESK_HUB_PORT: String(closedPort),
          DESK_HUB_NO_SPAWN: "1",
        },
      });
      assert.equal(badJsonRun.code, 0);
      assert.equal(badJsonRun.stdout, "");

      const unknownAiRun = await runCliSubprocess(["hook", "ia-inexistente"], {
        stdinText: '{"hook_event_name":"Stop"}',
        env: {
          DESK_HUB_HOME: emptyCfgDir,
          DESK_HUB_PORT: String(closedPort),
          DESK_HUB_NO_SPAWN: "1",
        },
      });
      assert.equal(unknownAiRun.code, 0);
      assert.equal(unknownAiRun.stdout, "");

      // Plugin do OpenCode: quando fetch falha, cai no fallback `node desk-hub.mjs hook opencode` -> aparelho
      const pluginInstance = await DeskHubPlugin(
        { directory: "/proj/opencode-ui" },
        {
          eventUrl: `http://127.0.0.1:${closedPort}/event`,
          deskHubPath: DEFAULT_DESK_HUB_MJS,
          env: {
            ...process.env,
            DESK_HUB_HOME: configDir,
            DESK_HUB_PORT: String(closedPort),
            DESK_HUB_NO_SPAWN: "1",
          },
        },
      );

      await pluginInstance.event({
        event: {
          type: "permission.asked",
          properties: {
            sessionID: "oc-fb-1",
            permission: "bash",
            patterns: ["npm publish"],
          },
        },
      });

      const ocReqs = device.requests.filter(
        (r) => r.url === "/hook?agent=opencode",
      );
      assert.equal(ocReqs.length, 1);
      assert.equal(ocReqs[0].json.event, "PermissionRequest");
      assert.equal(ocReqs[0].json.cwd, "opencode-ui");
      assert.equal(ocReqs[0].json.detail, "npm publish");

      // Formato do OpenCode 2.x: { id, setup(ctx) } com ctx.event.subscribe e ctx.tool.hook
      assert.equal(deskHubPluginV2.id, "desk-hub");
      const toolHooks = {};
      let subscribedSignal = null;
      const cleanup = deskHubPluginV2.setup(
        {
          location: { directory: "C:\\proj\\oc-v2" },
          event: {
            subscribe({ signal }) {
              subscribedSignal = signal;
              return (async function* () {
                yield {
                  type: "permission.asked",
                  properties: { sessionID: "oc-v2", permission: "bash", patterns: ["rm -rf build"] },
                };
              })();
            },
          },
          tool: {
            hook(name, fn) {
              toolHooks[name] = fn;
            },
          },
        },
        {
          eventUrl: `http://127.0.0.1:${closedPort}/event`,
          deskHubPath: DEFAULT_DESK_HUB_MJS,
          env: {
            ...process.env,
            DESK_HUB_HOME: configDir,
            DESK_HUB_PORT: String(closedPort),
            DESK_HUB_NO_SPAWN: "1",
          },
        },
      );
      assert.equal(typeof cleanup, "function");
      assert.equal(typeof toolHooks["execute.before"], "function");
      assert.equal(typeof toolHooks["execute.after"], "function");
      // Hook de ferramenta nunca lança nem devolve promessa que o agente espere
      assert.equal(toolHooks["execute.after"]({ tool: "bash", sessionID: "oc-v2", input: {} }), undefined);

      const deadline = Date.now() + 5000;
      const v2Reqs = () =>
        device.requests.filter(
          (r) =>
            r.url === "/hook?agent=opencode" &&
            r.json?.cwd === "oc-v2" &&
            r.json?.event === "PermissionRequest",
        );
      while (v2Reqs().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(v2Reqs().length, 1);
      assert.equal(v2Reqs()[0].json.event, "PermissionRequest");
      assert.equal(v2Reqs()[0].json.detail, "rm -rf build");
      cleanup();
      assert.equal(subscribedSignal.aborted, true);
    } finally {
      await device.close();
    }
  });

  it("executa pair (200, 403, 410, 429), status, test e rotação de log sem vazar o token", async () => {
    const configDir = makeTempDir("hub-pair-");
    const issuedToken = "deadbeef00112233445566778899aabb";
    let pairMode = "ok";

    const device = await startFakeDevice({
      onRequest(entry, finish) {
        if (entry.url === "/api/pair/start") {
          if (pairMode === "locked") {
            finish(429, { error: "locked", retry_s: 580 });
            return true;
          }
          if (pairMode === "soon") {
            finish(429, { error: "too soon", retry_s: 8 });
            return true;
          }
          finish(200, { ok: true, ttl_s: 120 });
          return true;
        }
        if (entry.url === "/api/pair") {
          if (entry.json?.code === "4821") {
            finish(200, { ok: true, token: issuedToken });
            return true;
          }
          if (entry.json?.code === "0000") {
            finish(410, { error: "expired" });
            return true;
          }
          finish(403, { error: "wrong code" });
          return true;
        }
        return false;
      },
    });

    try {
      // 429 locked
      pairMode = "locked";
      const errLocked = captureStream();
      assert.equal(
        await runPair(device.url, {
          configDir,
          stderr: errLocked.stream,
          promptCode: async () => "4821",
        }),
        1,
      );
      assert.match(errLocked.read(), /bloqueado.*580/i);

      // 429 too soon
      pairMode = "soon";
      const errSoon = captureStream();
      assert.equal(
        await runPair(device.url, {
          configDir,
          stderr: errSoon.stream,
          promptCode: async () => "4821",
        }),
        1,
      );
      assert.match(errSoon.read(), /cedo demais.*8/i);

      // 403 wrong code
      pairMode = "ok";
      const err403 = captureStream();
      assert.equal(
        await runPair(device.url, {
          configDir,
          stderr: err403.stream,
          promptCode: async () => "9999",
        }),
        1,
      );
      assert.match(err403.read(), /403/);

      // 410 expired
      const err410 = captureStream();
      assert.equal(
        await runPair(device.url, {
          configDir,
          stderr: err410.stream,
          promptCode: async () => "0000",
        }),
        1,
      );
      assert.match(err410.read(), /410/);

      // 200 pareamento concluído (token salvo, nunca impresso)
      const outOk = captureStream();
      assert.equal(
        await runPair(device.url, {
          configDir,
          stdout: outOk.stream,
          promptCode: async () => "4821",
        }),
        0,
      );
      assert.ok(!outOk.read().includes(issuedToken));
      const savedCfg = JSON.parse(
        fs.readFileSync(path.join(configDir, "config.json"), "utf8"),
      );
      assert.equal(savedCfg.token, issuedToken);

      // Sobe o Hub e testa `status` e `test`
      const hub = await startHubServer({
        port: 0,
        configDir,
        debounceMs: 20,
        heartbeatMs: 0,
        sweepMs: 0,
      });

      try {
        const testOut = captureStream();
        await runTest("claude", {
          delayMs: 20,
          stdout: testOut.stream,
          configDir,
          port: hub.port,
        });
        await hub.flush({ flushDebounce: true });

        const hookEvents = device.requests
          .filter((r) => r.url === "/hook?agent=claude")
          .map((r) => r.json.event);
        assert.deepEqual(hookEvents, ["PermissionRequest", "PostToolUse"]);

        const statusOut = captureStream();
        await runStatus({
          stdout: statusOut.stream,
          configDir,
          port: hub.port,
        });
        const statusText = statusOut.read();
        assert.match(statusText, /no ar/);
        assert.match(statusText, /0\.24\.0-desk/);
        assert.ok(!statusText.includes(issuedToken));
      } finally {
        await hub.close();
      }

      // Rotação de log em maxBytes + máscara de token
      const rotDir = makeTempDir("hub-log-");
      const logger = createLogger({
        configDir: rotDir,
        maxBytes: 250,
        getSecrets: () => [issuedToken],
      });
      for (let i = 0; i < 10; i++) {
        logger.info(`linha ${i} com segredo ${issuedToken} e sk-1234567890abcdef`);
      }
      const mainLog = fs.readFileSync(path.join(rotDir, "hub.log"), "utf8");
      const rotatedLog = fs.readFileSync(
        path.join(rotDir, "hub.log.1"),
        "utf8",
      );
      assert.ok(Buffer.byteLength(mainLog, "utf8") <= 250);
      assert.ok(rotatedLog.length > 0);
      assert.ok(!mainLog.includes(issuedToken));
      assert.ok(!rotatedLog.includes(issuedToken));
      assert.ok(!mainLog.includes("sk-1234567890abcdef"));
    } finally {
      await device.close();
    }
  });
});
