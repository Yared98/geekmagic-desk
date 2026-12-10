// Plugin OpenCode para o desk-hub (auto-contido: copiado para ~/.config/opencode/plugins/desk-hub.js).
// Monta o evento normalizado, envia via fetch para 127.0.0.1:47321/event (timeout 300 ms)
// e, se falhar, executa `node <desk-hub.mjs> hook opencode` passando o JSON no stdin.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_LOCAL_HUB = (() => {
  try {
    return fileURLToPath(new URL("../desk-hub.mjs", import.meta.url));
  } catch {
    return "desk-hub.mjs";
  }
})();

export const DESK_HUB_MJS = /*__DESK_HUB_MJS_START__*/ DEFAULT_LOCAL_HUB /*__DESK_HUB_MJS_END__*/;

function flatStr(val) {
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

function redact(input) {
  let s = flatStr(input);
  if (!s) return "";
  if (s.length > 4096) s = s.slice(0, 4096);
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";

  s = s.replace(
    /(\bauthorization["']?\s*:\s*(?:bearer|basic)\s+["']?)[^\s"'&|;]+/gi,
    "$1***",
  );
  s = s.replace(/(\bbearer\s+["']?)[^\s"'&|;]+/gi, "$1***");
  s = s.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, "$1***$2");
  s = s.replace(
    /(--(?:[a-z0-9_-]*[-_])?(?:token|key|secret|password|passwd|pwd|auth[a-z0-9_-]*)["']?(?:\s*=\s*|\s+)["']?)[^\s"'&|;]+/gi,
    "$1***",
  );
  s = s.replace(
    /(\b(?:[a-z0-9_.-]*[_-])?(?:token|key|secret|password|passwd|pwd|auth[a-z]*)["']?\s*[=:]\s*["']?)(?!(?:bearer|basic)\b)[^\s"'&|;]+/gi,
    "$1***",
  );
  s = s.replace(
    /(?:\bsk-[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}|\bgh[pousr]_[A-Za-z0-9_]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bxox[A-Za-z]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{12,})/g,
    "***",
  );
  return s;
}

function basenameProject(cwd) {
  const raw = flatStr(cwd).trim().replace(/[\\/]+$/, "");
  if (!raw) return "";
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return "";
  const last = parts[parts.length - 1];
  if (/^[A-Za-z]:$/.test(last)) return "";
  return last.replace(/\s+/g, " ").trim().slice(0, 15);
}

function pick(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return "";
}

export function buildNormalizedFromBusEvent(rawEvent, defaultDir = "") {
  if (!rawEvent || typeof rawEvent !== "object") return null;
  const evType = pick(rawEvent.type, rawEvent.event);
  // 1.x: { type, properties }; 2.x: { id, type, location, data }
  const props =
    rawEvent.data && typeof rawEvent.data === "object"
      ? rawEvent.data
      : rawEvent.properties && typeof rawEvent.properties === "object"
        ? rawEvent.properties
        : rawEvent;
  const info = props.info && typeof props.info === "object" ? props.info : {};
  const locDir = pick(props.location?.directory, rawEvent.location?.directory);

  const session = pick(
    props.sessionID,
    props.sessionId,
    info.id,
    props.session?.id,
    rawEvent.sessionID,
  ).slice(0, 40);

  const project = basenameProject(
    pick(props.directory, props.cwd, info.directory, locDir, defaultDir),
  );

  let event = "";
  // Permissão no 2.x: nome ainda não visto ao vivo; aceita qualquer
  // "*.permission.(asked|requested|created)" além do "permission.asked" do 1.x.
  const isPermissionAsk =
    evType === "permission.asked" ||
    /(^|\.)permission\.(asked|requested|created)$/.test(evType);
  let tool = "";
  let detail = "";
  let message = "";

  switch (isPermissionAsk ? "permission.asked" : evType) {
    case "session.created":
      event = "SessionStart";
      break;
    case "session.execution.started":
      event = "UserPromptSubmit";
      break;
    case "session.execution.succeeded":
    case "session.execution.cancelled":
    case "session.execution.canceled":
      event = "Stop";
      break;
    case "session.execution.failed":
    case "session.execution.errored": {
      event = "Error";
      const errObj = props.error;
      message = pick(
        typeof errObj === "string" ? errObj : "",
        errObj?.data?.message,
        errObj?.message,
        props.message,
        "execution failed",
      );
      break;
    }
    case "session.status": {
      const st =
        typeof props.status === "object" && props.status !== null
          ? props.status.type
          : (props.status ?? props.state);
      if (st !== "busy") return null;
      event = "UserPromptSubmit";
      break;
    }
    case "permission.asked": {
      event = "PermissionRequest";
      tool = pick(
        props.permission,
        props.tool,
        props.permissionType,
        props.type !== "permission.asked" ? props.type : "",
      );
      const firstPattern = Array.isArray(props.patterns)
        ? props.patterns[0]
        : props.pattern;
      detail = pick(
        firstPattern,
        props.metadata?.command,
        props.metadata?.filePath,
        props.metadata?.path,
      );
      break;
    }
    case "permission.replied":
      event = "PostToolUse";
      break;
    case "session.idle":
      event = "Stop";
      break;
    case "session.error": {
      event = "Error";
      const errObj = props.error;
      message = pick(
        typeof errObj === "string" ? errObj : "",
        errObj?.data?.message,
        errObj?.message,
        props.message,
        "session error",
      );
      break;
    }
    case "session.deleted":
      event = "SessionEnd";
      break;
    default:
      return null;
  }

  return {
    agent: "opencode",
    event,
    type: "",
    session,
    project,
    tool: flatStr(tool).replace(/\s+/g, " ").trim().slice(0, 23),
    detail: redact(detail).slice(0, 60),
    message: redact(message).slice(0, 80),
  };
}

export function buildNormalizedFromToolHook(
  hookKind,
  input,
  output,
  defaultDir = "",
) {
  const inp =
    input?.properties && typeof input.properties === "object"
      ? input.properties
      : (input ?? {});
  const out = output ?? {};
  const args =
    hookKind === "PreToolUse"
      ? (out.args ?? inp.args ?? {})
      : (inp.args ?? out.args ?? {});

  const detail = pick(
    args?.command,
    args?.filePath,
    args?.file_path,
    args?.path,
    args?.url,
    args?.pattern,
  );

  return {
    agent: "opencode",
    event: hookKind,
    type: "",
    session: pick(inp.sessionID, inp.sessionId).slice(0, 40),
    project: basenameProject(pick(inp.directory, inp.cwd, defaultDir)),
    tool: pick(inp.tool, inp.name).replace(/\s+/g, " ").trim().slice(0, 23),
    detail: redact(detail).slice(0, 60),
    message: "",
  };
}

export async function sendOpencodeEvent(
  normalized,
  {
    eventUrl = process.env.DESK_HUB_EVENT_URL ||
      `http://127.0.0.1:${process.env.DESK_HUB_PORT || 47321}/event`,
    deskHubPath = DESK_HUB_MJS,
    fetchFn = globalThis.fetch,
    spawnFn = spawn,
    env = process.env,
  } = {},
) {
  if (!normalized) return;
  const payload = JSON.stringify(normalized);

  try {
    const res = await fetchFn(eventUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      signal: AbortSignal.timeout(300),
    });
    if (res && res.ok) return;
  } catch {
    // Cai no fallback via CLI
  }

  await new Promise((resolve) => {
    try {
      const child = spawnFn(
        process.execPath,
        [deskHubPath, "hook", "opencode"],
        {
          windowsHide: true,
          stdio: ["pipe", "ignore", "ignore"],
          env,
        },
      );
      child.on("error", () => resolve());
      child.on("close", () => resolve());
      child.stdin?.on("error", () => {});
      child.stdin?.end(payload);
    } catch {
      resolve();
    }
  });
}

export const DeskHubPlugin = async (ctx = {}, pluginOptions = {}) => {
  const defaultDir = pick(ctx?.directory, ctx?.worktree);

  return {
    event: async (arg) => {
      try {
        const rawEv = arg?.event ?? arg;
        const normalized = buildNormalizedFromBusEvent(rawEv, defaultDir);
        if (normalized) {
          await sendOpencodeEvent(normalized, pluginOptions);
        }
      } catch {
        // Nunca interrompe o OpenCode
      }
    },
    "tool.execute.before": async (input, output) => {
      try {
        const normalized = buildNormalizedFromToolHook(
          "PreToolUse",
          input,
          output,
          defaultDir,
        );
        await sendOpencodeEvent(normalized, pluginOptions);
      } catch {
        // ignore
      }
    },
    "tool.execute.after": async (input, output) => {
      try {
        const normalized = buildNormalizedFromToolHook(
          "PostToolUse",
          input,
          output,
          defaultDir,
        );
        await sendOpencodeEvent(normalized, pluginOptions);
      } catch {
        // ignore
      }
    },
  };
};

// ---------------------------------------------------------------------------
// Formato do OpenCode 2.x: default export { id, setup(ctx) } que devolve a
// função de limpeza. Eventos chegam por ctx.event.subscribe (iterável async) e
// ferramentas por ctx.tool.hook("execute.before" | "execute.after", fn).
// DESK_HUB_OC_DEBUG=<arquivo> grava só tipo e chaves de cada evento (nunca
// valores), para conferir o formato após atualizações do OpenCode.

function debugShape(kind, ev) {
  const file = process.env.DESK_HUB_OC_DEBUG;
  if (!file) return;
  try {
    const props = ev && typeof ev === "object" ? ev.properties ?? ev : {};
    const line = `${new Date().toISOString()} ${kind} type=${ev?.type ?? "?"} keys=${Object.keys(ev ?? {}).join(",")} props=${Object.keys(props ?? {}).join(",")}\n`;
    import("node:fs").then((fs) => fs.appendFileSync(file, line)).catch(() => {});
  } catch {
    // ignore
  }
}

function toolHookInput(e) {
  const ev = e && typeof e === "object" ? e : {};
  return {
    tool: pick(ev.tool, ev.name, ev.tool?.id, ev.tool?.name),
    sessionID: pick(ev.sessionID, ev.sessionId, ev.session?.id),
    args: ev.input ?? ev.args ?? {},
  };
}

// O OpenCode 2.x carrega o plugin mais de uma vez no mesmo processo e cada
// instância recebe os mesmos eventos: dedup pelo id do evento (global).
const SEEN_KEY = Symbol.for("desk-hub.opencode.seen");
function alreadySeen(id) {
  if (typeof id !== "string" || !id) return false;
  const seen = (globalThis[SEEN_KEY] ??= new Set());
  if (seen.has(id)) return true;
  seen.add(id);
  if (seen.size > 500) seen.delete(seen.values().next().value);
  return false;
}

// Pasta de cada sessão (só session.created traz location): global pelo mesmo motivo.
const DIRS_KEY = Symbol.for("desk-hub.opencode.dirs");
const sessionDirs = (globalThis[DIRS_KEY] ??= new Map());
function rememberDir(sid, dir) {
  sessionDirs.set(sid, dir);
  if (sessionDirs.size > 50) sessionDirs.delete(sessionDirs.keys().next().value);
}

export const deskHubPluginV2 = {
  id: "desk-hub",
  setup(ctx = {}, pluginOptions = {}) {
    const ctl = new AbortController();
    const defaultDir = pick(
      ctx?.location?.directory,
      ctx?.directory,
      ctx?.location?.worktree,
      ctx?.worktree,
    );

    try {
      const stream = ctx?.event?.subscribe?.({ signal: ctl.signal });
      if (stream && typeof stream[Symbol.asyncIterator] === "function") {
        (async () => {
          try {
            for await (const ev of stream) {
              debugShape("event", ev);
              try {
                if (alreadySeen(ev?.id)) continue;
                const data = ev?.data ?? ev?.properties ?? {};
                const sid = pick(data.sessionID, data.sessionId);
                const dir = pick(data.location?.directory, ev?.location?.directory);
                if (sid && dir) rememberDir(sid, dir);
                const normalized = buildNormalizedFromBusEvent(
                  ev,
                  sessionDirs.get(sid) || defaultDir,
                );
                if (normalized) await sendOpencodeEvent(normalized, pluginOptions);
              } catch {
                // nunca interrompe o OpenCode
              }
            }
          } catch {
            // stream encerrado (abort) ou com erro: ignora
          }
        })();
      }
    } catch {
      // sem barramento de eventos nesta versão
    }

    const hook = (name, kind) => {
      try {
        ctx?.tool?.hook?.(name, (e) => {
          debugShape(name, e);
          try {
            const inp = toolHookInput(e);
            const normalized = buildNormalizedFromToolHook(
              kind,
              inp,
              {},
              sessionDirs.get(inp.sessionID) || defaultDir,
            );
            // não aguarda: o hook de ferramenta nunca atrasa o agente
            sendOpencodeEvent(normalized, pluginOptions).catch(() => {});
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore
      }
    };
    hook("execute.before", "PreToolUse");
    hook("execute.after", "PostToolUse");

    return () => ctl.abort();
  },
};

export default deskHubPluginV2;
