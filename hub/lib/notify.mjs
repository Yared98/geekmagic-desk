// Aviso genérico: qualquer hook, script ou o próprio modelo pede atenção na
// tela com o texto que quiser, sem conhecer o token do aparelho.
//
//   POST http://127.0.0.1:47321/notify
//   {"agent":"agy","kind":"question","text":"Posso apagar a branch?"}
//   desk-hub notify agy "Posso apagar a branch?"
//
// O aviso vira um evento normal da sessão (mesmo cartão, mesma limpeza): sem
// `session`, o Hub usa a sessão mais recente daquela IA (e daquele projeto, se
// vier), então o cartão some sozinho quando você responde à IA.

import { VALID_AGENTS } from "./redact.mjs";

export const NOTIFY_PATH = "/notify";
export const MAX_NOTIFY_TEXT = 200;
export const FALLBACK_SESSION = "notify";

// kind → evento normalizado que o aparelho já sabe mostrar.
const KINDS = Object.freeze({
  approval: "PermissionRequest", // âmbar, pisca, segura a tela
  question: "Notification",      // azul "Your turn" (idle_prompt)
  error: "Error",                // vermelho "FAILED"
  done: "Stop",                  // "DONE"
});

const ALIASES = Object.freeze({
  aprovacao: "approval",
  "aprovação": "approval",
  permission: "approval",
  pergunta: "question",
  input: "question",
  "your_turn": "question",
  erro: "error",
  fim: "done",
  pronto: "done",
});

export const NOTIFY_KINDS = Object.freeze(Object.keys(KINDS));

function str(v) {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

/** Nome canônico do tipo de aviso, ou "" se desconhecido. */
export function notifyKind(raw) {
  const k = str(raw).toLowerCase() || "question";
  if (Object.hasOwn(KINDS, k)) return k;
  return ALIASES[k] ?? "";
}

/**
 * Valida o corpo de /notify e monta o evento (ainda sem normalizar).
 * Campos: agent, kind (approval|question|error|done), text, title (palavra
 * grande no cartão de aprovação; os outros tipos não a usam), session,
 * project, clear (true = apaga o aviso da sessão). Devolve { ok, ev, kind } ou { ok: false, error }.
 */
export function buildNotifyEvent(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "corpo JSON inválido" };
  }
  const agentRaw = str(body.agent).toLowerCase();
  const agent = VALID_AGENTS.has(agentRaw) ? agentRaw : "other";
  const session = str(body.session);
  const project = str(body.project);

  if (body.clear === true) {
    // Uso de ferramenta concluído = o aparelho apaga o cartão aberto da sessão.
    return { ok: true, kind: "clear", ev: { agent, event: "PostToolUse", session, project } };
  }

  const kind = notifyKind(body.kind);
  if (!kind) {
    return { ok: false, error: `kind inválido: use ${NOTIFY_KINDS.join(", ")}` };
  }
  const text = str(body.text).slice(0, MAX_NOTIFY_TEXT);
  if (!text) return { ok: false, error: "text vazio" };
  const title = str(body.title);

  const ev = { agent, event: KINDS[kind], session, project };
  if (kind === "approval") {
    ev.tool = title;
    ev.detail = text;
  } else if (kind === "question") {
    ev.type = "idle_prompt";
    ev.message = text;
  } else {
    ev.message = text;
  }
  return { ok: true, kind, ev };
}
