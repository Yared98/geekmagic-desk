// Adaptadores de tradução de eventos de hook por IA para o vocabulário comum.

import { normalizeEvent, VALID_EVENTS } from "./redact.mjs";

const CLAUDE_IDLE_TYPES = new Set([
  "idle_prompt",
  "agent_needs_input",
  "elicitation_dialog",
]);

const AGY_ERROR_REASONS = new Set([
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
]);

function pickFirst(...candidates) {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() !== "") return c;
    if (Array.isArray(c) && c.length > 0) {
      const joined = c
        .filter((x) => typeof x === "string" || typeof x === "number")
        .join(" ")
        .trim();
      if (joined) return joined;
    }
  }
  return "";
}

function extractSnakeToolDetail(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  return pickFirst(
    toolInput.command,
    toolInput.file_path,
    toolInput.path,
    toolInput.url,
    toolInput.pattern,
  );
}

export function translateClaude(raw) {
  if (!raw || typeof raw !== "object") return null;
  const evName = typeof raw.hook_event_name === "string" ? raw.hook_event_name : "";
  const notifType =
    typeof raw.notification_type === "string" ? raw.notification_type : "";

  let event = "";
  let type = "";

  switch (evName) {
    case "SessionStart":
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
    case "PermissionRequest":
    case "Stop":
    case "Error":
    case "SessionEnd":
      event = evName;
      break;
    case "PostToolUseFailure":
      event = "PostToolUse";
      break;
    case "Notification":
      if (notifType === "permission_prompt") {
        event = "PermissionRequest";
      } else if (CLAUDE_IDLE_TYPES.has(notifType)) {
        event = "Notification";
        type = "idle_prompt";
      } else {
        return null;
      }
      break;
    default:
      return null;
  }

  return normalizeEvent({
    agent: "claude",
    event,
    type,
    session: raw.session_id ?? "",
    cwd: raw.cwd ?? "",
    tool: raw.tool_name ?? "",
    detail: extractSnakeToolDetail(raw.tool_input),
    message: raw.message ?? "",
  });
}

export function translateAgy(raw) {
  if (!raw || typeof raw !== "object") return null;
  const evName = typeof raw.hookEventName === "string" ? raw.hookEventName : "";
  const session = pickFirst(raw.rootConversationId, raw.conversationId);
  const cwd = pickFirst(
    raw.cwd,
    Array.isArray(raw.workspacePaths) ? raw.workspacePaths[0] : "",
  );
  const toolCall =
    raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall : {};
  const args =
    toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};

  const tool = typeof toolCall.name === "string" ? toolCall.name : "";
  const detail = pickFirst(
    args.CommandLine,
    args.AbsolutePath,
    args.TargetFile,
    args.Url,
    args.SearchPath,
    args.Query,
    args.Path,
  );

  let event = "";
  let message = "";

  switch (evName) {
    case "SessionStart":
      event = "SessionStart";
      break;
    case "PreInvocation":
      if (raw.invocationNum === 0) {
        event = "UserPromptSubmit";
      } else {
        return null;
      }
      break;
    case "PreToolUse":
      event = "PreToolUse";
      break;
    case "PostToolUse":
      event = "PostToolUse";
      break;
    case "PostInvocation":
      return null;
    case "Stop": {
      const reason =
        typeof raw.terminationReason === "string" ? raw.terminationReason : "";
      if (AGY_ERROR_REASONS.has(reason)) {
        event = "Error";
        message = pickFirst(raw.error, reason);
      } else {
        event = "Stop";
      }
      break;
    }
    case "SessionEnd":
      event = "SessionEnd";
      break;
    default:
      return null;
  }

  // O agy não tem evento de pedido de permissão: nunca emitir PermissionRequest.
  return normalizeEvent({
    agent: "agy",
    event,
    type: "",
    session,
    cwd,
    tool,
    detail,
    message,
  });
}

