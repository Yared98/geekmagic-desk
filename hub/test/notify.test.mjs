import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { runNotify } from "../lib/commands.mjs";
import { saveConfig } from "../lib/config.mjs";
import { requestJson } from "../lib/http.mjs";
import { buildNotifyEvent, notifyKind } from "../lib/notify.mjs";
import { startHubServer } from "../lib/server.mjs";

const tempDirs = [];
function makeTempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hub-notify-"));
  tempDirs.push(d);
  return d;
}
after(() => {
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // log do Hub ainda aberto no Windows: o sistema limpa a pasta temporária
    }
  }
});

async function startFakeDevice() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, json });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    hooks: () => requests.filter((r) => r.url.startsWith("/hook")),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function capture() {
  const stream = new PassThrough();
  let out = "";
  stream.on("data", (c) => (out += c.toString("utf8")));
  return { stream, read: () => out };
}

describe("Aviso genérico (hub/lib/notify.mjs, POST /notify, desk-hub notify)", () => {
  it("monta o evento certo para cada tipo e recusa o que não serve", () => {
    assert.equal(notifyKind(""), "question");
    assert.equal(notifyKind("Pergunta"), "question");
    assert.equal(notifyKind("aprovação"), "approval");
    assert.equal(notifyKind("x"), "");

    const a = buildNotifyEvent({ agent: "agy", kind: "approval", title: "Deploy", text: "  subir\n a v2? " });
    assert.deepEqual(a, {
      ok: true,
      kind: "approval",
      ev: { agent: "agy", event: "PermissionRequest", session: "", project: "", tool: "Deploy", detail: "subir a v2?" },
    });
    const q = buildNotifyEvent({ agent: "GEMINI", text: "Qual nome?" });
    assert.equal(q.ev.agent, "gemini");
    assert.equal(q.ev.event, "Notification");
    assert.equal(q.ev.type, "idle_prompt");
    assert.equal(q.ev.message, "Qual nome?");
    assert.equal(buildNotifyEvent({ agent: "agy", kind: "erro", text: "build falhou" }).ev.event, "Error");
    assert.equal(buildNotifyEvent({ agent: "agy", kind: "done", text: "pronto" }).ev.event, "Stop");
    assert.equal(buildNotifyEvent({ agent: "nova-ia", text: "oi" }).ev.agent, "other");
    assert.deepEqual(buildNotifyEvent({ agent: "agy", clear: true, session: "s1" }), {
      ok: true,
      kind: "clear",
      ev: { agent: "agy", event: "PostToolUse", session: "s1", project: "" },
    });
    assert.equal(buildNotifyEvent({ agent: "agy", text: "" }).ok, false);
    assert.equal(buildNotifyEvent({ agent: "agy", kind: "x", text: "oi" }).ok, false);
    assert.equal(buildNotifyEvent(null).ok, false);
    assert.equal(buildNotifyEvent([]).ok, false);
    assert.equal(buildNotifyEvent({ agent: "agy", text: "a".repeat(500) }).ev.message.length, 200);
  });

  it("liga o aviso à sessão da IA no projeto, apaga ao responder e não vaza o token", async () => {
    const configDir = makeTempDir();
    const token = "tok_notify_secreto_123456";
    const device = await startFakeDevice();
    saveConfig({ url: device.url, token }, { configDir });
    let fakeNow = 500_000;
    const hub = await startHubServer({
      port: 0,
      configDir,
      now: () => fakeNow,
      debounceMs: 10,
      heartbeatMs: 0,
      sweepMs: 0,
    });
    const base = `http://127.0.0.1:${hub.port}`;
    const post = (p, body) => requestJson(`${base}${p}`, { method: "POST", body, timeoutMs: 1000 });
    try {
      // Duas sessões do agy, em projetos diferentes; a do "loja" é a mais antiga.
      await post("/event", { agent: "agy", event: "SessionStart", session: "loja-sess-1", project: "C:/p/loja" });
      fakeNow += 1000;
      await post("/event", { agent: "agy", event: "SessionStart", session: "blog-sess-2", project: "C:/p/blog" });

      // Sem session: vai para a sessão do agy no projeto pedido.
      const r1 = await post("/notify", {
        agent: "agy",
        kind: "approval",
        title: "Deploy",
        text: `Subir a v2 para produção? token=${token}`,
        project: "C:/p/loja",
      });
      assert.equal(r1.status, 200);
      assert.deepEqual(r1.json, { ok: true, agent: "agy", kind: "approval", session: "loja-sess-1" });
      await hub.flush({ flushDebounce: true });
      let hooks = device.hooks();
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].url, "/hook?agent=agy");
      assert.equal(hooks[0].json.event, "PermissionRequest");
      assert.equal(hooks[0].json.session, "loja-sess-1");
      assert.equal(hooks[0].json.tool, "Deploy");
      assert.equal(hooks[0].json.cwd, "loja");
      assert.ok(hooks[0].json.detail.startsWith("Subir a v2 para produção?"));
      assert.ok(!JSON.stringify(device.requests.map((r) => r.json)).includes(token));

      // Você responde ao agy: o cartão aberto some.
      await post("/event", { agent: "agy", event: "UserPromptSubmit", session: "loja-sess-1", project: "loja" });
      await hub.flush({ flushDebounce: true });
      hooks = device.hooks();
      assert.equal(hooks.length, 2);
      assert.equal(hooks[1].json.event, "UserPromptSubmit");

      // Projeto sem sessão do agy: sessão "notify".
      const r2 = await post("/notify", { agent: "agy", text: "Qual nome uso?", project: "outro" });
      assert.equal(r2.json.session, "notify");
      assert.equal(r2.json.kind, "question");
      // --clear apaga o aviso dessa sessão.
      const r3 = await post("/notify", { agent: "agy", clear: true, session: "notify", project: "outro" });
      assert.equal(r3.json.kind, "clear");
      await hub.flush({ flushDebounce: true });
      hooks = device.hooks();
      assert.equal(hooks.at(-2).json.type, "idle_prompt");
      assert.equal(hooks.at(-2).json.message, "Qual nome uso?");
      assert.equal(hooks.at(-1).json.event, "PostToolUse");
      assert.equal(hooks.at(-1).json.session, "notify");

      // Erros de entrada: 400 sem mandar nada ao aparelho.
      const before = device.hooks().length;
      assert.equal((await post("/notify", { agent: "agy", kind: "x", text: "oi" })).status, 400);
      assert.equal((await post("/notify", { agent: "agy", text: "" })).status, 400);
      const bad = await requestJson(`${base}/notify`, { method: "POST", body: "{nao json", timeoutMs: 1000 });
      assert.equal(bad.status, 400);
      await hub.flush({ flushDebounce: true });
      assert.equal(device.hooks().length, before);

      // CLI: mesma rota; a pasta atual vira o projeto.
      const out = capture();
      const err = capture();
      const code = await runNotify(["agy", "--kind", "error", "build", "falhou"], {
        port: hub.port,
        cwd: "C:/p/blog",
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0, err.read());
      assert.match(out.read(), /Aviso enviado \(agy, error, sessão blog-ses\)/);
      await hub.flush({ flushDebounce: true });
      const last = device.hooks().at(-1).json;
      assert.equal(last.event, "Error");
      assert.equal(last.message, "build falhou");
      assert.equal(last.session, "blog-sess-2");

      // CLI: uso errado sai com 2 sem chamar nada.
      assert.equal(await runNotify([], { port: hub.port, stdout: out.stream, stderr: err.stream }), 2);
      assert.equal(await runNotify(["agy", "--kind", "x", "oi"], { port: hub.port, stdout: out.stream, stderr: err.stream }), 2);
      assert.equal(await runNotify(["agy", "--foo"], { port: hub.port, stdout: out.stream, stderr: err.stream }), 2);
    } finally {
      await hub.close();
      await device.close();
    }
  });
});
