import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { runHook, runLimits } from "../lib/commands.mjs";
import { saveConfig } from "../lib/config.mjs";
import { requestJson } from "../lib/http.mjs";
import {
  buildLimitsPayload,
  CODEX_TAIL_BYTES,
  createLimitsManager,
  createSafeExec,
  normalizeAgyFamily,
  readAgyLimits,
  readClaudeLimits,
  readCodexLimits,
  resolveAgyBin,
  resolveClaudeBin,
} from "../lib/limits/collector.mjs";
import { startHubServer } from "../lib/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TESTDATA = path.resolve(__dirname, "..", "testdata", "limits");
const REPO_TMP_ROOT = path.resolve(__dirname, "..", "..", "tmp");

const tempDirs = [];

function makeTempDir(prefix = "hub-lim-") {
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
    if (fs.existsSync(REPO_TMP_ROOT) && fs.readdirSync(REPO_TMP_ROOT).length === 0) {
      fs.rmdirSync(REPO_TMP_ROOT);
    }
  } catch {
    // ignore
  }
});

function fakeFs(files = new Set(), dirs = new Set()) {
  const fileSet = new Set(files);
  const dirSet = new Set(dirs);
  return {
    statSync(p) {
      if (fileSet.has(p)) return { isFile: () => true, isDirectory: () => false, mtimeMs: 0, size: 0 };
      if (dirSet.has(p)) return { isFile: () => false, isDirectory: () => true, mtimeMs: 0, size: 0 };
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  };
}

function captureStream() {
  let out = "";
  const stream = new PassThrough();
  stream.on("data", (c) => {
    out += c.toString("utf8");
  });
  return { stream, read: () => out };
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
      res.end('{"ok":true}');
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

describe("Resolução de binários e execFile seguro", () => {
  it("resolveClaudeBin: config, PATH (.exe), .cmd -> node_modules, ~/.local/bin e Linux", () => {
    const winFiles = new Set([
      "C:\\custom\\claude.exe",
      "C:\\npm\\claude.cmd",
      "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      "C:\\Users\\u\\.local\\bin\\claude.exe",
    ]);
    const wfs = fakeFs(winFiles);

    assert.equal(
      resolveClaudeBin({ claudeBin: "C:\\custom\\claude.exe", platform: "win32", fsImpl: wfs }),
      "C:\\custom\\claude.exe",
    );
    // Nunca aceita .cmd/.bat na config
    assert.equal(
      resolveClaudeBin({ claudeBin: "C:\\npm\\claude.cmd", platform: "win32", fsImpl: wfs }),
      null,
    );
    // Resolve .cmd no PATH para o .exe interno
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "C:\\npm" },
        platform: "win32",
        homeDir: "C:\\Users\\u",
        fsImpl: wfs,
      }),
      "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    );
    // Fallback ~/.local/bin/claude.exe
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "win32",
        homeDir: "C:\\Users\\u",
        fsImpl: wfs,
      }),
      "C:\\Users\\u\\.local\\bin\\claude.exe",
    );
    // Linux PATH
    const lfs = fakeFs(new Set(["/usr/local/bin/claude"]));
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "/usr/local/bin" },
        platform: "linux",
        homeDir: "/home/u",
        fsImpl: lfs,
      }),
      "/usr/local/bin/claude",
    );
  });

  it("resolveAgyBin: config, LOCALAPPDATA no Windows e PATH no Linux", () => {
    const wfs = fakeFs(new Set(["C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe"]));
    assert.equal(
      resolveAgyBin({
        env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", PATH: "" },
        platform: "win32",
        fsImpl: wfs,
      }),
      "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe",
    );
    const lfs = fakeFs(new Set(["/opt/agy/bin/agy"]));
    assert.equal(
      resolveAgyBin({ env: { PATH: "/opt/agy/bin" }, platform: "linux", fsImpl: lfs }),
      "/opt/agy/bin/agy",
    );
    assert.equal(resolveAgyBin({ env: { PATH: "" }, platform: "linux", fsImpl: lfs }), null);
  });

  it("createSafeExec injeta DESK_HUB_INTERNAL=1, shell=false, windowsHide, timeout 20s e recusa .cmd", async () => {
    const calls = [];
    const exec = createSafeExec({
      cwd: makeTempDir("exec-cwd-"),
      env: { FOO: "bar" },
      execFileFn: (bin, args, opts, cb) => {
        calls.push({ bin, args, opts });
        cb(null, '{"ok":true}');
      },
    });
    const out = await exec("C:\\bin\\claude.exe", ["-p", "/usage"]);
    assert.equal(out, '{"ok":true}');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.timeout, 20_000);
    assert.equal(calls[0].opts.maxBuffer, 64 * 1024);
    assert.equal(calls[0].opts.env.DESK_HUB_INTERNAL, "1");

    await assert.rejects(() => exec("C:\\bin\\claude.cmd", []), /binário inválido/);
  });
});

