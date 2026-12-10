// Estado das sessões (<ia>:<session>), regras de tempo, ordenação, filtro de
// encaminhamento para /hook e montagem compacta para POST /api/desk/state.

export const WORKING_TO_IDLE_MS = 10 * 60 * 1000; // 10 min
export const EXPIRE_INACTIVE_MS = 30 * 60 * 1000; // 30 min
export const MAX_SESSIONS = 12;
export const MAX_STATE_JSON_BYTES = 1800;

export const STATE_PRIORITY = Object.freeze({
  needs_you: 0,
  your_turn: 1,
  error: 2,
  working: 3,
  idle: 4,
  done: 5,
});

const EXPIRABLE_STATES = new Set(["done", "your_turn", "error", "idle"]);
const CARD_OPENING_EVENTS = new Set([
  "PermissionRequest",
  "Notification",
  "Stop",
  "Error",
]);
const CARD_CLEARING_IF_OPEN_EVENTS = new Set([
  "PostToolUse",
  "UserPromptSubmit",
]);

export class SessionStore {
  constructor({ now = () => Date.now() } = {}) {
    this._now = now;
    this._map = new Map();
    this._seq = 0;
  }

  static keyFor(agent, session) {
    const a = agent || "other";
    const s = session || "default";
    return `${a}:${s}`;
  }

