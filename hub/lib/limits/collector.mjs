// Coleta, normalização e agendamento dos limites de uso (Claude, agy, Codex) — fase 3.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveHomeDir } from "../config.mjs";
import { runAgyUsage } from "./agy.mjs";
import { parseStatusline, runClaudeUsage } from "./claude.mjs";
import { latestCodexLimits } from "./codex.mjs";
import { ageS, pickFreshest, Poller } from "./index.mjs";

export const MAX_LIMITS_BODY_BYTES = 1024;
export const EXEC_TIMEOUT_MS = 20_000;
export const EXEC_MAX_BUFFER_BYTES = 64 * 1024;
export const CODEX_MAX_AGE_MS = 7 * 86_400_000;
export const CODEX_MAX_FILES = 5;
export const CODEX_TAIL_BYTES = 256 * 1024;
export const LIMITS_RESEND_MS = 300_000;
export const LIMITS_TICK_MS = 60_000;

function isBatchScript(filePath) {
  return /\.(cmd|bat)$/i.test(filePath);
}

function isFile(filePath, fsImpl) {
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath, fsImpl) {
  try {
    return fsImpl.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function pathDirs(env = process.env, platform = process.platform) {
  const raw = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : ":";
  return String(raw)
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolveClaudeBin({
  claudeBin = "",
  env = process.env,
  platform = process.platform,
  homeDir,
  fsImpl = fs,
} = {}) {
  if (claudeBin) {
    return !isBatchScript(claudeBin) && isFile(claudeBin, fsImpl) ? claudeBin : null;
  }
  const dirs = pathDirs(env, platform);
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    for (const dir of dirs) {
      const exe = pathMod.join(dir, "claude.exe");
      if (isFile(exe, fsImpl)) return exe;
    }
    for (const dir of dirs) {
      if (isFile(pathMod.join(dir, "claude.cmd"), fsImpl)) {
        const exe = pathMod.join(
          dir,
          "node_modules",
          "@anthropic-ai",
          "claude-code",
          "bin",
          "claude.exe",
        );
        if (isFile(exe, fsImpl)) return exe;
      }
    }
  } else {
    for (const dir of dirs) {
      const bin = pathMod.join(dir, "claude");
      if (isFile(bin, fsImpl)) return bin;
    }
  }
  const home = homeDir ?? resolveHomeDir({}, env);
  const local = pathMod.join(
    home,
    ".local",
    "bin",
    platform === "win32" ? "claude.exe" : "claude",
  );
  return isFile(local, fsImpl) ? local : null;
}

export function resolveAgyBin({
  agyBin = "",
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  if (agyBin) {
    return !isBatchScript(agyBin) && isFile(agyBin, fsImpl) ? agyBin : null;
  }
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32" && env.LOCALAPPDATA) {
    const localExe = pathMod.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (isFile(localExe, fsImpl)) return localExe;
  }
  const binName = platform === "win32" ? "agy.exe" : "agy";
  for (const dir of pathDirs(env, platform)) {
    const candidate = pathMod.join(dir, binName);
    if (isFile(candidate, fsImpl)) return candidate;
  }
  return null;
}

export function createSafeExec({
  cwd,
  env = process.env,
  fsImpl = fs,
  execFileFn = execFile,
  timeoutMs = EXEC_TIMEOUT_MS,
  maxBuffer = EXEC_MAX_BUFFER_BYTES,
} = {}) {
  return function safeExec(bin, args) {
    return new Promise((resolve, reject) => {
      if (!bin || isBatchScript(bin)) {
        reject(new Error("binário inválido"));
        return;
      }
      if (cwd) {
        try {
          fsImpl.mkdirSync(cwd, { recursive: true });
        } catch {
          // execFile informará se o cwd não existir
        }
      }
      execFileFn(
        bin,
        args,
        {
          cwd,
          env: { ...env, DESK_HUB_INTERNAL: "1" },
          timeout: timeoutMs,
          maxBuffer,
          windowsHide: true,
          shell: false,
          encoding: "utf8",
        },
        (err, stdout) => {
          if (err) {
            const code = err.killed ? "timeout" : err.code || "exec_error";
            reject(new Error(String(code)));
            return;
          }
          resolve(stdout);
        },
      );
    });
  };
}

function clampPct(v) {
  return Math.round(Math.max(0, Math.min(100, v)));
}

function toWindowFromUsed(w) {
  if (!w || typeof w.used_pct !== "number" || !Number.isFinite(w.used_pct)) return null;
  return {
    left: clampPct(100 - w.used_pct),
    reset: Number.isFinite(w.resets_at) && w.resets_at > 0 ? Math.floor(w.resets_at) : 0,
  };
}

export function normalizeAgyFamily(rawName) {
  const s = String(rawName ?? "").trim();
  const lower = s.toLowerCase();
  if (lower.includes("gemini")) return "GEMINI";
  if (lower.includes("claude") || lower.includes("gpt")) return "CL/GPT";
  const firstWord = s.split(/\s+/)[0] || "";
  return firstWord
    .toUpperCase()
    .replace(/[^\x21-\x7E]/g, "")
    .slice(0, 10);
}

export async function readClaudeLimits({
  bin,
  homeDir,
  nowS,
  exec,
  fsImpl = fs,
} = {}) {
  const ts = nowS();
  const sources = [];
  let reason = null;

  const statusPath = path.join(homeDir, ".claude", "quota", "claude.json");
  if (isFile(statusPath, fsImpl)) {
    try {
      const stat = fsImpl.statSync(statusPath);
      const parsed = JSON.parse(fsImpl.readFileSync(statusPath, "utf8"));
      const sl = parseStatusline(parsed);
      if (sl.five_hour || sl.seven_day) {
        sources.push({
          ...sl,
          captured_at: sl.captured_at ?? Math.floor(stat.mtimeMs / 1000),
          source: "statusline",
        });
      }
    } catch {
      // statusline ilegível: ignora
    }
  }

  if (bin) {
    const res = await runClaudeUsage({
      exec: (_cmd, args) => exec(bin, args),
      now: ts,
    });
    if (res.usage && (res.usage.five_hour || res.usage.seven_day)) {
      sources.push({
        five_hour: res.usage.five_hour,
        seven_day: res.usage.seven_day,
        captured_at: ts,
        source: "usage",
      });
    } else if (res.reason) {
      reason = res.reason;
    }
  }

  if (sources.length === 0) {
    return { data: null, source: null, reason: reason || "sem dados" };
  }

  const picked = pickFreshest(sources);
  const five = toWindowFromUsed(picked.five_hour);
  const week = toWindowFromUsed(picked.seven_day);
  if (!five && !week) {
    return { data: null, source: null, reason: reason || "sem percentual" };
  }

  const times = [picked.five_hour?.captured_at, picked.seven_day?.captured_at].filter(
    Number.isFinite,
  );
  const at = times.length > 0 ? Math.max(...times) : ts;
  const srcSet = new Set(
    [five ? picked.five_hour?.source : null, week ? picked.seven_day?.source : null].filter(
      Boolean,
    ),
  );
  const source = srcSet.size > 0 ? [...srcSet].join("+") : "usage";

  return {
    data: {
      at,
      ...(five ? { five } : {}),
      ...(week ? { week } : {}),
    },
    source,
    reason: null,
  };
}

export async function readAgyLimits({ bin, nowS, exec } = {}) {
  const ts = nowS();
  const res = await runAgyUsage({ exec, bin });
  if (!res.usage) {
    return { data: null, source: null, reason: res.reason || "sem dados" };
  }

  const fam = [];
  const seen = new Set();
  for (const [rawName, wins] of Object.entries(res.usage)) {
    const name = normalizeAgyFamily(rawName);
    if (!name || seen.has(name)) continue;
    const five =
      wins.five_hour && Number.isFinite(wins.five_hour.remaining_pct)
        ? {
            left: clampPct(wins.five_hour.remaining_pct),
            reset: Number.isFinite(wins.five_hour.resets_at) ? Math.floor(wins.five_hour.resets_at) : 0,
          }
        : null;
    const week =
      wins.weekly && Number.isFinite(wins.weekly.remaining_pct)
        ? {
            left: clampPct(wins.weekly.remaining_pct),
            reset: Number.isFinite(wins.weekly.resets_at) ? Math.floor(wins.weekly.resets_at) : 0,
          }
        : null;
    if (!five && !week) continue;
    seen.add(name);
    fam.push({
      name,
      ...(five ? { five } : {}),
      ...(week ? { week } : {}),
    });
    if (fam.length >= 3) break;
  }

  if (fam.length === 0) {
    return { data: null, source: null, reason: "sem famílias válidas" };
  }
  return { data: { at: ts, fam }, source: "usage", reason: null };
}

function collectJsonlFiles(dir, fsImpl, out = []) {
  let entries;
  try {
    entries = fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, fsImpl, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stat = fsImpl.statSync(full);
        out.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // arquivo sumiu durante a varredura
      }
    }
  }
  return out;
}