describe("Leitores de limites com amostras reais em testdata/limits/", () => {
  it("readClaudeLimits combina usage e statusline via pickFreshest e converte used->left", async () => {
    const home = makeTempDir("claude-home-");
    const quotaDir = path.join(home, ".claude", "quota");
    fs.mkdirSync(quotaDir, { recursive: true });
    fs.copyFileSync(
      path.join(TESTDATA, "statusline-quota.json"),
      path.join(quotaDir, "claude.json"),
    );

    const claudeUsageRaw = fs.readFileSync(path.join(TESTDATA, "claude-usage.json"), "utf8");
    // statusline-quota.json tem captured_at em 2026-11-24; ts em 2026-12-04 é mais novo
    const nowEpoch = Math.floor(Date.parse("2026-12-04T00:00:00Z") / 1000);
    const res = await readClaudeLimits({
      bin: "/bin/claude",
      homeDir: home,
      nowS: () => nowEpoch,
      exec: async () => claudeUsageRaw,
    });
    assert.equal(res.reason, null);
    assert.equal(res.source, "usage");
    // claude-usage.json: 64% used -> 36 left; 65% used -> 35 left
    assert.equal(res.data.five.left, 36);
    assert.equal(res.data.week.left, 35);
    assert.equal(res.data.at, nowEpoch);

    // Se usage for recusado (num_turns > 0), ainda aproveita statusline se existir
    const refused = JSON.stringify({ num_turns: 1, total_cost_usd: 0, result: "ok" });
    const fallback = await readClaudeLimits({
      bin: "/bin/claude",
      homeDir: home,
      nowS: () => nowEpoch,
      exec: async () => refused,
    });
    assert.equal(fallback.source, "statusline");
    assert.equal(fallback.data.five.left, 77); // 100 - 23
    assert.equal(fallback.data.week.left, 29); // 100 - 71
  });

  it("readAgyLimits normaliza famílias, limita a 3 e converte reset null para 0", async () => {
    const agyRaw = fs.readFileSync(path.join(TESTDATA, "agy-usage.txt"), "utf8");
    const extraLine = "\nLlama 3\tFive Hour Limit Remaining\t80%\t1970-01-01T00:00:00Z\n";
    const extraLine2 = "Mistral Large\tFive Hour Limit Remaining\t90%\t1970-01-01T00:00:00Z\n";
    const res = await readAgyLimits({
      bin: "/bin/agy",
      nowS: () => 1796360000,
      exec: async () => agyRaw + extraLine + extraLine2,
    });
    assert.equal(res.data.at, 1796360000);
    assert.equal(res.data.fam.length, 3);
    assert.deepEqual(res.data.fam[0], {
      name: "GEMINI",
      five: { left: 56, reset: 1796366595 },
      week: { left: 52, reset: 1796729311 },
    });
    assert.deepEqual(res.data.fam[1], {
      name: "CL/GPT",
      five: { left: 100, reset: 0 },
      week: { left: 71, reset: 1796877548 },
    });
    assert.equal(res.data.fam[2].name, "LLAMA");
    assert.equal(normalizeAgyFamily("  ação-special-long-name  "), "AO-SPECIAL");
  });

  it("readCodexLimits lê no máximo 5 .jsonl recentes (<=7d) e só os últimos 256 KB", async () => {
    const home = makeTempDir("codex-home-");
    const sessionsDir = path.join(home, ".codex", "sessions", "2026", "12");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const sample = fs.readFileSync(path.join(TESTDATA, "codex-resets-at.jsonl"), "utf8");
    const bigFile = path.join(sessionsDir, "rollout-big.jsonl");
    // Prefixo > 256 KB que será ignorado pela leitura de cauda
    const prefix = '{"type":"noise"}\n'.repeat(Math.ceil((CODEX_TAIL_BYTES + 4096) / 17));
    fs.writeFileSync(bigFile, prefix + "\n" + sample, "utf8");

    const nowMs = Date.now();
    const res = await readCodexLimits({ sessionsDir: path.join(home, ".codex", "sessions"), nowMs: () => nowMs });
    assert.equal(res.reason, null);
    assert.equal(res.source, "rollout-big.jsonl");
    assert.equal(typeof res.data.five.left, "number");
    assert.equal(typeof res.data.week.left, "number");
  });

  it("buildLimitsPayload corta famílias do agy quando passa de 1024 B", () => {
    const big = {
      claude: { at: 1796360000, five: { left: 50, reset: 1796370000 }, week: { left: 50, reset: 1796900000 } },
      codex: { at: 1796360000, five: { left: 60, reset: 1796370000 }, week: { left: 60, reset: 1796900000 } },
      agy: {
        at: 1796360000,
        fam: [
          { name: "GEMINI", five: { left: 56, reset: 1796366595 }, week: { left: 52, reset: 1796729311 } },
          { name: "CL/GPT", five: { left: 100, reset: 0 }, week: { left: 71, reset: 1796915948 } },
          { name: "LLAMA", five: { left: 80, reset: 0 }, week: { left: 90, reset: 1796915948 } },
        ],
      },
    };
    const p = buildLimitsPayload(big, 260);
    assert.ok(p);
    assert.ok(Buffer.byteLength(p.json, "utf8") <= 260);
    assert.ok(!p.body.agy || p.body.agy.fam.length < 3);
  });
});

