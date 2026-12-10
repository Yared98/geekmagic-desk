import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeEvent } from "../lib/redact.mjs";
import {
  MAX_SESSIONS,
  MAX_STATE_JSON_BYTES,
  SessionStore,
  toDeviceHookBody,
} from "../lib/sessions.mjs";

function makeEv(overrides) {
  return normalizeEvent({
    agent: "claude",
    event: "PreToolUse",
    type: "",
    session: "s1",
    project: "api",
    tool: "Bash",
    detail: "",
    message: "",
    ...overrides,
  });
}

describe("SessionStore: estados, relógio falso, ordenação e limites 12/1800 B", () => {
  it("aplica transições de estado corretas para Claude e demais IAs", () => {
    let clock = 1_000_000;
    const store = new SessionStore({ now: () => clock });

    store.applyEvent(
      makeEv({ agent: "claude", session: "c1", event: "SessionStart" }),
    );
    assert.equal(store.ordered()[0].state, "idle");

    clock += 1000;
    store.applyEvent(
      makeEv({
        agent: "claude",
        session: "c1",
        event: "PreToolUse",
        tool: "Read",
      }),
    );
    assert.equal(store.ordered()[0].state, "working");
    assert.equal(store.ordered()[0].tool, "Read");

    clock += 1000;
    store.applyEvent(
      makeEv({
        agent: "claude",
        session: "c1",
        event: "PermissionRequest",
        tool: "Bash",
      }),
    );
    assert.equal(store.ordered()[0].state, "needs_you");
    assert.equal(store.ordered()[0].tool, "Bash");

    clock += 1000;
    store.applyEvent(
      makeEv({ agent: "claude", session: "c1", event: "PostToolUse" }),
    );
    assert.equal(store.ordered()[0].state, "working");

    // Stop do Claude -> done
    clock += 1000;
    store.applyEvent(makeEv({ agent: "claude", session: "c1", event: "Stop" }));
    assert.equal(store.ordered()[0].state, "done");

    // Stop de IA que não é Claude -> your_turn
    clock += 1000;
    store.applyEvent(makeEv({ agent: "agy", session: "a1", event: "Stop" }));
    const agyRec = store.ordered().find((s) => s.agent === "agy");
    assert.equal(agyRec.state, "your_turn");

    // Notification idle_prompt -> your_turn
    clock += 1000;
    store.applyEvent(
      makeEv({
        agent: "claude",
        session: "c1",
        event: "Notification",
        type: "idle_prompt",
      }),
    );
    const claudeRec = store.ordered().find((s) => s.agent === "claude");
    assert.equal(claudeRec.state, "your_turn");

    // Error -> error
    clock += 1000;
    store.applyEvent(
      makeEv({ agent: "gemini", session: "g1", event: "Error", message: "boom" }),
    );
    const geminiRec = store.ordered().find((s) => s.agent === "gemini");
    assert.equal(geminiRec.state, "error");

    // SessionEnd -> sai da lista
    clock += 1000;
    store.applyEvent(
      makeEv({ agent: "gemini", session: "g1", event: "SessionEnd" }),
    );
    assert.equal(
      store.ordered().find((s) => s.agent === "gemini"),
      undefined,
    );
  });

  it("aplica regras de tempo: working 10 min -> idle e inativas 30 min -> saem", () => {
    let clock = 0;
    const store = new SessionStore({ now: () => clock });

    store.applyEvent(
      makeEv({ agent: "claude", session: "w1", event: "PreToolUse" }),
    );
    store.applyEvent(
      makeEv({ agent: "claude", session: "d1", event: "Stop" }),
    );
    store.applyEvent(
      makeEv({ agent: "agy", session: "y1", event: "Stop" }),
    );
    store.applyEvent(
      makeEv({ agent: "codex", session: "e1", event: "Error" }),
    );
    store.applyEvent(
      makeEv({ agent: "gemini", session: "n1", event: "PermissionRequest" }),
    );

    // 9 min 59 s: working continua working
    clock = 9 * 60 * 1000 + 59_000;
    assert.equal(
      store.ordered().find((s) => s.session === "w1").state,
      "working",
    );

    // 10 min: working -> idle
    clock = 10 * 60 * 1000;
    const wAfter10 = store.ordered().find((s) => s.session === "w1");
    assert.equal(wAfter10.state, "idle");
    assert.equal(store.buildDeviceState(clock).sessions.find((s) => s.agent === "claude" && s.state === "idle").age_s, 600);

    // 29 min 59 s: todas ainda presentes
    clock = 29 * 60 * 1000 + 59_000;
    assert.equal(store.ordered().length, 5);

    // 30 min sem evento: done, your_turn, error e idle saem; needs_you permanece
    clock = 30 * 60 * 1000;
    const left = store.ordered();
    assert.equal(left.length, 1);
    assert.equal(left[0].session, "n1");
    assert.equal(left[0].state, "needs_you");
  });

  it("ordena por needs_you, your_turn, error, working, idle, done e mais recente primeiro", () => {
    let clock = 1000;
    const store = new SessionStore({ now: () => clock });

    // Inserimos várias sessões em ordens e horários distintos
    store.applyEvent(
      makeEv({ session: "done-old", project: "done-old", event: "Stop" }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({ session: "done-new", project: "done-new", event: "Stop" }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({ session: "idle-1", project: "idle-1", event: "SessionStart" }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({ session: "work-old", project: "work-old", event: "PreToolUse" }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({ session: "work-new", project: "work-new", event: "PreToolUse" }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({ session: "err-1", project: "err-1", event: "Error" }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({
        agent: "agy",
        session: "turn-old",
        project: "turn-old",
        event: "Stop",
      }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({
        agent: "codex",
        session: "turn-new",
        project: "turn-new",
        event: "Stop",
      }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({
        session: "need-old",
        project: "need-old",
        event: "PermissionRequest",
      }),
    );
    clock += 1000;
    store.applyEvent(
      makeEv({
        session: "need-new",
        project: "need-new",
        event: "PermissionRequest",
      }),
    );

    const projects = store.ordered().map((s) => s.project);
    assert.deepEqual(projects, [
      "need-new",
      "need-old",
      "turn-new",
      "turn-old",
      "err-1",
      "work-new",
      "work-old",
      "idle-1",
      "done-new",
      "done-old",
    ]);
  });

  it("corta a lista enviada ao aparelho em no máximo 12 sessões e 1800 bytes UTF-8", () => {
    let clock = 10_000;
    const store = new SessionStore({ now: () => clock });

    for (let i = 0; i < 18; i++) {
      clock += 1000;
      store.applyEvent(
        makeEv({
          agent: "opencode",
          session: `sess-${i}`,
          project: `projeto-num-${String(i).padStart(2, "0")}`,
          event: "PreToolUse",
          tool: "ferramenta_bem_comprida",
        }),
      );
    }

    const built = store.buildDeviceState(clock);
    assert.ok(built.sessions.length <= MAX_SESSIONS);
    assert.equal(built.sessions.length, 12);
    assert.ok(built.bytes <= MAX_STATE_JSON_BYTES);
    // Sessão mais recente (17) vem primeiro
    assert.equal(built.sessions[0].project, "projeto-num-17");

    // Força entradas que excederiam 1800 bytes se houvesse muitas grandes (ex.: age_s enorme + strings no limite)
    const storeLarge = new SessionStore({ now: () => 999_999_999_000 });
    for (let i = 0; i < 12; i++) {
      // Caracteres UTF-8 multi-byte no nome da pasta (ex.: 15 × 3 bytes = 45 bytes por campo)
      storeLarge.applyEvent(
        {
          agent: "opencode",
          event: "Needs", // bypass via applyEvent normal
          ...makeEv({
            agent: "opencode",
            session: `big-${i}`,
            project: "─".repeat(15),
            event: "PermissionRequest",
            tool: "─".repeat(23),
          }),
        },
        0,
      );
    }
    const builtLarge = storeLarge.buildDeviceState(999_999_999_000);
    assert.ok(builtLarge.bytes <= MAX_STATE_JSON_BYTES,
      `JSON excedeu 1800 B: ${builtLarge.bytes}`,
    );
    assert.ok(builtLarge.sessions.length < 12);
  });

  it("calcula elapsed_s no Stop desde o último UserPromptSubmit (0 se não souber)", () => {
    let clock = 1_000_000;
    const store = new SessionStore({ now: () => clock });

    // Stop sem UserPromptSubmit prévio -> elapsed_s = 0
    const stop0Ev = makeEv({ agent: "claude", session: "s0", event: "Stop" });
    const res0 = store.applyEvent(stop0Ev);
    assert.equal(res0.elapsedS, 0);
    assert.equal(toDeviceHookBody(stop0Ev, res0).elapsed_s, 0);

    // UserPromptSubmit -> 75 s depois Stop -> elapsed_s = 75
    const promptEv = makeEv({
      agent: "claude",
      session: "s1",
      event: "UserPromptSubmit",
    });
    const resPrompt = store.applyEvent(promptEv);
    assert.equal(resPrompt.elapsedS, undefined);
    assert.equal("elapsed_s" in toDeviceHookBody(promptEv), false);

    clock += 75_400;
    const stop1Ev = makeEv({ agent: "claude", session: "s1", event: "Stop" });
    const res1 = store.applyEvent(stop1Ev);
    assert.equal(res1.elapsedS, 75);
    assert.equal(toDeviceHookBody(stop1Ev, res1).elapsed_s, 75);

    // Segundo Stop sem novo UserPromptSubmit -> volta para 0
    clock += 10_000;
    const res2 = store.applyEvent(stop1Ev);
    assert.equal(res2.elapsedS, 0);
    assert.equal(toDeviceHookBody(stop1Ev, res2).elapsed_s, 0);
  });
});
