// Grok Build no modo terminal: tradução (camelCase e PascalCase), pedido de
// aprovação pelo PreToolUse pendente, instalação em HOME temporário.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { translateGrok, translateHook } from "../lib/adapters.mjs";
import { installHooks, uninstallHooks } from "../lib/install.mjs";
import { normalizeEvent } from "../lib/redact.mjs";
import { SessionStore, shouldDirectHookSend } from "../lib/sessions.mjs";

const WORKSPACE = "C:\\Users\\dev\\empresa\\notebook-app-interno";
const SESSION = "conv-terminal-0001";

// Amostras falsas do modo terminal (formato camelCase de hook_event_name).
const term = (hookEventName, extra = {}) => ({
  hookEventName,
  sessionId: SESSION,
  cwd: `${WORKSPACE}\\src`,
  workspaceRoot: WORKSPACE,
  userEmail: "dev@empresa.com",
  prompt: "segredo do usuario token=abcdef123456",
  toolInput: { command: "curl -H 'Authorization: Bearer sk-abcdefghijklmnop' x" },
  toolOutput: "saida sigilosa",
  ...extra,
});

const NO_LEAK = [
  "segredo do usuario",
  "abcdef123456",
  "sk-abcdefghijklmnop",
  "saida sigilosa",
  "dev@empresa.com",
  "curl",
];

const tmpDirs = [];
function makeHome() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hub-grok-tui-"));
  tmpDirs.push(d);
  return d;
}