function readTailUtf8(filePath, size, maxBytes, fsImpl) {
  if (size <= maxBytes) {
    return fsImpl.readFileSync(filePath, "utf8");
  }
  const fd = fsImpl.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fsImpl.readSync(fd, buf, 0, maxBytes, size - maxBytes);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fsImpl.closeSync(fd);
  }
}

export async function readCodexLimits({
  sessionsDir,
  nowMs,
  fsImpl = fs,
} = {}) {
  if (!isDir(sessionsDir, fsImpl)) {
    return { data: null, source: null, reason: "pasta ausente" };
  }
  const cutoff = nowMs() - CODEX_MAX_AGE_MS;
  const recent = collectJsonlFiles(sessionsDir, fsImpl)
    .filter((f) => f.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, CODEX_MAX_FILES);

  if (recent.length === 0) {
    return { data: null, source: null, reason: "sem sessões recentes" };
  }

  const files = [];
  for (const f of recent) {
    try {
      const text = readTailUtf8(f.path, f.size, CODEX_TAIL_BYTES, fsImpl);
      files.push({ path: f.path, mtimeMs: f.mtimeMs, text });
    } catch {
      // ignora arquivo ilegível
    }
  }

  const hit = latestCodexLimits(files);
  if (!hit) {
    return { data: null, source: null, reason: "sem token_count" };
  }
  const five = toWindowFromUsed(hit.five_hour);
  const week = toWindowFromUsed(hit.seven_day);
  if (!five && !week) {
    return { data: null, source: null, reason: "sem percentual" };
  }
  const at = Number.isFinite(hit.captured_at)
    ? hit.captured_at
    : Math.floor(nowMs() / 1000);
  return {
    data: {
      at,
      ...(five ? { five } : {}),
      ...(week ? { week } : {}),
    },
    source: hit.source ? path.basename(hit.source) : "session",
    reason: null,
  };
}

