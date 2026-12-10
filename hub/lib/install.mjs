// Instalação e remoção idempotente dos hooks em cada IA (com backup .bak).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHomeDir } from "./config.mjs";
import { INSTALLABLE_AGENTS } from "./redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DESK_HUB_MJS = path.resolve(__dirname, "..", "desk-hub.mjs");
export const DEFAULT_OPENCODE_TEMPLATE = path.resolve(
  __dirname,
  "..",
  "opencode",
  "desk-hub.js",
);

const JSON_TARGETS = {
  claude: {
    baseRelDir: [".claude"],
    fileRelPath: [".claude", "settings.json"],
    events: [
      { name: "SessionStart", matcher: null },
      { name: "UserPromptSubmit", matcher: null },
      { name: "PreToolUse", matcher: "*" },
      { name: "PostToolUse", matcher: "*" },
      { name: "PostToolUseFailure", matcher: "*" },
      { name: "PermissionRequest", matcher: null },
      { name: "Notification", matcher: null },
      { name: "Stop", matcher: null },
      { name: "SessionEnd", matcher: null },
    ],
    buildHookEntry: (command) => ({
      type: "command",
      command,
      timeout: 5,
    }),
  },
  agy: {
    baseRelDir: [".gemini", "config"],
    fileRelPath: [".gemini", "config", "hooks.json"],
    events: [
      { name: "SessionStart", matcher: null },
      { name: "PreInvocation", matcher: null },
      { name: "PreToolUse", matcher: "*" },
      { name: "PostToolUse", matcher: "*" },
      { name: "Stop", matcher: null },
    ],
    buildHookEntry: (command) => ({
      name: "desk-hub",
      type: "command",
      command,
      timeout: 5,
    }),
  },
  gemini: {
    baseRelDir: [".gemini"],
    fileRelPath: [".gemini", "settings.json"],
    events: [
      { name: "SessionStart", matcher: null },
      { name: "BeforeAgent", matcher: null },
      { name: "BeforeTool", matcher: "*" },
      { name: "AfterTool", matcher: "*" },
      { name: "Notification", matcher: null },
      { name: "AfterAgent", matcher: null },
      { name: "SessionEnd", matcher: null },
    ],
    // Gemini CLI interpreta timeout em ms (5000 ms = 5 s) e exige hooksConfig.enabled: true.
    buildHookEntry: (command) => ({
      name: "desk-hub",
      type: "command",
      command,
      timeout: 5000,
    }),
    extraInstall: (doc) => {
      if (
        !doc.hooksConfig ||
        typeof doc.hooksConfig !== "object" ||
        Array.isArray(doc.hooksConfig)
      ) {
        doc.hooksConfig = {};
      }
      doc.hooksConfig.enabled = true;
    },
  },
  codex: {
    baseRelDir: [".codex"],
    fileRelPath: [".codex", "hooks.json"],
    events: [
      { name: "SessionStart", matcher: null },
      { name: "UserPromptSubmit", matcher: null },
      { name: "PreToolUse", matcher: null },
      { name: "PermissionRequest", matcher: null },
      { name: "PostToolUse", matcher: null },
      { name: "Stop", matcher: null },
    ],
    buildHookEntry: (command) => ({
      type: "command",
      command,
      timeout: 5,
    }),
  },
};