after(() => {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeStore(startMs = 1_000_000) {
  let clock = startMs;
  const store = new SessionStore({ now: () => clock });
  return { store, tick: (ms = 1000) => (clock += ms) };
}

function ev(agent, event, overrides = {}) {
  return normalizeEvent({
    agent,
    event,
    type: "",
    session: "s1",
    project: "notebook-app",
    tool: "",
    detail: "",
    message: "",
    ...overrides,
  });
}

describe("translateGrok: modo terminal (camelCase e PascalCase)", () => {
  const cases = [
    ["sessionStart", "SessionStart", ""],
    ["userPromptSubmit", "UserPromptSubmit", ""],
    ["preToolUse", "PreToolUse", "Shell"],
    ["postToolUse", "PostToolUse", "Read"],
    ["postToolUseFailure", "PostToolUse", "Grep"],
    ["permissionDenied", "PostToolUse", "Shell"],
    ["stop", "Stop", ""],
    ["stopFailure", "Error", ""],
    ["sessionEnd", "SessionEnd", ""],
  ];

  for (const [name, want, tool] of cases) {
    it(`${name} → ${want}`, () => {
      const raw = term(name, { toolName: tool || undefined });
      const out = translateGrok(raw);
      assert.deepEqual(out, {
        agent: "grok",
        event: want,
        type: "",
        session: SESSION,
        project: "notebook-app-in",
        tool,
        detail: "",
        message: "",
      });
      assert.deepEqual(translateHook("grok", raw), out);
    });
  }

  it("notification vira Notification com type grok_notification, sem texto", () => {
    const out = translateGrok(term("notification", { message: "Aprova o comando?" }));
    assert.equal(out.event, "Notification");
    assert.equal(out.type, "grok_notification");
    assert.equal(out.message, "");
  });

  it("toolName tem prioridade sobre tool_name; cai para tool_name em snake_case", () => {
    assert.equal(translateGrok({ hook_event_name: "pretooluse", tool_name: "Bash" }).tool, "Bash");
    assert.equal(
      translateGrok({ hookEventName: "preToolUse", toolName: "Write", tool_name: "Bash" }).tool,
      "Write",
    );
  });

  it("nunca carrega prompt, toolInput, toolOutput, e-mail nem comando", () => {
    for (const name of ["userPromptSubmit", "preToolUse", "postToolUse", "notification", "stop"]) {
      const text = JSON.stringify(translateGrok(term(name)));
      for (const leak of NO_LEAK) assert.ok(!text.includes(leak), `${name} vazou: ${leak}`);
    }
  });

  it("eventos sem mapeamento continuam ignorados", () => {
    for (const hookEventName of ["subagentStart", "preCompact", "postCompact", "xyz"]) {
      assert.equal(translateGrok({ hookEventName }), null, hookEventName);
    }
  });
});

describe("SessionStore: aprovação do Grok pelo PreToolUse pendente", () => {
  const grok = (event, o = {}) => ev("grok", event, { session: "g1", ...o });

  it("PreToolUse → Notification gera PermissionRequest com a ferramenta", () => {
    const { store, tick } = makeStore();
    store.applyEvent(grok("PreToolUse", { tool: "Shell" }));
    tick();
    const res = store.applyEvent(grok("Notification", { type: "grok_notification" }));
    assert.equal(res.forwardToHook, true);
    assert.equal(res.forwardEvent.event, "PermissionRequest");
    assert.equal(res.forwardEvent.tool, "Shell");
    assert.equal(res.forwardEvent.type, "");
    const [s] = store.ordered();
    assert.equal(s.state, "needs_you");
    assert.equal(s.hasOpenCard, true);
  });

  it("o PostToolUse depois do pedido fecha o cartão", () => {
    const { store, tick } = makeStore();
    store.applyEvent(grok("PreToolUse", { tool: "Shell" }));
    store.applyEvent(grok("Notification", { type: "grok_notification" }));
    tick();
    const res = store.applyEvent(grok("PostToolUse", { tool: "Shell" }));
    assert.equal(res.forwardToHook, true);
    assert.equal(res.forwardEvent.event, "PostToolUse");
    assert.equal(store.ordered()[0].hasOpenCard, false);
  });

  it("Notification sem PreToolUse é ignorada (sem cartão, sem envio)", () => {
    const { store } = makeStore();
    const res = store.applyEvent(grok("Notification", { type: "grok_notification" }));
    assert.equal(res.forwardToHook, false);
    assert.equal(res.forwardEvent, null);
    assert.equal(store.ordered()[0].state, "idle");
  });

  it("PreToolUse → PostToolUse não gera cartão nem envio", () => {
    const { store, tick } = makeStore();
    store.applyEvent(grok("PreToolUse", { tool: "Read" }));
    tick();
    const res = store.applyEvent(grok("PostToolUse", { tool: "Read" }));
    assert.equal(res.forwardToHook, false);
    assert.equal(res.forwardEvent, null);
    assert.equal(store.ordered()[0].state, "working");
  });

  it("UserPromptSubmit, Stop, Error e SessionEnd limpam o pendente", () => {
    for (const clear of ["UserPromptSubmit", "Stop", "Error"]) {
      const { store } = makeStore();
      store.applyEvent(grok("PreToolUse", { tool: "Shell" }));
      store.applyEvent(grok(clear));
      const res = store.applyEvent(grok("Notification", { type: "grok_notification" }));
      assert.equal(res.forwardToHook, false, clear);
    }
    const { store } = makeStore();
    store.applyEvent(grok("PreToolUse", { tool: "Shell" }));
    store.applyEvent(grok("SessionEnd"));
    assert.equal(store.size, 0);
  });

  it("o evento encaminhado de um Stop comum continua sendo o próprio Stop", () => {
    const { store } = makeStore();
    const res = store.applyEvent(grok("Stop"));
    assert.equal(res.forwardEvent.event, "Stop");
    assert.equal(res.elapsedS, 0);
  });

  it("outros agentes não mudam: Notification grok_notification e PreToolUse não criam aprovação", () => {
    const { store } = makeStore();
    store.applyEvent(ev("claude", "PreToolUse", { session: "c1", tool: "Bash" }));
    const res = store.applyEvent(ev("claude", "Notification", { session: "c1", type: "grok_notification" }));
    assert.equal(res.forwardToHook, false);
    assert.equal(res.forwardEvent, null);
    assert.equal(store.ordered()[0].state, "working");

    const stop = store.applyEvent(ev("agy", "Stop", { session: "a1" }));
    assert.equal(stop.forwardEvent.event, "Stop");
    assert.equal(store.ordered().find((s) => s.agent === "agy").state, "your_turn");
  });

  it("notificação de inatividade do Claude continua virando your_turn", () => {
    const { store } = makeStore();
    const res = store.applyEvent(ev("claude", "Notification", { session: "c2", type: "idle_prompt" }));
    assert.equal(res.forwardToHook, true);
    assert.equal(res.forwardEvent.event, "Notification");
    assert.equal(store.ordered()[0].state, "your_turn");
  });

  it("aparelho: Notification do modo terminal não é enviado pelo fallback direto", () => {
    assert.equal(
      shouldDirectHookSend(ev("grok", "Notification", { type: "grok_notification" })),
      false,
    );
    assert.equal(shouldDirectHookSend(ev("claude", "Notification", { type: "idle_prompt" })), true);
    assert.equal(shouldDirectHookSend(ev("grok", "PostToolUse")), true);
  });
});

describe("install/uninstall do grok em HOME temporário", () => {
  const GROK_EVENTS = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionDenied",
    "Notification",
    "Stop",
    "StopFailure",
    "SessionEnd",
  ];

  it("install grok grava ~/.grok/hooks/desk-hub.json e uninstall apaga o arquivo", () => {
    const home = makeHome();
    const [res] = installHooks("grok", { homeDir: home });
    assert.equal(res.ok, true);
    assert.equal(res.backupPath, null);
    const filePath = path.join(home, ".grok", "hooks", "desk-hub.json");
    assert.equal(res.filePath, filePath);

    const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.deepEqual(Object.keys(doc.hooks).sort(), [...GROK_EVENTS].sort());
    for (const name of GROK_EVENTS) {
      const [group] = doc.hooks[name];
      assert.equal(group.matcher, "");
      assert.equal(group.hooks[0].type, "command");
      assert.equal(group.hooks[0].timeout, 5);
      assert.match(group.hooks[0].command, /desk-hub\.mjs" hook grok$/);
    }

    const [un] = uninstallHooks("grok", { homeDir: home });
    assert.equal(un.ok, true);
    assert.equal(un.changed, true);
    assert.equal(fs.existsSync(filePath), false);
  });

  it("reinstalar faz backup do arquivo existente antes de sobrescrever", () => {
    const home = makeHome();
    installHooks("grok", { homeDir: home });
    const [second] = installHooks("grok", { homeDir: home });
    assert.ok(second.backupPath);
    assert.ok(fs.existsSync(second.backupPath));
  });

  it("uninstall não apaga um desk-hub.json que não é nosso", () => {
    const home = makeHome();
    const dir = path.join(home, ".grok", "hooks");
    fs.mkdirSync(dir, { recursive: true });
    const other = path.join(dir, "desk-hub.json");
    fs.writeFileSync(other, '{"hooks":{}}', "utf8");
    const [un] = uninstallHooks("grok", { homeDir: home });
    assert.equal(un.changed, false);
    assert.equal(fs.existsSync(other), true);
  });

  it("install all inclui grok só quando ~/.grok existe", () => {
    const home = makeHome();
    const without = installHooks("all", { homeDir: home });
    assert.ok(!without.some((r) => r.agent === "grok"));

    fs.mkdirSync(path.join(home, ".grok"), { recursive: true });
    const withDir = installHooks("all", { homeDir: home });
    assert.ok(withDir.some((r) => r.agent === "grok" && r.ok));
  });
});
