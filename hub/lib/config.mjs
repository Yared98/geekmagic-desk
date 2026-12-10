// Configuração do Hub (%APPDATA%\desk-hub no Windows, ~/.config/desk-hub nos demais)
// e log rotativo de 1 MB sem prompts nem segredos.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "./redact.mjs";

export const DEFAULT_HUB_PORT = 47321;
export const LOG_MAX_BYTES = 1024 * 1024; // 1 MB

export function resolveHomeDir(options = {}, env = process.env) {
  if (options.homeDir) return path.resolve(options.homeDir);
  if (env.DESK_HUB_USER_HOME) return path.resolve(env.DESK_HUB_USER_HOME);
  if (env.HOME) return path.resolve(env.HOME);
  if (env.USERPROFILE) return path.resolve(env.USERPROFILE);
  return os.homedir();
}

export function getConfigDir(
  options = {},
  env = process.env,
  platform = process.platform,
) {
  if (options.configDir) return path.resolve(options.configDir);
  if (env.DESK_HUB_HOME) return path.resolve(env.DESK_HUB_HOME);
  const home = resolveHomeDir(options, env);
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "desk-hub");
  }
  return path.join(home, ".config", "desk-hub");
}

export function getConfigPath(options = {}, env = process.env, platform = process.platform) {
  return path.join(getConfigDir(options, env, platform), "config.json");
}

export function getLogPath(options = {}, env = process.env, platform = process.platform) {
  return path.join(getConfigDir(options, env, platform), "hub.log");
}

export function normalizeDeviceUrl(rawHostOrUrl) {
  if (typeof rawHostOrUrl !== "string") return "";
  let s = rawHostOrUrl.trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }
  return s.replace(/\/+$/, "");
}

export const DEFAULT_INGEST_PORT = 47322;
export const MAX_KEY_NAME_LENGTH = 20;

function readRawConfig(configPath) {
  try {
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
    }
  } catch {
    // Config inexistente ou corrompida: trata como vazia.
  }
  return {};
}

function sanitizeIngestKeys(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (
      item &&
      typeof item === "object" &&
      typeof item.name === "string" &&
      item.name &&
      typeof item.key === "string" &&
      item.key
    ) {
      out.push({ name: item.name, key: item.key });
    }
  }
  return out;
}

function sanitizeFeedsConfig(value) {
  const obj = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    pc: typeof obj.pc === "boolean" ? obj.pc : true,
    workers: typeof obj.workers === "boolean" ? obj.workers : true,
    spend: typeof obj.spend === "boolean" ? obj.spend : true,
    agenda: typeof obj.agenda === "boolean" ? obj.agenda : true,
  };
}

export function loadConfig(options = {}, env = process.env, platform = process.platform) {
  const configDir = getConfigDir(options, env, platform);
  const configPath = path.join(configDir, "config.json");

  const raw = readRawConfig(configPath);
  const fileUrl = typeof raw.url === "string" ? raw.url : "";
  const fileToken = typeof raw.token === "string" ? raw.token : "";

  const url = normalizeDeviceUrl(env.DESK_URL || fileUrl);
  const token = (env.DESK_TOKEN ?? fileToken ?? "").trim();

  return {
    url,
    token,
    ingestKeys: sanitizeIngestKeys(raw.ingest_keys),
    lanBind: typeof raw.lan_bind === "string" ? raw.lan_bind.trim() : "",
    claudeBin: typeof raw.claude_bin === "string" ? raw.claude_bin.trim() : "",
    agyBin: typeof raw.agy_bin === "string" ? raw.agy_bin.trim() : "",
    icsUrl: typeof raw.ics_url === "string" ? raw.ics_url.trim() : "",
    feeds: sanitizeFeedsConfig(raw.feeds),
    configDir,
    configPath,
  };
}

function writeConfigFile(configPath, obj) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const payload = `${JSON.stringify(obj, null, 2)}\n`;
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
  return configPath;
}