export function translateGemini(raw) {
  if (!raw || typeof raw !== "object") return null;
  const evName = typeof raw.hook_event_name === "string" ? raw.hook_event_name : "";
  const notifType =
    typeof raw.notification_type === "string" ? raw.notification_type : "";
  const details =
    raw.details && typeof raw.details === "object" ? raw.details : {};

  let event = "";
  let type = "";
  let tool = typeof raw.tool_name === "string" ? raw.tool_name : "";

  switch (evName) {
    case "SessionStart":
      event = "SessionStart";
      break;
    case "BeforeAgent":
      event = "UserPromptSubmit";
      break;
    case "BeforeTool":
      event = "PreToolUse";
      break;
    case "AfterTool":
      event = "PostToolUse";
      break;
    case "Notification":
      if (notifType === "ToolPermission") {
        event = "PermissionRequest";
        tool = pickFirst(tool, details.toolName, details.name);
      } else if (CLAUDE_IDLE_TYPES.has(notifType)) {
        event = "Notification";
        type = "idle_prompt";
      } else {
        return null;
      }
      break;
    case "AfterAgent":
      event = "Stop";
      break;
    case "SessionEnd":
      event = "SessionEnd";
      break;
    default:
      return null;
  }

  const detail = pickFirst(
    extractSnakeToolDetail(raw.tool_input),
    raw.tool_input?.dir_path,
    raw.tool_input?.query,
    details.command,
    details.file_path,
    details.path,
  );

  return normalizeEvent({
    agent: "gemini",
    event,
    type,
    session: raw.session_id ?? "",
    cwd: raw.cwd ?? "",
    tool,
    detail,
    message: raw.message ?? "",
  });
}

export function translateCodex(raw) {
  if (!raw || typeof raw !== "object") return null;
  const evName = typeof raw.hook_event_name === "string" ? raw.hook_event_name : "";
  const notifType =
    typeof raw.notification_type === "string" ? raw.notification_type : "";

  let event = "";
  let type = "";

  switch (evName) {
    case "SessionStart":
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
    case "PermissionRequest":
    case "Stop":
    case "Error":
    case "SessionEnd":
      event = evName;
      break;
    case "PostToolUseFailure":
      event = "PostToolUse";
      break;
    case "Notification":
      if (notifType === "permission_prompt") {
        event = "PermissionRequest";
      } else if (CLAUDE_IDLE_TYPES.has(notifType)) {
        event = "Notification";
        type = "idle_prompt";
      } else {
        return null;
      }
      break;
    default:
      return null;
  }

  const detail = pickFirst(
    extractSnakeToolDetail(raw.tool_input),
    typeof raw.command === "string" || Array.isArray(raw.command)
      ? raw.command
      : "",
  );

  const message =
    event === "Stop"
      ? pickFirst(raw.last_assistant_message, raw.message)
      : (raw.message ?? "");

  return normalizeEvent({
    agent: "codex",
    event,
    type,
    session: raw.session_id ?? "",
    cwd: raw.cwd ?? "",
    tool: raw.tool_name ?? "",
    detail,
    message,
  });
}