  /**
   * Aplica as regras de tempo (10 min working -> idle; 30 min done/your_turn/error/idle -> sai).
   * Retorna true se algum estado mudou ou sessão expirou.
   */
  sweep(nowMs = this._now()) {
    let changed = false;
    for (const [key, rec] of this._map.entries()) {
      const elapsed = nowMs - rec.lastEventAt;
      if (rec.state === "working" && elapsed >= WORKING_TO_IDLE_MS) {
        rec.state = "idle";
        changed = true;
      }
      if (EXPIRABLE_STATES.has(rec.state) && elapsed >= EXPIRE_INACTIVE_MS) {
        this._map.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Processa um evento normalizado e decide se ele deve ser encaminhado ao
   * POST /hook?agent=<ia> do aparelho.
   *
   * Retorna { forwardToHook, listChanged, forwardEvent, elapsedS? }.
   * `forwardEvent` é o evento a enviar ao aparelho (null se não encaminha).
   * Para o Grok (modo terminal), uma Notification de "pedido" só vira
   * PermissionRequest quando houve um PreToolUse pendente (rec.pendingTool).
   */
  applyEvent(ev, nowMs = this._now()) {
    const beforeSig = this.signature(nowMs);

    const key = SessionStore.keyFor(ev.agent, ev.session);
    const existing = this._map.get(key);

    if (ev.event === "SessionEnd") {
      this._map.delete(key);
      const afterSig = this.signature(nowMs);
      return {
        forwardToHook: true,
        listChanged: beforeSig !== afterSig,
        forwardEvent: ev,
      };
    }

    const rec = existing ?? {
      key,
      agent: ev.agent,
      session: ev.session || "default",
      project: ev.project || "",
      state: "idle",
      tool: "",
      lastEventAt: nowMs,
      turnStartedAt: null,
      hasOpenCard: false,
      pendingTool: "",
      seq: 0,
    };

    if (ev.project) rec.project = ev.project;
    if (ev.tool) rec.tool = ev.tool;
    rec.lastEventAt = nowMs;
    rec.seq = ++this._seq;

    const isGrok = ev.agent === "grok";
    let forwardToHook = false;
    let forwardEvent = null;
    let elapsedS;

    switch (ev.event) {
      case "SessionStart":
        if (!existing) rec.state = "idle";
        forwardToHook = false;
        break;
      case "UserPromptSubmit":
        rec.state = "working";
        rec.turnStartedAt = nowMs;
        if (isGrok) rec.pendingTool = "";
        if (rec.hasOpenCard) {
          forwardToHook = true;
          rec.hasOpenCard = false;
        }
        break;
      case "PreToolUse":
        rec.state = "working";
        // Mantém hasOpenCard caso uma aprovação anterior esteja aguardando o fim da ferramenta.
        if (isGrok) rec.pendingTool = ev.tool || "";
        forwardToHook = false;
        break;
      case "PostToolUse":
        rec.state = "working";
        if (isGrok) rec.pendingTool = "";
        if (rec.hasOpenCard) {
          forwardToHook = true;
          rec.hasOpenCard = false;
        }
        break;
      case "PermissionRequest":
        rec.state = "needs_you";
        rec.hasOpenCard = true;
        forwardToHook = true;
        break;
      case "Notification":
        if (ev.type === "idle_prompt") {
          rec.state = "your_turn";
          rec.hasOpenCard = true;
          forwardToHook = true;
        } else if (
          isGrok &&
          ev.type === "grok_notification" &&
          rec.pendingTool
        ) {
          // Grok (terminal): a notificação com ferramenta pendente é um pedido de aprovação.
          rec.state = "needs_you";
          rec.hasOpenCard = true;
          forwardToHook = true;
          forwardEvent = {
            ...ev,
            event: "PermissionRequest",
            type: "",
            tool: rec.pendingTool,
          };
        }
        break;
      case "Stop":
        rec.state = ev.agent === "claude" ? "done" : "your_turn";
        if (isGrok) rec.pendingTool = "";
        rec.hasOpenCard = true;
        forwardToHook = true;
        elapsedS =
          rec.turnStartedAt !== null && Number.isFinite(rec.turnStartedAt)
            ? Math.max(0, Math.floor((nowMs - rec.turnStartedAt) / 1000))
            : 0;
        rec.turnStartedAt = null;
        break;
      case "Error":
        rec.state = "error";
        if (isGrok) rec.pendingTool = "";
        rec.hasOpenCard = true;
        forwardToHook = true;
        break;
      default:
        forwardToHook = false;
        break;
    }

    if (forwardToHook && forwardEvent === null) forwardEvent = ev;

    this._map.set(key, rec);
    const afterSig = this.signature(nowMs);

    return {
      forwardToHook,
      listChanged: beforeSig !== afterSig,
      forwardEvent: forwardToHook ? forwardEvent : null,
      ...(elapsedS !== undefined ? { elapsedS } : {}),
    };
  }

  /**
   * Retorna todas as sessões ativas já ordenadas por prioridade de estado e recência.
   */
  ordered(nowMs = this._now()) {
    this.sweep(nowMs);
    const list = Array.from(this._map.values());
    list.sort((a, b) => {
      const pa = STATE_PRIORITY[a.state] ?? 99;
      const pb = STATE_PRIORITY[b.state] ?? 99;
      if (pa !== pb) return pa - pb;
      if (b.lastEventAt !== a.lastEventAt) return b.lastEventAt - a.lastEventAt;
      return b.seq - a.seq;
    });
    return list;
  }

  /**
   * Assinatura estrutural (sem age_s) para detectar mudanças reais na lista.
   */
  signature(nowMs = this._now()) {
    const ord = this.ordered(nowMs).slice(0, MAX_SESSIONS);
    return ord
      .map((s) => `${s.key}|${s.project}|${s.state}|${s.tool}`)
      .join(";");
  }

  /**
   * Monta o payload de POST /api/desk/state respeitando:
   * - ordem needs_you, your_turn, error, working, idle, done e mais recente primeiro
   * - máximo 12 sessões
   * - máximo 1800 bytes de JSON UTF-8 (cortando do fim)
   */
  buildDeviceState(nowMs = this._now()) {
    const ord = this.ordered(nowMs).slice(0, MAX_SESSIONS);
    const sessions = ord.map((s) => ({
      agent: s.agent,
      project: s.project,
      state: s.state,
      tool: s.tool,
      age_s: Math.max(0, Math.floor((nowMs - s.lastEventAt) / 1000)),
    }));

    let json = JSON.stringify({ sessions });
    while (
      sessions.length > 0 &&
      Buffer.byteLength(json, "utf8") > MAX_STATE_JSON_BYTES
    ) {
      sessions.pop();
      json = JSON.stringify({ sessions });
    }

    return {
      sessions,
      json,
      bytes: Buffer.byteLength(json, "utf8"),
    };
  }

  /**
   * Lista detalhada para GET /status local do Hub (sem segredos).
   */
  statusSnapshot(nowMs = this._now()) {
    return this.ordered(nowMs).map((s) => ({
      agent: s.agent,
      session: s.session,
      project: s.project,
      state: s.state,
      tool: s.tool,
      age_s: Math.max(0, Math.floor((nowMs - s.lastEventAt) / 1000)),
      hasOpenCard: s.hasOpenCard,
    }));
  }

  /**
   * Sessão mais recente de uma IA (e de um projeto, se vier), para /notify
   * sem `session`. Devolve o id da sessão ou "".
   */
  latestSession(agent, project = "") {
    let best = null;
    for (const rec of this._map.values()) {
      if (rec.agent !== agent) continue;
      if (project && rec.project !== project) continue;
      if (!best || rec.seq > best.seq) best = rec;
    }
    return best ? best.session : "";
  }

  get size() {
    return this._map.size;
  }
}

export function toDeviceHookBody(ev, extra = {}) {
  const body = {
    event: ev.event,
    type: ev.type,
    session: ev.session,
    cwd: ev.project,
    tool: ev.tool,
    detail: ev.detail,
    message: ev.message,
  };
  if (ev.event === "Stop") {
    const raw =
      typeof extra === "number"
        ? extra
        : (extra?.elapsed_s ?? extra?.elapsedS ?? 0);
    body.elapsed_s = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  }
  return body;
}

export function shouldDirectHookSend(ev) {
  if (!ev) return false;
  if (ev.event === "PreToolUse" || ev.event === "SessionStart") return false;
  // Grok (terminal): só vira cartão com o PreToolUse guardado no Hub; sem ele, nada.
  if (ev.event === "Notification" && ev.type === "grok_notification") return false;
  return (
    CARD_OPENING_EVENTS.has(ev.event) ||
    CARD_CLEARING_IF_OPEN_EVENTS.has(ev.event) ||
    ev.event === "SessionEnd"
  );
}