export function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`;
}

// Barras normais: o mesmo comando funciona no cmd (agy), no bash (Claude Code
// no Windows roda hooks pelo Git Bash) e no PowerShell.
export function buildHookCommand(agent, deskHubPath = DEFAULT_DESK_HUB_MJS) {
  const absPath = path.resolve(deskHubPath).replace(/\\/g, "/");
  return `node "${absPath}" hook ${agent}`;
}

// agy: ~/.gemini/config/hooks.json tem hooks NOMEADOS no topo
// ({"desk-hub": {"SessionStart": [...], "PreToolUse": [{matcher, hooks}]}}).
// SessionStart, PreInvocation e Stop são listas de handlers; PreToolUse e
// PostToolUse são grupos com matcher (formato em docs/FASE2.md e no agy).
const AGY_HOOK_NAME = "desk-hub";
const AGY_REL = [".gemini", "config", "hooks.json"];

function agyHookSpec(command) {
  const h = () => ({ type: "command", command, timeout: 5 });
  return {
    SessionStart: [h()],
    PreInvocation: [h()],
    PreToolUse: [{ matcher: "*", hooks: [h()] }],
    PostToolUse: [{ matcher: "*", hooks: [h()] }],
    Stop: [h()],
    SessionEnd: [h()],
  };
}

function installAgy({ homeDir, deskHubPath, now }) {
  const filePath = path.join(homeDir, ...AGY_REL);
  const loaded = readExistingJsonObject(filePath);
  if (loaded.invalid) return { agent: "agy", ok: false, filePath, error: loaded.error };
  const doc = loaded.doc;
  doc[AGY_HOOK_NAME] = agyHookSpec(buildHookCommand("agy", deskHubPath));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const backupPath = backupExistingFile(filePath, now);
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return { agent: "agy", ok: true, filePath, backupPath };
}

function uninstallAgy({ homeDir, now }) {
  const filePath = path.join(homeDir, ...AGY_REL);
  if (!fs.existsSync(filePath)) return { agent: "agy", ok: true, changed: false, filePath, backupPath: null };
  const loaded = readExistingJsonObject(filePath);
  if (loaded.invalid) return { agent: "agy", ok: false, filePath, error: loaded.error };
  const doc = loaded.doc;
  if (!Object.hasOwn(doc, AGY_HOOK_NAME)) return { agent: "agy", ok: true, changed: false, filePath, backupPath: null };
  delete doc[AGY_HOOK_NAME];
  const backupPath = backupExistingFile(filePath, now);
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return { agent: "agy", ok: true, changed: true, filePath, backupPath };
}

export function isOurHookEntry(entry) {
  return (
    Boolean(entry) &&
    typeof entry === "object" &&
    typeof entry.command === "string" &&
    entry.command.includes("desk-hub.mjs")
  );
}

function backupExistingFile(filePath, now = new Date()) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = formatBackupTimestamp(now);
  const bakPath = `${filePath}.desk-hub-${stamp}.bak`;
  fs.copyFileSync(filePath, bakPath);
  return bakPath;
}

function readExistingJsonObject(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, doc: {} };
  }
  const rawText = fs.readFileSync(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      exists: true,
      invalid: true,
      error: `JSON inválido em ${filePath}: ${err.message}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      exists: true,
      invalid: true,
      error: `Configuração inválida (esperado objeto JSON) em ${filePath}`,
    };
  }
  return { exists: true, doc: parsed };
}

/**
 * Remove todas as entradas cujo command contém "desk-hub.mjs" de doc.hooks,
 * preservando integralmente outras chaves e hooks de terceiros.
 */
function stripOurEntriesFromDoc(doc) {
  if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) {
    return false;
  }
  let removed = false;
  for (const eventName of Object.keys(doc.hooks)) {
    const groups = doc.hooks[eventName];
    if (!Array.isArray(groups)) continue;

    const keptGroups = [];
    for (const group of groups) {
      if (!group || typeof group !== "object") {
        keptGroups.push(group);
        continue;
      }
      if (Array.isArray(group.hooks)) {
        const beforeLen = group.hooks.length;
        const filteredHooks = group.hooks.filter((h) => !isOurHookEntry(h));
        if (filteredHooks.length !== beforeLen) removed = true;
        if (filteredHooks.length > 0) {
          keptGroups.push({ ...group, hooks: filteredHooks });
        }
      } else if (isOurHookEntry(group)) {
        removed = true;
      } else {
        keptGroups.push(group);
      }
    }

    if (keptGroups.length > 0) {
      doc.hooks[eventName] = keptGroups;
    } else {
      delete doc.hooks[eventName];
    }
  }

  return removed;
}

function installJsonAgent(agent, { homeDir, deskHubPath, now }) {
  const spec = JSON_TARGETS[agent];
  const filePath = path.join(homeDir, ...spec.fileRelPath);
  const loaded = readExistingJsonObject(filePath);
  if (loaded.invalid) {
    return {
      agent,
      ok: false,
      filePath,
      error: loaded.error,
    };
  }

  const doc = loaded.doc;
  if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) {
    if (doc.hooks !== undefined) {
      return {
        agent,
        ok: false,
        filePath,
        error: `Campo "hooks" inválido em ${filePath}`,
      };
    }
    doc.hooks = {};
  }

  stripOurEntriesFromDoc(doc);

  if (spec.extraInstall) {
    spec.extraInstall(doc);
  }

  const cmd = buildHookCommand(agent, deskHubPath);
  for (const ev of spec.events) {
    if (!Array.isArray(doc.hooks[ev.name])) {
      doc.hooks[ev.name] = [];
    }
    const group = ev.matcher
      ? { matcher: ev.matcher, hooks: [spec.buildHookEntry(cmd)] }
      : { hooks: [spec.buildHookEntry(cmd)] };
    doc.hooks[ev.name].push(group);
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const backupPath = backupExistingFile(filePath, now);
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");

  return {
    agent,
    ok: true,
    filePath,
    backupPath,
  };
}