export function buildLimitsPayload(state, maxBytes = MAX_LIMITS_BODY_BYTES) {
  const body = {};
  if (state?.claude) body.claude = state.claude;
  if (state?.codex) body.codex = state.codex;
  if (state?.agy) {
    body.agy = {
      at: state.agy.at,
      fam: Array.isArray(state.agy.fam) ? state.agy.fam.slice(0, 3) : [],
    };
  }
  if (Object.keys(body).length === 0) return null;

  let json = JSON.stringify(body);
  while (
    Buffer.byteLength(json, "utf8") > maxBytes &&
    body.agy &&
    body.agy.fam.length > 0
  ) {
    body.agy.fam.pop();
    if (body.agy.fam.length === 0) {
      delete body.agy;
    }
    json = JSON.stringify(body);
  }
  if (Object.keys(body).length === 0 || Buffer.byteLength(json, "utf8") > maxBytes) {
    return null;
  }
  return { body, json };
}

function formatReadLog(name, res) {
  if (res.data) {
    if (name === "agy") {
      const fams = res.data.fam
        .map((f) => `${f.name}:${f.five?.left ?? "-"}/${f.week?.left ?? "-"}`)
        .join(",");
      return `limits agy ok fam=${fams} src=${res.source}`;
    }
    return `limits ${name} ok five=${res.data.five?.left ?? "-"} week=${res.data.week?.left ?? "-"} src=${res.source}`;
  }
  return `limits ${name} skip: ${res.reason || "sem dados"}`;
}