export function translateOpencode(raw) {
  if (!raw || typeof raw !== "object") return null;

  // Caso 1: já veio normalizado do plugin opencode/desk-hub.js
  if (typeof raw.event === "string" && VALID_EVENTS.has(raw.event)) {
    return normalizeEvent({
      ...raw,
      agent: "opencode",
    });
  }

  // Caso 2: evento bruto de plugin/bus do OpenCode (leitura defensiva: event.properties ?? event)
  const evType = pickFirst(raw.type, raw.hook, raw.event_name);
  // 1.x: { type, properties }; 2.x: { id, type, location, data }
  const props =
    raw.data && typeof raw.data === "object"
      ? raw.data
      : raw.properties && typeof raw.properties === "object"
        ? raw.properties
        : raw;
  const input = raw.input && typeof raw.input === "object" ? raw.input : props;
  const output =
    raw.output && typeof raw.output === "object" ? raw.output : {};
  const info =
    props.info && typeof props.info === "object" ? props.info : {};

  const session = pickFirst(
    props.sessionID,
    props.sessionId,
    info.id,
    props.session?.id,
    input.sessionID,
    input.sessionId,
    raw.sessionID,
    raw.session,
  );
  const cwd = pickFirst(
    props.directory,
    props.cwd,
    info.directory,
    props.location?.directory,
    raw.location?.directory,
    input.directory,
    input.cwd,
    raw.directory,
    raw.cwd,
    raw.project,
  );

  let event = "";
  let tool = "";
  let detail = "";
  let message = "";

  const isPermissionAsk =
    evType === "permission.asked" ||
    /(^|\.)permission\.(asked|requested|created)$/.test(evType);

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
      message = pickFirst(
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
      if (st === "busy") {
        event = "UserPromptSubmit";
      } else {
        return null;
      }
      break;
    }
    case "tool.execute.before": {
      event = "PreToolUse";
      tool = pickFirst(input.tool, input.name, props.tool);
      const args =
        (output.args && typeof output.args === "object" && output.args) ||
        (input.args && typeof input.args === "object" && input.args) ||
        (props.args && typeof props.args === "object" && props.args) ||
        {};
      detail = pickFirst(
        args.command,
        args.filePath,
        args.file_path,
        args.path,
        args.url,
        args.pattern,
      );
      break;
    }
    case "tool.execute.after": {
      event = "PostToolUse";
      tool = pickFirst(input.tool, input.name, props.tool);
      const args =
        (input.args && typeof input.args === "object" && input.args) ||
        (props.args && typeof props.args === "object" && props.args) ||
        {};
      detail = pickFirst(
        args.command,
        args.filePath,
        args.file_path,
        args.path,
        args.url,
        args.pattern,
      );
      break;
    }
    case "permission.asked": {
      event = "PermissionRequest";
      tool = pickFirst(props.permission, props.tool, props.permissionType, info.permission, props.type !== "permission.asked" ? props.type : "");
      const firstPattern = Array.isArray(props.patterns)
        ? props.patterns[0]
        : props.pattern;
      detail = pickFirst(
        firstPattern,
        props.metadata?.command,
        props.metadata?.filePath,
        props.metadata?.path,
        props.detail,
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
      message = pickFirst(
        typeof errObj === "string" ? errObj : "",
        errObj?.data?.message,
        errObj?.message,
        errObj?.name,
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

  return normalizeEvent({
    agent: "opencode",
    event,
    type: "",
    session,
    cwd,
    tool,
    detail,
    message,
  });
}

const GROK_EVENT_MAP = {
  sessionstart: { event: "SessionStart", tool: "" },
  beforesubmitprompt: { event: "UserPromptSubmit", tool: "" },
  // Modo terminal (Terminal UI) do Grok Build: nomes PascalCase no hook_event_name.
  userpromptsubmit: { event: "UserPromptSubmit", tool: "" },
  pretooluse: { event: "PreToolUse", tool: "" },
  posttooluse: { event: "PostToolUse", tool: "" },
  aftershellexecution: { event: "PostToolUse", tool: "Shell" },
  afterfileedit: { event: "PostToolUse", tool: "Write" },
  aftermcpexecution: { event: "PostToolUse", tool: "MCP" },
  posttoolusefailure: { event: "PostToolUse", tool: "" },
  permissiondenied: { event: "PostToolUse", tool: "" },
  stopfailure: { event: "Error", tool: "" },
  notification: { event: "Notification", tool: "", type: "grok_notification" },
  sessionend: { event: "SessionEnd", tool: "" },
};

/**
 * Grok Build (Agents Window e modo terminal). Nunca lê prompt, texto,
 * saída, conteúdo, edições, tool_input/tool_output nem e-mail: só nomes.
 * Aceita campos snake_case (Agents Window) e camelCase (modo terminal).
 */
export function translateGrok(raw) {
  if (!raw || typeof raw !== "object") return null;
  const evName = pickFirst(raw.hook_event_name, raw.hookEventName).toLowerCase();

  let event = "";
  let tool = "";
  let type = "";
  if (evName === "stop") {
    event = raw.status === "error" ? "Error" : "Stop";
  } else {
    const mapped = Object.hasOwn(GROK_EVENT_MAP, evName)
      ? GROK_EVENT_MAP[evName]
      : null;
    if (!mapped) return null;
    event = mapped.event;
    tool = mapped.tool;
    type = mapped.type ?? "";
  }
  if (event === "PostToolUse" || event === "PreToolUse") {
    tool = pickFirst(raw.toolName, raw.tool_name, tool);
  }

  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];

  return normalizeEvent({
    agent: "grok",
    event,
    type,
    session: pickFirst(raw.conversation_id, raw.session_id, raw.sessionId),
    cwd: pickFirst(roots[0], raw.workspaceRoot, raw.cwd),
    tool,
    detail: "",
    message: "",
  });
}

const ADAPTERS = {
  claude: translateClaude,
  agy: translateAgy,
  gemini: translateGemini,
  codex: translateCodex,
  opencode: translateOpencode,
  grok: translateGrok,
};

export function isKnownAdapter(agent) {
  return typeof agent === "string" && Object.hasOwn(ADAPTERS, agent.toLowerCase());
}

export function translateHook(agent, raw) {
  if (typeof agent !== "string") return null;
  const fn = ADAPTERS[agent.toLowerCase()];
  if (!fn) return null;
  return fn(raw);
}