/** Grava url/token preservando os demais campos (ingest_keys, lan_bind...). */
export function saveConfig({ url, token }, options = {}, env = process.env, platform = process.platform) {
  const configDir = getConfigDir(options, env, platform);
  const configPath = path.join(configDir, "config.json");
  const existing = readRawConfig(configPath);
  return writeConfigFile(configPath, {
    ...existing,
    url: normalizeDeviceUrl(url),
    token: String(token ?? "").trim(),
  });
}

export function isValidKeyName(name) {
  return (
    typeof name === "string" &&
    name.length <= MAX_KEY_NAME_LENGTH &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)
  );
}

/** Gera uma chave de ingestão (32 hex) e grava em ingest_keys. Devolve a chave. */
export function addIngestKey(name, options = {}, env = process.env, platform = process.platform) {
  if (!isValidKeyName(name)) {
    throw new Error(
      `Nome de chave inválido (use letras, números, "_", "-" ou "." — até ${MAX_KEY_NAME_LENGTH} caracteres).`,
    );
  }
  const configDir = getConfigDir(options, env, platform);
  const configPath = path.join(configDir, "config.json");
  const existing = readRawConfig(configPath);
  const keys = sanitizeIngestKeys(existing.ingest_keys);
  if (keys.some((k) => k.name === name)) {
    throw new Error(`Já existe uma chave chamada "${name}".`);
  }
  const key = crypto.randomBytes(16).toString("hex");
  keys.push({ name, key });
  writeConfigFile(configPath, { ...existing, ingest_keys: keys });
  return key;
}

export function listIngestKeyNames(options = {}, env = process.env, platform = process.platform) {
  return loadConfig(options, env, platform).ingestKeys.map((k) => k.name);
}

/** Remove a chave pelo nome. Devolve true se existia. */
export function removeIngestKey(name, options = {}, env = process.env, platform = process.platform) {
  const configDir = getConfigDir(options, env, platform);
  const configPath = path.join(configDir, "config.json");
  const existing = readRawConfig(configPath);
  const keys = sanitizeIngestKeys(existing.ingest_keys);
  const next = keys.filter((k) => k.name !== name);
  if (next.length === keys.length) return false;
  writeConfigFile(configPath, { ...existing, ingest_keys: next });
  return true;
}

export function saveLanBind(ip, options = {}, env = process.env, platform = process.platform) {
  const configDir = getConfigDir(options, env, platform);
  const configPath = path.join(configDir, "config.json");
  const existing = readRawConfig(configPath);
  return writeConfigFile(configPath, { ...existing, lan_bind: String(ip).trim() });
}
export function resolveHubPort(options = {}, env = process.env) {
  const raw = options.port ?? env.DESK_HUB_PORT;
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  return DEFAULT_HUB_PORT;
}

/**
 * Cria logger em <configDir>/hub.log com rotação em 1 MB e remoção de segredos/tokens.
 */
export function createLogger(options = {}, env = process.env, platform = process.platform) {
  const configDir = getConfigDir(options, env, platform);
  const logPath = path.join(configDir, "hub.log");
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const getSecrets = options.getSecrets ?? (() => []);

  function write(level, msg) {
    try {
      fs.mkdirSync(configDir, { recursive: true });
      const ts = new Date().toISOString();
      const safeMsg = redactSecrets(String(msg ?? ""), getSecrets());
      const line = `${ts} [${level}] ${safeMsg}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");

      let currentSize = 0;
      try {
        currentSize = fs.statSync(logPath).size;
      } catch {
        currentSize = 0;
      }

      if (currentSize > 0 && currentSize + lineBytes > maxBytes) {
        const rotated = `${logPath}.1`;
        try {
          fs.renameSync(logPath, rotated);
        } catch {
          // Ignora falha de rotação concorrente
        }
      }

      fs.appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Nunca derruba o Hub por falha de disco no log
    }
  }

  return {
    logPath,
    info: (msg) => write("INFO", msg),
    warn: (msg) => write("WARN", msg),
    error: (msg) => write("ERROR", msg),
  };
}
