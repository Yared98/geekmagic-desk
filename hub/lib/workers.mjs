// Fonte da tela Workers: descobre as tarefas dos workers (agy, agy2, opencode)
// pelos logs em `<pasta>-wt\` e monta o payload enxuto para o aparelho.
// Só o FIM de cada log é lido (últimos 256 bytes) e nada além da linha de
// saída é impresso, gravado ou logado.

import fs from "node:fs";
import path from "node:path";
import { getConfigPath } from "./config.mjs";

export const WORKER_STALL_MS = 15 * 60 * 1000;
export const WORKER_KEEP_DONE_MS = 12 * 60 * 60 * 1000;
export const WORKER_MAX_JOBS = 6;
export const WORKER_MAX_BYTES = 512;
export const WORKER_TAIL_BYTES = 256;
export const WORKER_NAME_MAX = 16;
export const WORKER_DEFAULT_ROOTS =
  process.platform === "win32" ? ["C:\\Projetos\\*-wt"] : [];

// Prefixo do log -> conta exibida. A ordem importa só por legibilidade:
// "agy2-" não casa com "agy-".
const LOG_PATTERNS = [
  { re: /^agy-(.+)\.log$/, acct: "agy" },
  { re: /^agy2-(.+)\.log$/, acct: "agy2" },
  { re: /^oc-(.+)\.log$/, acct: "oc" },
];

const EXIT_LINE_RE = /^[A-Z0-9]+_EXIT=(-?\d+)$/;

function escapeRe(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Expande raízes do tipo `C:\Projetos\*-wt` em pastas existentes. */
export function expandRoots(roots, fsImpl = fs) {
  const out = [];
  for (const root of roots || []) {
    if (typeof root !== "string" || !root.trim()) continue;
    const base = path.basename(root);
    if (!base.includes("*")) {
      out.push(root);
      continue;
    }
    const parent = path.dirname(root);
    const re = new RegExp(
      `^${base.split("*").map(escapeRe).join(".*")}$`,
      "i",
    );
    let entries = [];
    try {
      entries = fsImpl.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory() && re.test(e.name)) {
        out.push(path.join(parent, e.name));
      }
    }
  }
  return out;
}