function uninstallJsonAgent(agent, { homeDir, now }) {
  const spec = JSON_TARGETS[agent];
  const filePath = path.join(homeDir, ...spec.fileRelPath);
  if (!fs.existsSync(filePath)) {
    return {
      agent,
      ok: true,
      changed: false,
      filePath,
      backupPath: null,
    };
  }

  const loaded = readExistingJsonObject(filePath);
  if (loaded.invalid) {
    return {
      agent,
      ok: false,
      filePath,
      error: loaded.error,
    };
  }

  const doc = loaded.doc;
  const removed = stripOurEntriesFromDoc(doc);
  if (!removed) {
    return {
      agent,
      ok: true,
      changed: false,
      filePath,
      backupPath: null,
    };
  }

  if (
    doc.hooks &&
    typeof doc.hooks === "object" &&
    !Array.isArray(doc.hooks) &&
    Object.keys(doc.hooks).length === 0
  ) {
    delete doc.hooks;
  }

  const backupPath = backupExistingFile(filePath, now);
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");

  return {
    agent,
    ok: true,
    changed: true,
    filePath,
    backupPath,
  };
}

export function renderOpencodePlugin(
  deskHubPath = DEFAULT_DESK_HUB_MJS,
  templatePath = DEFAULT_OPENCODE_TEMPLATE,
) {
  const absPath = path.resolve(deskHubPath);
  const template = fs.readFileSync(templatePath, "utf8");
  const marker = /\/\*__DESK_HUB_MJS_START__\*\/[\s\S]*?\/\*__DESK_HUB_MJS_END__\*\//;
  if (!marker.test(template)) {
    throw new Error(`Marcador de caminho não encontrado em ${templatePath}`);
  }
  return template.replace(
    marker,
    `/*__DESK_HUB_MJS_START__*/ ${JSON.stringify(absPath)} /*__DESK_HUB_MJS_END__*/`,
  );
}

// OpenCode 2.x lê ~/.config/opencode/plugins/; a pasta "plugin" (singular) era
// a do formato antigo, que o 2.x recusa: o instalador remove a cópia antiga.
const OPENCODE_DIR = [".config", "opencode", "plugins"];
const OPENCODE_LEGACY_DIR = [".config", "opencode", "plugin"];

function removeLegacyOpencode(homeDir) {
  const legacy = path.join(homeDir, ...OPENCODE_LEGACY_DIR, "desk-hub.js");
  try {
    if (fs.existsSync(legacy) && fs.readFileSync(legacy, "utf8").includes("desk-hub.mjs")) {
      fs.unlinkSync(legacy);
      return legacy;
    }
  } catch {
    // ignore
  }
  return null;
}

