import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  translateAgy,
  translateClaude,
  translateCodex,
  translateGemini,
  translateHook,
  translateOpencode,
} from "../lib/adapters.mjs";
import {
  LIMITS,
  normalizeEvent,
  projectName,
  redactSecrets,
} from "../lib/redact.mjs";
import {
  buildNormalizedFromBusEvent,
  buildNormalizedFromToolHook,
} from "../opencode/desk-hub.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TESTDATA = path.resolve(__dirname, "..", "testdata");

const ALLOWED_KEYS = [
  "agent",
  "detail",
  "event",
  "message",
  "project",
  "session",
  "tool",
  "type",
];

const FORBIDDEN_SUBSTRINGS = [
  "lastUserInput",
  "tool_response",
  "transcript",
  "prompt_response",
  "saída bruta",
  "conteúdo gigante confidencial",
  "Prompt confidencial",
  "sk-secretprompt",
  "sk-live1234567890",
  "meuSegredoSuperLongo123",
  "segredo999",
];

function readFixture(agent, file) {
  const p = path.join(TESTDATA, agent, file);
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function assertValidNormalized(ev) {
  assert.ok(ev && typeof ev === "object");
  assert.deepEqual(Object.keys(ev).sort(), ALLOWED_KEYS);
  assert.ok(ev.tool.length <= LIMITS.tool);
  assert.ok(ev.detail.length <= LIMITS.detail);
  assert.ok(ev.message.length <= LIMITS.message);
  assert.ok(ev.project.length <= LIMITS.project);
  assert.ok(ev.session.length <= LIMITS.session);
  assert.ok(!ev.project.includes("/") && !ev.project.includes("\\"));

  const serialized = JSON.stringify(ev);
  for (const forbidden of FORBIDDEN_SUBSTRINGS) {
    assert.ok(
      !serialized.includes(forbidden),
      `Saída não deveria conter "${forbidden}": ${serialized}`,
    );
  }
}

describe("Máscara de segredos e limites de campos", () => {
  it("mascara todos os padrões exigidos de chaves, senhas e tokens", () => {
    const cases = [
      ["curl -d key=abc123secret https://x.local", "key=***"],
      ['OPENAI_API_KEY="minhaChave123" node app.js', 'OPENAI_API_KEY="***"'],
      ["header token: tok_9988776655", "token: ***"],
      ["psql --password=supersecreta -U admin", "--password=***"],
      ["cli --password outra_senha --verbose", "--password ***"],
      [
        "curl -H 'Authorization: Bearer meu-jwt-secreto' http://127.0.0.1",
        "Authorization: Bearer ***",
      ],
      ["export K=sk-proj-1234567890abcdef", "***"],
      [
        "jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.assinatura",
        "***",
      ],
      ["git clone https://ghp_1234567890abcdef@github.com/org/repo", "***"],
      ["PAT github_pat_11ABCDEF0123456789_xyz987", "***"],
      ["slack xoxb-123456789012-abcdef123456", "***"],
      ["aws AKIAIOSFODNN7EXAMPLE", "***"],
    ];

    for (const [input, expectedPart] of cases) {
      const out = redactSecrets(input);
      assert.ok(
        out.includes(expectedPart),
        `Esperava "${expectedPart}" em "${out}" (entrada: "${input}")`,
      );
      assert.ok(!out.includes("abc123secret"));
      assert.ok(!out.includes("minhaChave123"));
      assert.ok(!out.includes("tok_9988776655"));
      assert.ok(!out.includes("supersecreta"));
      assert.ok(!out.includes("outra_senha"));
      assert.ok(!out.includes("meu-jwt-secreto"));
      assert.ok(!out.includes("1234567890abcdef"));
      assert.ok(!out.includes("AKIAIOSFODNN7EXAMPLE"));
    }
  });

  it("extrai somente o nome da pasta (Windows e POSIX) truncado em 15 chars", () => {
    assert.equal(projectName("C:\\work\\demo"), "demo");
    assert.equal(projectName("C:\\work\\demo\\"), "demo");
    assert.equal(projectName("/home/user/servico-muito-longo-123"), "servico-muito-l");
    assert.equal(projectName("C:\\"), "");
    assert.equal(projectName("/"), "");
    assert.equal(projectName(""), "");
  });

  it("aplica todos os limites de tamanho e remove chaves proibidas no normalizeEvent", () => {
    const ev = normalizeEvent({
      agent: "claude",
      event: "PreToolUse",
      type: "",
      session: "s".repeat(80),
      cwd: "/pasta/pai/nome-de-projeto-enorme-demais",
      tool: "mcp__servidor__ferramenta_muito_longa",
      detail: "x".repeat(120),
      message: "m".repeat(150),
      prompt: "segredo do usuário",
      lastUserInput: "entrada privada",
      result: "resultado privado",
      tool_response: "resposta privada",
      transcriptPath: "/tmp/transcript.jsonl",
    });

    assertValidNormalized(ev);
    assert.equal(ev.session.length, 40);
    assert.equal(ev.project, "nome-de-projeto");
    assert.equal(ev.tool.length, 23);
    assert.equal(ev.detail.length, 60);
    assert.equal(ev.message.length, 80);
  });
});

describe("Adaptador agy (amostras reais em testdata/agy)", () => {
  it("traduz corretamente cada amostra real do agy sem vazar lastUserInput/result/transcriptPath", () => {
    const start = translateHook("agy", readFixture("agy", "SessionStart.json"));
    assertValidNormalized(start);
    assert.equal(start.agent, "agy");
    assert.equal(start.event, "SessionStart");
    assert.equal(start.session, "1f43f9ff-e1c3-4ad1-a451-420a809ac999");
    assert.equal(start.project, "demo");

    const preInv0 = translateHook("agy", readFixture("agy", "PreInvocation.json"));
    assertValidNormalized(preInv0);
    assert.equal(preInv0.event, "UserPromptSubmit");
    assert.equal(preInv0.project, "demo");

    const preTool = translateHook("agy", readFixture("agy", "PreToolUse.json"));
    assertValidNormalized(preTool);
    assert.deepEqual(preTool, {
      agent: "agy",
      event: "PreToolUse",
      type: "",
      session: "1f43f9ff-e1c3-4ad1-a451-420a809ac999",
      project: "demo",
      tool: "run_command",
      detail: "whoami",
      message: "",
    });

    const postTool = translateHook("agy", readFixture("agy", "PostToolUse.json"));
    assertValidNormalized(postTool);
    assert.equal(postTool.event, "PostToolUse");
    assert.equal(postTool.tool, "run_command");
    assert.equal(postTool.detail, "whoami");
    assert.equal(postTool.message, "");

    const postInv = translateHook("agy", readFixture("agy", "PostInvocation.json"));
    assert.equal(postInv, null);

    const stop = translateHook("agy", readFixture("agy", "Stop.json"));
    assertValidNormalized(stop);
    assert.equal(stop.event, "Stop");
    assert.equal(stop.message, "");
  });

  it("ignora PreInvocation com invocationNum > 0 e converte motivos de falha do Stop em Error", () => {
    const preInv2 = translateAgy({
      ...readFixture("agy", "PreInvocation.json"),
      invocationNum: 2,
    });
    assert.equal(preInv2, null);

    for (const reason of [
      "ERROR",
      "MAX_INVOCATIONS",
      "MAX_FORCED_INVOCATIONS",
      "MAX_TOKEN_BUDGET_EXCEEDED",
    ]) {
      const errEv = translateAgy({
        ...readFixture("agy", "Stop.json"),
        terminationReason: reason,
        error: reason === "ERROR" ? "Falha com token=segredo123" : "",
      });
      assertValidNormalized(errEv);
      assert.equal(errEv.event, "Error");
      if (reason === "ERROR") {
        assert.equal(errEv.message, "Falha com token=***");
      } else {
        assert.equal(errEv.message, reason);
      }
    }
  });
});

describe("Adaptador claude (testdata/claude)", () => {
  it("traduz todos os eventos e notificações do Claude Code", () => {
    assert.equal(
      translateClaude(readFixture("claude", "SessionStart.json")).event,
      "SessionStart",
    );

    const ups = translateClaude(readFixture("claude", "UserPromptSubmit.json"));
    assertValidNormalized(ups);
    assert.equal(ups.event, "UserPromptSubmit");
    assert.equal(ups.project, "minha-api");

    const pre = translateClaude(readFixture("claude", "PreToolUse.json"));
    assertValidNormalized(pre);
    assert.equal(pre.event, "PreToolUse");
    assert.equal(pre.tool, "Bash");
    assert.equal(pre.detail, "npm test");

    const post = translateClaude(readFixture("claude", "PostToolUse.json"));
    assertValidNormalized(post);
    assert.equal(post.event, "PostToolUse");
    assert.equal(post.tool, "Read");
    assert.equal(post.detail, "src/auth/login.ts");

    const fail = translateClaude(readFixture("claude", "PostToolUseFailure.json"));
    assertValidNormalized(fail);
    assert.equal(fail.event, "PostToolUse");

    const perm = translateClaude(readFixture("claude", "PermissionRequest.json"));
    assertValidNormalized(perm);
    assert.equal(perm.event, "PermissionRequest");
    assert.equal(perm.tool, "Bash");
    assert.equal(perm.detail, "git status");

    const notifPerm = translateClaude(
      readFixture("claude", "Notification-permission_prompt.json"),
    );
    assertValidNormalized(notifPerm);
    assert.equal(notifPerm.event, "PermissionRequest");
    assert.equal(notifPerm.type, "");

    const notifIdle = translateClaude(
      readFixture("claude", "Notification-idle_prompt.json"),
    );
    assertValidNormalized(notifIdle);
    assert.equal(notifIdle.event, "Notification");
    assert.equal(notifIdle.type, "idle_prompt");

    const notifElicit = translateClaude(
      readFixture("claude", "Notification-elicitation_dialog.json"),
    );
    assertValidNormalized(notifElicit);
    assert.equal(notifElicit.event, "Notification");
    assert.equal(notifElicit.type, "idle_prompt");

    const stop = translateClaude(readFixture("claude", "Stop.json"));
    assertValidNormalized(stop);
    assert.equal(stop.event, "Stop");

    const end = translateClaude(readFixture("claude", "SessionEnd.json"));
    assertValidNormalized(end);
    assert.equal(end.event, "SessionEnd");
  });
});

describe("Adaptador gemini (testdata/gemini)", () => {
  it("traduz eventos BeforeAgent/BeforeTool/AfterTool/ToolPermission/AfterAgent", () => {
    const s = translateGemini(readFixture("gemini", "SessionStart.json"));
    assertValidNormalized(s);
    assert.equal(s.event, "SessionStart");
    assert.equal(s.project, "frontend-app");

    const ba = translateGemini(readFixture("gemini", "BeforeAgent.json"));
    assertValidNormalized(ba);
    assert.equal(ba.event, "UserPromptSubmit");

    const bt = translateGemini(readFixture("gemini", "BeforeTool.json"));
    assertValidNormalized(bt);
    assert.equal(bt.event, "PreToolUse");
    assert.equal(bt.tool, "run_shell_command");
    assert.equal(bt.detail, "npm run build");

    const at = translateGemini(readFixture("gemini", "AfterTool.json"));
    assertValidNormalized(at);
    assert.equal(at.event, "PostToolUse");
    assert.equal(at.detail, "src/App.tsx");

    const tp = translateGemini(
      readFixture("gemini", "Notification-ToolPermission.json"),
    );
    assertValidNormalized(tp);
    assert.equal(tp.event, "PermissionRequest");
    assert.equal(tp.tool, "run_shell_command");
    assert.equal(tp.detail, "rm -rf dist");

    const aa = translateGemini(readFixture("gemini", "AfterAgent.json"));
    assertValidNormalized(aa);
    assert.equal(aa.event, "Stop");

    const se = translateGemini(readFixture("gemini", "SessionEnd.json"));
    assertValidNormalized(se);
    assert.equal(se.event, "SessionEnd");
  });
});

describe("Adaptador codex (testdata/codex)", () => {
  it("traduz eventos do Codex e mascara/corta last_assistant_message no Stop", () => {
    const start = translateCodex(readFixture("codex", "SessionStart.json"));
    assertValidNormalized(start);
    assert.equal(start.project, "servico-pagamen"); // truncado em 15 chars

    const ups = translateCodex(readFixture("codex", "UserPromptSubmit.json"));
    assertValidNormalized(ups);
    assert.equal(ups.event, "UserPromptSubmit");

    const pre = translateCodex(readFixture("codex", "PreToolUse.json"));
    assertValidNormalized(pre);
    assert.equal(pre.event, "PreToolUse");
    assert.equal(pre.detail, "cargo test");

    const perm = translateCodex(readFixture("codex", "PermissionRequest.json"));
    assertValidNormalized(perm);
    assert.equal(perm.event, "PermissionRequest");
    assert.ok(perm.detail.includes("Authorization: Bearer ***"));

    const post = translateCodex(readFixture("codex", "PostToolUse.json"));
    assertValidNormalized(post);
    assert.equal(post.event, "PostToolUse");

    const stop = translateCodex(readFixture("codex", "Stop.json"));
    assertValidNormalized(stop);
    assert.equal(stop.event, "Stop");
    assert.ok(stop.message.includes("token=***"));
    assert.equal(stop.message.length, 80);

    const end = translateCodex(readFixture("codex", "SessionEnd.json"));
    assertValidNormalized(end);
    assert.equal(end.event, "SessionEnd");
  });
});

describe("Adaptador e plugin opencode (testdata/opencode)", () => {
  it("traduz todos os eventos em testdata/opencode tanto no Hub quanto no plugin", () => {
    const createdRaw = readFixture("opencode", "session.created.json");
    const created = translateOpencode(createdRaw);
    assertValidNormalized(created);
    assert.equal(created.event, "SessionStart");
    assert.equal(created.session, "oc-sess-77");
    assert.equal(created.project, "painel-web");
    assert.deepEqual(buildNormalizedFromBusEvent(createdRaw), created);

    // Formato 2.x ({ id, type, location, data }), chaves vistas no OpenCode 2.1 real
    const v2Created = readFixture("opencode", "v2-session.created.json");
    const v2c = translateOpencode(v2Created);
    assertValidNormalized(v2c);
    assert.equal(v2c.event, "SessionStart");
    assert.equal(v2c.session, "ses_v2_abc");
    assert.equal(v2c.project, "painel-web");
    assert.deepEqual(buildNormalizedFromBusEvent(v2Created), v2c);
    for (const [file, expected] of [
      ["v2-session.execution.started.json", "UserPromptSubmit"],
      ["v2-session.execution.succeeded.json", "Stop"],
    ]) {
      const raw = readFixture("opencode", file);
      const hubEv = translateOpencode(raw);
      assertValidNormalized(hubEv);
      assert.equal(hubEv.event, expected);
      assert.equal(hubEv.session, "ses_v2_abc");
      assert.deepEqual(buildNormalizedFromBusEvent(raw), hubEv);
    }
    // Eventos de streaming do 2.x são ignorados
    assert.equal(
      translateOpencode({ id: "e", type: "session.text.delta", data: { sessionID: "s" } }),
      null,
    );

    const busyRaw = readFixture("opencode", "session.status-busy.json");
    const busy = translateOpencode(busyRaw);
    assertValidNormalized(busy);
    assert.equal(busy.event, "UserPromptSubmit");
    assert.deepEqual(buildNormalizedFromBusEvent(busyRaw), busy);

    // Status não-busy deve ser ignorado
    assert.equal(
      translateOpencode({
        type: "session.status",
        properties: { sessionID: "oc-sess-77", status: { type: "idle" } },
      }),
      null,
    );

    const beforeRaw = readFixture("opencode", "tool.execute.before.json");
    const before = translateOpencode(beforeRaw);
    assertValidNormalized(before);
    assert.equal(before.event, "PreToolUse");
    assert.equal(before.tool, "bash");
    assert.equal(before.detail, "pnpm test");
    assert.deepEqual(
      buildNormalizedFromToolHook(
        "PreToolUse",
        beforeRaw.input,
        beforeRaw.output,
      ),
      before,
    );

    const afterRaw = readFixture("opencode", "tool.execute.after.json");
    const after = translateOpencode(afterRaw);
    assertValidNormalized(after);
    assert.equal(after.event, "PostToolUse");
    assert.deepEqual(
      buildNormalizedFromToolHook("PostToolUse", afterRaw.input, afterRaw.output),
      after,
    );

    const permAskedRaw = readFixture("opencode", "permission.asked.json");
    const permAsked = translateOpencode(permAskedRaw);
    assertValidNormalized(permAsked);
    assert.equal(permAsked.event, "PermissionRequest");
    assert.equal(permAsked.tool, "bash");
    assert.equal(permAsked.detail, "rm -rf dist");
    assert.deepEqual(buildNormalizedFromBusEvent(permAskedRaw), permAsked);

    const permRepliedRaw = readFixture("opencode", "permission.replied.json");
    const permReplied = translateOpencode(permRepliedRaw);
    assertValidNormalized(permReplied);
    assert.equal(permReplied.event, "PostToolUse");

    const idleRaw = readFixture("opencode", "session.idle.json");
    const idle = translateOpencode(idleRaw);
    assertValidNormalized(idle);
    assert.equal(idle.event, "Stop");

    const errRaw = readFixture("opencode", "session.error.json");
    const errEv = translateOpencode(errRaw);
    assertValidNormalized(errEv);
    assert.equal(errEv.event, "Error");
    assert.equal(errEv.message, "Falha de autenticação key=***");
    assert.deepEqual(buildNormalizedFromBusEvent(errRaw), errEv);

    const delRaw = readFixture("opencode", "session.deleted.json");
    const delEv = translateOpencode(delRaw);
    assertValidNormalized(delEv);
    assert.equal(delEv.event, "SessionEnd");

    // Leitura defensiva quando propriedades vêm na raiz (sem .properties)
    const flatPerm = buildNormalizedFromBusEvent({
      type: "permission.asked",
      sessionID: "flat-1",
      cwd: "/tmp/app",
      permission: "edit",
      patterns: ["src/index.ts"],
    });
    assertValidNormalized(flatPerm);
    assert.equal(flatPerm.event, "PermissionRequest");
    assert.equal(flatPerm.tool, "edit");
    assert.equal(flatPerm.detail, "src/index.ts");
  });
});
