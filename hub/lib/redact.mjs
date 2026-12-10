// Normalização de eventos, limites de tamanho, nome da pasta e máscara de segredos.

export const VALID_AGENTS = new Set([
  "claude",
  "agy",
  "gemini",
  "codex",
  "opencode",
  "grok",
  "other",
]);

export const INSTALLABLE_AGENTS = [
  "claude",
  "agy",
  "gemini",
  "codex",
  "opencode",
  "grok",
];

export const VALID_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Notification",
  "Stop",
  "Error",
  "SessionEnd",
]);

export const LIMITS = Object.freeze({
  tool: 23,
  detail: 60,
  message: 80,
  project: 15,
  session: 40,
  type: 32,
});

function toFlatString(val) {
  if (val == null) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    return val
      .filter((x) => typeof x === "string" || typeof x === "number")
      .join(" ");
  }
  return "";
}

/**
 * Mascara credenciais e tokens em linhas de comando, detalhes e mensagens,
 * seguindo tools/agents/glimmer-hook.sh + github_pat_ da FASE2.md.
 */
export function redactSecrets(input, extraSecrets = []) {
  let s = toFlatString(input);
  if (!s) return "";

  // Limita entrada bruta antes das expressões regulares e colapsa espaços/quebras.
  if (s.length > 4096) s = s.slice(0, 4096);
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";

  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      s = s.split(secret).join("***");
    }
  }

  // 1. Authorization: Bearer <segredo> / Authorization: Basic <segredo>
  s = s.replace(
    /(\bauthorization["']?\s*:\s*(?:bearer|basic)\s+["']?)[^\s"'&|;]+/gi,
    "$1***",
  );

  // 2. Bearer <segredo> isolado
  s = s.replace(/(\bbearer\s+["']?)[^\s"'&|;]+/gi, "$1***");

  // 3. Credenciais em URLs (https://user:pass@host)
  s = s.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, "$1***$2");

  // 4. Flags de CLI: --password=..., --password ..., --token ..., --api-key=...
  s = s.replace(
    /(--(?:[a-z0-9_-]*[-_])?(?:token|key|secret|password|passwd|pwd|auth[a-z0-9_-]*)["']?(?:\s*=\s*|\s+)["']?)[^\s"'&|;]+/gi,
    "$1***",
  );

  // 5. Atribuições chave=valor ou chave: valor (key=..., token: ..., API_KEY=...)
  s = s.replace(
    /(\b(?:[a-z0-9_.-]*[_-])?(?:token|key|secret|password|passwd|pwd|auth[a-z]*)["']?\s*[=:]\s*["']?)(?!(?:bearer|basic)\b)[^\s"'&|;]+/gi,
    "$1***",
  );

  // 6. Prefixos conhecidos de chaves/tokens (sk-..., eyJ..., ghp_..., github_pat_..., xox?-..., AKIA...)
  s = s.replace(
    /(?:\bsk-[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}|\bgh[pousr]_[A-Za-z0-9_]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bxox[A-Za-z]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{12,})/g,
    "***",
  );

  return s;
}

/**
 * Extrai apenas o nome final da pasta (aceita / e \), nunca o caminho completo,
 * truncado em 15 caracteres.
 */
export function projectName(cwdOrName) {
  const raw = toFlatString(cwdOrName).trim();
  if (!raw) return "";
  const stripped = raw.replace(/[\\/]+$/, "");
  if (!stripped) return "";
  const parts = stripped.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return "";
  const last = parts[parts.length - 1];
  if (/^[A-Za-z]:$/.test(last)) return "";
  return last.replace(/\s+/g, " ").trim().slice(0, LIMITS.project);
}

export function cleanField(value, maxLen) {
  const s = toFlatString(value).replace(/\s+/g, " ").trim();
  return s.slice(0, maxLen);
}

export function cleanRedactedField(value, maxLen, extraSecrets = []) {
  const s = redactSecrets(value, extraSecrets);
  return s.slice(0, maxLen);
}

/**
 * Garante o contrato exato do evento normalizado da seção 1:
 * apenas os 8 campos permitidos, mascarados e truncados nos limites.
 */
export function normalizeEvent(raw, extraSecrets = []) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const event = typeof raw.event === "string" ? raw.event.trim() : "";
  if (!VALID_EVENTS.has(event)) return null;

  const rawAgent = typeof raw.agent === "string" ? raw.agent.trim().toLowerCase() : "";
  const agent = VALID_AGENTS.has(rawAgent) ? rawAgent : "other";

  return {
    agent,
    event,
    type: cleanField(raw.type, LIMITS.type),
    session: cleanField(raw.session, LIMITS.session),
    project: projectName(raw.project || raw.cwd || ""),
    tool: cleanField(raw.tool, LIMITS.tool),
    detail: cleanRedactedField(raw.detail, LIMITS.detail, extraSecrets),
    message: cleanRedactedField(raw.message, LIMITS.message, extraSecrets),
  };
}