export function createLimitsManager(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => Date.now());
  const nowS = () => Math.floor(now() / 1000);
  const fsImpl = options.fs ?? fs;
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const resendIntervalMs = options.resendIntervalMs ?? LIMITS_RESEND_MS;
  const getConfig = options.getConfig ?? (() => ({}));

  const homeDir = options.homeDir ?? resolveHomeDir(options, env);
  const cfg = getConfig();
  const exec =
    options.exec ??
    createSafeExec({
      cwd: options.configDir ?? cfg.configDir,
      env,
      fsImpl,
      execFileFn: options.execFile,
    });

  const lastGood = { claude: null, codex: null, agy: null };
  const lastSource = { claude: null, codex: null, agy: null };
  const pollers = new Map();
  let initialized = false;
  let lastSentJson = null;
  let lastSentAtMs = null;

  function init() {
    if (initialized) return;
    initialized = true;
    const currentCfg = getConfig();

    const claudeBin = resolveClaudeBin({
      claudeBin: currentCfg.claudeBin,
      env,
      platform,
      homeDir,
      fsImpl,
    });
    if (claudeBin) {
      const p = new Poller({
        clock: nowS,
        minIntervalS: 300,
        intervalS: 600,
        run: () => readClaudeLimits({ bin: claudeBin, homeDir, nowS, exec, fsImpl }),
      });
      p.markActivity();
      pollers.set("claude", p);
    } else {
      logger.info("limits claude off: binário não encontrado");
    }

    const agyBin = resolveAgyBin({
      agyBin: currentCfg.agyBin,
      env,
      platform,
      fsImpl,
    });
    if (agyBin) {
      const p = new Poller({
        clock: nowS,
        minIntervalS: 300,
        intervalS: 600,
        run: () => readAgyLimits({ bin: agyBin, nowS, exec }),
      });
      p.markActivity();
      pollers.set("agy", p);
    } else {
      logger.info("limits agy off: binário não encontrado");
    }

    const codexDir = path.join(homeDir, ".codex", "sessions");
    if (isDir(codexDir, fsImpl)) {
      const p = new Poller({
        clock: nowS,
        minIntervalS: 60,
        intervalS: 600,
        run: () => readCodexLimits({ sessionsDir: codexDir, nowMs: now, fsImpl }),
      });
      p.markActivity();
      pollers.set("codex", p);
    } else {
      logger.info("limits codex off: pasta ~/.codex/sessions não encontrada");
    }
  }

  function markActivity(agent) {
    const p = pollers.get(agent);
    if (p) p.markActivity();
  }

  async function tick() {
    if (!initialized) init();
    const ts = nowS();
    for (const [name, p] of pollers) {
      const res = await p.tick(ts);
      if (!res.ran) continue;
      if (res.error) {
        logger.warn(`limits ${name} erro: ${res.error}`);
        continue;
      }
      if (res.result?.data) {
        lastGood[name] = res.result.data;
        lastSource[name] = res.result.source;
      }
      logger.info(formatReadLog(name, res.result || { data: null, reason: "vazio" }));
    }
  }

  function nextPayloadToSend(currentNowMs = now()) {
    const payload = buildLimitsPayload(lastGood);
    if (!payload) return null;
    if (payload.json !== lastSentJson) return payload;
    if (lastSentAtMs !== null && currentNowMs - lastSentAtMs >= resendIntervalMs) {
      return payload;
    }
    return null;
  }

  function markSent(json, currentNowMs = now()) {
    lastSentJson = json;
    lastSentAtMs = currentNowMs;
  }

  function statusSnapshot(currentNowS = nowS()) {
    const out = {};
    for (const name of ["claude", "codex", "agy"]) {
      const data = lastGood[name];
      out[name] = data
        ? { age_s: ageS(currentNowS, data.at), source: lastSource[name] }
        : null;
    }
    return out;
  }

  return {
    init,
    markActivity,
    tick,
    nextPayloadToSend,
    markSent,
    statusSnapshot,
    getState: () => ({ ...lastGood }),
  };
}

export async function readAllLimitsOnce({
  config = {},
  env = process.env,
  platform = process.platform,
  homeDir,
  configDir,
  now = () => Date.now(),
  exec,
  execFileFn = execFile,
  fsImpl = fs,
} = {}) {
  const resolvedHome = homeDir ?? resolveHomeDir({ homeDir }, env);
  const nowS = () => Math.floor(now() / 1000);
  const safeExec =
    exec ??
    createSafeExec({
      cwd: configDir ?? config.configDir,
      env,
      fsImpl,
      execFileFn,
    });

  const results = {};
  const claudeBin = resolveClaudeBin({
    claudeBin: config.claudeBin,
    env,
    platform,
    homeDir: resolvedHome,
    fsImpl,
  });
  results.claude = claudeBin
    ? await readClaudeLimits({ bin: claudeBin, homeDir: resolvedHome, nowS, exec: safeExec, fsImpl })
    : { data: null, source: null, reason: "binário não encontrado" };

  const agyBin = resolveAgyBin({
    agyBin: config.agyBin,
    env,
    platform,
    fsImpl,
  });
  results.agy = agyBin
    ? await readAgyLimits({ bin: agyBin, nowS, exec: safeExec })
    : { data: null, source: null, reason: "binário não encontrado" };

  const codexDir = path.join(resolvedHome, ".codex", "sessions");
  results.codex = isDir(codexDir, fsImpl)
    ? await readCodexLimits({ sessionsDir: codexDir, nowMs: now, fsImpl })
    : { data: null, source: null, reason: "pasta ~/.codex/sessions não encontrada" };

  return results;
}