describe("Integração no serve, /status, hook DESK_HUB_INTERNAL e CLI limits", () => {
  it("serve consulta limites na subida, envia em fila serial, expõe /status e reenvia após 5 min", async () => {
    const device = await startFakeDevice();
    const configDir = makeTempDir("srv-cfg-");
    const homeDir = makeTempDir("srv-home-");
    const binDir = path.join(homeDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeClaude = path.join(binDir, process.platform === "win32" ? "claude.exe" : "claude");
    const fakeAgy = path.join(binDir, process.platform === "win32" ? "agy.exe" : "agy");
    fs.writeFileSync(fakeClaude, "");
    fs.writeFileSync(fakeAgy, "");

    saveConfig({ url: device.url, token: "tok-segredo" }, { configDir, homeDir });

    const claudeUsageRaw = fs.readFileSync(path.join(TESTDATA, "claude-usage.json"), "utf8");
    const agyRaw = fs.readFileSync(path.join(TESTDATA, "agy-usage.txt"), "utf8");

    let clockMs = Date.parse("2026-12-04T00:00:00Z");
    let failClaude = false;
    const hub = await startHubServer({
      port: 0,
      configDir,
      homeDir,
      env: { ...process.env, PATH: binDir, LOCALAPPDATA: "" },
      now: () => clockMs,
      initialLimitsTick: false,
      limitsTickMs: 0,
      limitsResendMs: 300_000,
      exec: async (bin) => {
        if (bin === fakeClaude) {
          if (failClaude) throw new Error("falha simulada");
          return claudeUsageRaw;
        }
        if (bin === fakeAgy) return agyRaw;
        throw new Error("unknown");
      },
    });

    try {
      await hub.tickLimits();
      await hub.flush();

      const limitReqs = () => device.requests.filter((r) => r.url === "/api/desk/limits");
      assert.equal(limitReqs().length, 1);
      assert.equal(limitReqs()[0].headers.authorization, "Bearer tok-segredo");
      assert.equal(limitReqs()[0].json.claude.five.left, 36);
      assert.equal(limitReqs()[0].json.agy.fam[0].name, "GEMINI");

      // /status inclui limits com age_s e source
      clockMs += 30_000;
      const st = await requestJson(`http://127.0.0.1:${hub.port}/status`);
      assert.equal(st.status, 200);
      assert.equal(st.json.limits.claude.age_s, 30);
      assert.equal(st.json.limits.claude.source, "usage");
      assert.equal(st.json.limits.agy.age_s, 30);
      assert.equal(st.json.limits.codex, null);

      // Erro numa nova leitura após atividade não apaga dado bom anterior
      failClaude = true;
      clockMs += 310_000; // > minIntervalS (300) e > resendIntervalMs (300s)
      await requestJson(`http://127.0.0.1:${hub.port}/event`, {
        method: "POST",
        body: { agent: "claude", event: "Stop", session: "s1", project: "p1" },
      });
      await hub.tickLimits();
      await hub.flush();

      // Reenvio após 5 min manteve o claude anterior
      assert.equal(limitReqs().length, 2);
      assert.equal(limitReqs()[1].json.claude.five.left, 36);

      // Log não contém saída crua de comando nem token
      const logText = fs.readFileSync(hub.logger.logPath, "utf8");
      assert.ok(logText.includes("limits claude ok five=36 week=35 src=usage"));
      assert.ok(logText.includes("limits codex off:"));
      assert.ok(!logText.includes("tok-segredo"));
      assert.ok(!logText.includes("Current session:"));
    } finally {
      await hub.close();
      await device.close();
    }
  });

  it("runHook sai imediatamente com 0 quando DESK_HUB_INTERNAL=1", async () => {
    const code = await runHook("claude", {
      env: { ...process.env, DESK_HUB_INTERNAL: "1" },
      stdin: new PassThrough(),
    });
    assert.equal(code, 0);
  });

  it("CLI limits imprime resumo, --json e envia com --send sem vazar saída crua", async () => {
    const device = await startFakeDevice();
    const configDir = makeTempDir("cli-cfg-");
    const homeDir = makeTempDir("cli-home-");
    const binDir = path.join(homeDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeClaude = path.join(binDir, process.platform === "win32" ? "claude.exe" : "claude");
    fs.writeFileSync(fakeClaude, "");
    saveConfig({ url: device.url, token: "tok-cli" }, { configDir, homeDir });

    const claudeUsageRaw = fs.readFileSync(path.join(TESTDATA, "claude-usage.json"), "utf8");
    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runLimits([], {
      stdout: out1.stream,
      stderr: err1.stream,
      configDir,
      homeDir,
      env: { ...process.env, PATH: binDir, LOCALAPPDATA: "" },
      now: () => Date.parse("2026-12-04T00:00:00Z"),
      exec: async () => claudeUsageRaw,
    });
    assert.equal(code1, 0);
    assert.ok(out1.read().includes("claude"));
    assert.ok(out1.read().includes("36% restante"));
    assert.ok(!out1.read().includes("Current session:"));

    const out2 = captureStream();
    const err2 = captureStream();
    const code2 = await runLimits(["--json", "--send"], {
      stdout: out2.stream,
      stderr: err2.stream,
      configDir,
      homeDir,
      env: { ...process.env, PATH: binDir, LOCALAPPDATA: "" },
      now: () => Date.parse("2026-12-04T00:00:00Z"),
      exec: async () => claudeUsageRaw,
    });
    assert.equal(code2, 0);
    const parsed = JSON.parse(out2.read());
    assert.equal(parsed.claude.five.left, 36);
    assert.equal(device.requests.length, 1);
    assert.equal(device.requests[0].url, "/api/desk/limits");
    assert.equal(device.requests[0].headers.authorization, "Bearer tok-cli");

    await device.close();
  });
});