function listDir(dir, fsImpl) {
  try {
    return fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Logs de worker diretamente em `dir` (nível 1). */
function logsIn(dir, fsImpl) {
  const found = [];
  for (const e of listDir(dir, fsImpl)) {
    if (!e.isFile()) continue;
    for (const { re, acct } of LOG_PATTERNS) {
      const m = re.exec(e.name);
      if (m) {
        found.push({
          file: path.join(dir, e.name),
          acct,
          name: m[1].replace(/^TASK[-_]/i, "").slice(0, WORKER_NAME_MAX),
        });
        break;
      }
    }
  }
  return found;
}

/** Subpastas de um `-wt` (um worktree por tarefa), sem ocultas nem node_modules. */
function worktreeDirs(wt, fsImpl) {
  return listDir(wt, fsImpl)
    .filter(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith(".") &&
        e.name !== "node_modules",
    )
    .map((e) => path.join(wt, e.name));
}

function readTail(file, size, fsImpl) {
  const n = Math.min(WORKER_TAIL_BYTES, size);
  if (n <= 0) return "";
  const fd = fsImpl.openSync(file, "r");
  try {
    const buf = Buffer.alloc(n);
    fsImpl.readSync(fd, buf, 0, n, size - n);
    return buf.toString("utf8");
  } finally {
    fsImpl.closeSync(fd);
  }
}

/** Código de saída se a última linha não vazia for `<X>_EXIT=<código>`. */
export function exitCodeOf(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] || "";
  const m = EXIT_LINE_RE.exec(last);
  return m ? Number(m[1]) : null;
}

function describeLog({ file, acct, name }, now, fsImpl) {
  let st;
  try {
    st = fsImpl.statSync(file);
  } catch {
    return null;
  }
  const mtime = st.mtimeMs;
  const birth = st.birthtimeMs || st.ctimeMs || mtime;
  let exit = null;
  try {
    exit = exitCodeOf(readTail(file, st.size, fsImpl));
  } catch {
    return null;
  }

  if (exit !== null) {
    if (now - mtime > WORKER_KEEP_DONE_MS) return null;
    return {
      name,
      acct,
      st: exit === 0 ? "done" : "failed",
      s: Math.max(0, Math.floor((mtime - birth) / 1000)),
      mt: mtime,
    };
  }

  return {
    name,
    acct,
    st: now - mtime < WORKER_STALL_MS ? "running" : "stalled",
    s: Math.max(0, Math.floor((now - birth) / 1000)),
    mt: mtime,
  };
}

/**
 * Varre as raízes e devolve as tarefas achadas:
 * `{name, acct, st: running|stalled|done|failed, s, mt}`.
 */
export function scanWorkers({
  roots = WORKER_DEFAULT_ROOTS,
  now = Date.now(),
  fs: fsImpl = fs,
} = {}) {
  const logs = [];
  for (const wt of expandRoots(roots, fsImpl)) {
    logs.push(...logsIn(wt, fsImpl));
    for (const sub of worktreeDirs(wt, fsImpl)) {
      logs.push(...logsIn(sub, fsImpl));
    }
  }
  const jobs = [];
  for (const log of logs) {
    const job = describeLog(log, now, fsImpl);
    if (job) jobs.push(job);
  }
  return jobs;
}

/**
 * Payload do aparelho: `{at, jobs:[{name, acct, st, s}]}`, até 6 tarefas,
 * `running` primeiro e depois as mais recentes; ≤ 512 bytes.
 */
export function buildWorkersPayload(list, now = Date.now()) {
  const sorted = [...(list || [])].sort(
    (a, b) =>
      (a.st === "running" ? 0 : 1) - (b.st === "running" ? 0 : 1) ||
      b.mt - a.mt,
  );
  let jobs = sorted
    .slice(0, WORKER_MAX_JOBS)
    .map(({ name, acct, st, s }) => ({ name, acct, st, s }));
  let body = { at: Math.floor(now / 1000), jobs };
  while (
    jobs.length > 0 &&
    Buffer.byteLength(JSON.stringify(body)) > WORKER_MAX_BYTES
  ) {
    jobs = jobs.slice(0, -1);
    body = { at: body.at, jobs };
  }
  return body;
}

/** Raízes de `worker_roots` no config.json, se houver. */
export function readWorkerRoots({
  configDir,
  homeDir,
  env = process.env,
  platform = process.platform,
  fs: fsImpl = fs,
} = {}) {
  try {
    const raw = JSON.parse(
      fsImpl.readFileSync(
        getConfigPath({ configDir, homeDir }, env, platform),
        "utf8",
      ),
    );
    const roots = raw?.worker_roots;
    if (Array.isArray(roots)) {
      const clean = roots.filter((r) => typeof r === "string" && r.trim());
      if (clean.length) return clean;
    }
  } catch {
    // Sem config ou inválido: usa o padrão
  }
  return null;
}

function formatDur(sec) {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`;
}

/** Comando `workers [--json]`. */
export function runWorkers(
  args = [],
  {
    stdout = process.stdout,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
    now = Date.now(),
    fs: fsImpl = fs,
    roots,
  } = {},
) {
  const resolved =
    roots ||
    readWorkerRoots({ configDir, homeDir, env, platform, fs: fsImpl }) ||
    WORKER_DEFAULT_ROOTS;
  const payload = buildWorkersPayload(
    scanWorkers({ roots: resolved, now, fs: fsImpl }),
    now,
  );

  if (args.includes("--json")) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  if (payload.jobs.length === 0) {
    stdout.write("Nenhuma tarefa de worker recente.\n");
    return 0;
  }
  for (const j of payload.jobs) {
    stdout.write(
      `${j.name.padEnd(WORKER_NAME_MAX)}  ${j.acct.padEnd(4)}  ${j.st.padEnd(7)}  ${formatDur(j.s)}\n`,
    );
  }
  return 0;
}