function installOpencode({ homeDir, deskHubPath, templatePath, now }) {
  const filePath = path.join(homeDir, ...OPENCODE_DIR, "desk-hub.js");
  removeLegacyOpencode(homeDir);
  const content = renderOpencodePlugin(deskHubPath, templatePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const backupPath = backupExistingFile(filePath, now);
  fs.writeFileSync(filePath, content, "utf8");
  return {
    agent: "opencode",
    ok: true,
    filePath,
    backupPath,
  };
}

function uninstallOpencode({ homeDir, now }) {
  removeLegacyOpencode(homeDir);
  const filePath = path.join(homeDir, ...OPENCODE_DIR, "desk-hub.js");
  if (!fs.existsSync(filePath)) {
    return {
      agent: "opencode",
      ok: true,
      changed: false,
      filePath,
      backupPath: null,
    };
  }
  const existing = fs.readFileSync(filePath, "utf8");
  if (!existing.includes("desk-hub.mjs")) {
    return {
      agent: "opencode",
      ok: true,
      changed: false,
      filePath,
      backupPath: null,
    };
  }
  const backupPath = backupExistingFile(filePath, now);
  fs.unlinkSync(filePath);
  return {
    agent: "opencode",
    ok: true,
    changed: true,
    filePath,
    backupPath,
  };
}

// Grok Build (modo terminal): ~/.grok/hooks/desk-hub.json é um arquivo só nosso
// (o Grok lê todos os *.json da pasta). Formato em docs.grok.com/build/features/hooks.
const GROK_REL = [".grok", "hooks", "desk-hub.json"];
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

function grokHookSpec(command) {
  const group = () => ({
    matcher: "",
    hooks: [{ type: "command", command, timeout: 5 }],
  });
  const hooks = {};
  for (const name of GROK_EVENTS) hooks[name] = [group()];
  return { hooks };
}

function installGrok({ homeDir, deskHubPath, now }) {
  const filePath = path.join(homeDir, ...GROK_REL);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const backupPath = backupExistingFile(filePath, now);
  const spec = grokHookSpec(buildHookCommand("grok", deskHubPath));
  fs.writeFileSync(filePath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  return { agent: "grok", ok: true, filePath, backupPath };
}

function uninstallGrok({ homeDir, now }) {
  const filePath = path.join(homeDir, ...GROK_REL);
  const unchanged = { agent: "grok", ok: true, changed: false, filePath, backupPath: null };
  if (!fs.existsSync(filePath)) return unchanged;
  // Só apaga o arquivo se for o nosso (contém o desk-hub.mjs).
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return unchanged;
  }
  if (!text.includes("desk-hub.mjs")) return unchanged;
  const backupPath = backupExistingFile(filePath, now);
  fs.unlinkSync(filePath);
  return { agent: "grok", ok: true, changed: true, filePath, backupPath };
}

function isDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function detectPresentAgents(homeDir) {
  const present = [];
  for (const agent of INSTALLABLE_AGENTS) {
    const rel =
      agent === "opencode"
        ? [".config", "opencode"]
        : agent === "grok"
          ? [".grok"]
          : JSON_TARGETS[agent].baseRelDir;
    if (isDir(path.join(homeDir, ...rel))) {
      present.push(agent);
    }
  }
  return present;
}

export function installHooks(target, options = {}, env = process.env) {
  const homeDir = resolveHomeDir(options, env);
  const deskHubPath = options.deskHubPath
    ? path.resolve(options.deskHubPath)
    : DEFAULT_DESK_HUB_MJS;
  const templatePath = options.templatePath ?? DEFAULT_OPENCODE_TEMPLATE;
  const now = options.now ?? new Date();

  const normalizedTarget = typeof target === "string" ? target.toLowerCase() : "";
  let agents;
  if (normalizedTarget === "all") {
    agents = detectPresentAgents(homeDir);
  } else if (INSTALLABLE_AGENTS.includes(normalizedTarget)) {
    agents = [normalizedTarget];
  } else {
    throw new Error(
      `IA desconhecida "${target}". Use: claude | agy | gemini | codex | opencode | grok | all`,
    );
  }

  const results = [];
  for (const agent of agents) {
    if (agent === "opencode") {
      results.push(installOpencode({ homeDir, deskHubPath, templatePath, now }));
    } else if (agent === "agy") {
      results.push(installAgy({ homeDir, deskHubPath, now }));
    } else if (agent === "grok") {
      results.push(installGrok({ homeDir, deskHubPath, now }));
    } else {
      results.push(installJsonAgent(agent, { homeDir, deskHubPath, now }));
    }
  }
  return results;
}

export function uninstallHooks(target, options = {}, env = process.env) {
  const homeDir = resolveHomeDir(options, env);
  const now = options.now ?? new Date();

  const normalizedTarget = typeof target === "string" ? target.toLowerCase() : "";
  let agents;
  if (normalizedTarget === "all") {
    agents = [...INSTALLABLE_AGENTS];
  } else if (INSTALLABLE_AGENTS.includes(normalizedTarget)) {
    agents = [normalizedTarget];
  } else {
    throw new Error(
      `IA desconhecida "${target}". Use: claude | agy | gemini | codex | opencode | grok | all`,
    );
  }

  const results = [];
  for (const agent of agents) {
    if (agent === "opencode") {
      results.push(uninstallOpencode({ homeDir, now }));
    } else if (agent === "agy") {
      results.push(uninstallAgy({ homeDir, now }));
    } else if (agent === "grok") {
      results.push(uninstallGrok({ homeDir, now }));
    } else {
      results.push(uninstallJsonAgent(agent, { homeDir, now }));
    }
  }
  return results;
}
