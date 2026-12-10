// Gasto de tokens do dia (hoje, horário local do PC) por IA, lido dos registros
// locais. Só lê campos de uso, modelo, ids e horário: nunca texto de mensagens,
// prompts, saídas de ferramentas ou caminhos de projeto (nada disso é guardado).

import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const MAX_MODELS = 3;
const MAX_PAYLOAD_BYTES = 512;

/** Início e fim (exclusivo) do dia local de `now`, em epoch ms. */
export function localDayBounds(now) {
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  return { start, end };
}

/** Data local `YYYY-MM-DD` de um instante. */
export function localDateKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Acumula uso por fonte: totais, sessões distintas e tokens por modelo. */
function newTotals() {
  return { in: 0, out: 0, cache_r: 0, cache_w: 0, sessions: new Set(), models: new Map() };
}

function addUsage(totals, { input, output, cacheRead, cacheWrite, session, model }) {
  totals.in += input;
  totals.out += output;
  totals.cache_r += cacheRead;
  totals.cache_w += cacheWrite;
  if (session) totals.sessions.add(session);
  if (model) {
    const t = input + output + cacheRead + cacheWrite;
    totals.models.set(model, (totals.models.get(model) || 0) + t);
  }
}

function finish(agent, totals) {
  const models = [...totals.models.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_MODELS)
    .map(([name]) => name);
  return {
    agent,
    status: "ok",
    in: totals.in,
    out: totals.out,
    cache_r: totals.cache_r,
    cache_w: totals.cache_w,
    sessions: totals.sessions.size,
    models,
  };
}

function unavailable(agent, reason) {
  return { agent, status: "indisponivel", reason };
}

/** Lista recursiva de arquivos com um dado nome final; erros de leitura são ignorados. */
function walkFiles(fsImpl, dir, match, out = []) {
  let entries;
  try {
    entries = fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(fsImpl, p, match, out);
    else if (match(e.name)) out.push(p);
  }
  return out;
}

function mtimeOf(fsImpl, file) {
  try {
    return fsImpl.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** Percorre um arquivo linha a linha em streaming; retorna false se não der para abrir. */
async function forEachLine(fsImpl, file, fn) {
  let stream;
  try {
    stream = fsImpl.createReadStream(file, { encoding: "utf8" });
  } catch {
    return false;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line) fn(line);
    }
  } catch {
    // Arquivo travado ou apagado no meio da leitura: segue com o que já foi lido.
  } finally {
    rl.close();
    stream.destroy?.();
  }
  return true;
}

/**
 * Claude Code: `~/.claude/projects/**\/*.jsonl`, só arquivos modificados hoje.
 * A mesma mensagem aparece em várias linhas (streaming): conta uma vez por
 * `message.id` (ou `requestId`), guardando a linha com mais tokens de saída.
 */
export async function readClaudeSpend({
  root = path.join(os.homedir(), ".claude", "projects"),
  now = Date.now(),
  fs: fsImpl = nodeFs,
} = {}) {
  const { start, end } = localDayBounds(now);
  let files;
  try {
    files = walkFiles(fsImpl, root, (n) => n.endsWith(".jsonl"));
  } catch {
    return unavailable("claude", "pasta não encontrada");
  }
  if (files.length === 0) return unavailable("claude", "sem registros");

  // chave da mensagem -> uso mais completo visto até agora
  const byMessage = new Map();
  const anonymous = []; // linhas sem id: contam uma vez cada
  let any = false;

  for (const file of files) {
    const mtime = mtimeOf(fsImpl, file);
    if (mtime === null || mtime < start) continue;
    await forEachLine(fsImpl, file, (line) => {
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        return; // linha corrompida
      }
      const msg = j && typeof j === "object" ? j.message : null;
      const usage = msg && typeof msg === "object" ? msg.usage : null;
      if (!usage || typeof usage !== "object") return; // só respostas do modelo
      const ts = Date.parse(j.timestamp);
      if (!Number.isFinite(ts) || ts < start || ts >= end) return;
      any = true;
      const entry = {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
        session: typeof j.sessionId === "string" ? j.sessionId : "",
        model: typeof msg.model === "string" && msg.model !== "<synthetic>" ? msg.model : "",
      };
      const key = msg.id || j.requestId;
      if (typeof key !== "string" || key === "") {
        anonymous.push(entry);
        return;
      }
      const prev = byMessage.get(key);
      if (!prev || entry.output >= prev.output) byMessage.set(key, entry);
    });
  }

  if (!any) return unavailable("claude", "sem uso hoje");
  const totals = newTotals();
  for (const entry of byMessage.values()) addUsage(totals, entry);
  for (const entry of anonymous) addUsage(totals, entry);
  return finish("claude", totals);
}

/**
 * agy (Antigravity CLI): `~/.gemini/antigravity-cli/brain/<conversa>/.system_generated/logs/transcript_full.jsonl`.
 * Cada passo com `input_tokens` tem `created_at` (UTC), `step_index` (único por
 * conversa) e, em versões recentes, `model`. Não há campo de escrita de cache.
 */
export async function readAgySpend({
  root = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
  now = Date.now(),
  fs: fsImpl = nodeFs,
} = {}) {
  const { start, end } = localDayBounds(now);
  let dirs;
  try {
    dirs = fsImpl.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return unavailable("agy", "pasta não encontrada");
  }
  const totals = newTotals();
  let any = false;
  for (const d of dirs) {
    const file = path.join(root, d.name, ".system_generated", "logs", "transcript_full.jsonl");
    const mtime = mtimeOf(fsImpl, file);
    if (mtime === null || mtime < start) continue;
    const steps = new Map(); // step_index -> último registro visto
    await forEachLine(fsImpl, file, (line) => {
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      if (!j || typeof j !== "object" || typeof j.input_tokens !== "number") return;
      const ts = Date.parse(j.created_at);
      if (!Number.isFinite(ts) || ts < start || ts >= end) return;
      if (typeof j.step_index !== "number") return;
      steps.set(j.step_index, {
        input: num(j.input_tokens),
        output: num(j.output_tokens),
        cacheRead: num(j.cache_read_tokens),
        cacheWrite: 0,
        session: d.name,
        model: typeof j.model === "string" ? j.model : "",
      });
    });
    for (const entry of steps.values()) {
      any = true;
      addUsage(totals, entry);
    }
  }
  if (!any) return unavailable("agy", "sem uso hoje");
  return finish("agy", totals);
}

/**
 * OpenCode: tabela `session_message` (SQLite, só leitura) em
 * `~/.local/share/opencode/opencode.db`. Mensagens `assistant` trazem
 * `data.tokens.{input,output,cache.read,cache.write}` e `data.model.id`.
 * Usa `node:sqlite` (Node >= 22.5); em Node menor a fonte fica desligada.
 * `openDb(file)` pode ser injetado (testes); deve devolver `{ all(sql, ...params), close() }`.
 */
export async function readOpenCodeSpend({
  dbPath = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"),
  now = Date.now(),
  fs: fsImpl = nodeFs,
  openDb,
} = {}) {
  const { start, end } = localDayBounds(now);
  if (mtimeOf(fsImpl, dbPath) === null) return unavailable("opencode", "banco não encontrado");
  let db;
  try {
    db = openDb ? openDb(dbPath) : await openSqliteReadOnly(dbPath);
  } catch (err) {
    return unavailable("opencode", err?.code === "ERR_UNKNOWN_BUILTIN_MODULE" ? "precisa de Node >= 22.5 (node:sqlite)" : "não foi possível abrir o banco");
  }
  if (!db) return unavailable("opencode", "precisa de Node >= 22.5 (node:sqlite)");
  try {
    const rows = db.all(
      `SELECT id, session_id AS session,
              COALESCE(json_extract(data, '$.model.id'), '') AS model,
              COALESCE(json_extract(data, '$.tokens.input'), 0) AS tin,
              COALESCE(json_extract(data, '$.tokens.output'), 0) AS tout,
              COALESCE(json_extract(data, '$.tokens.cache.read'), 0) AS tcr,
              COALESCE(json_extract(data, '$.tokens.cache.write'), 0) AS tcw
         FROM session_message
        WHERE type = 'assistant' AND time_created >= ? AND time_created < ?`,
      start,
      end,
    );
    const seen = new Set();
    const totals = newTotals();
    let any = false;
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      any = true;
      addUsage(totals, {
        input: num(r.tin),
        output: num(r.tout),
        cacheRead: num(r.tcr),
        cacheWrite: num(r.tcw),
        session: typeof r.session === "string" ? r.session : "",
        model: typeof r.model === "string" ? r.model : "",
      });
    }
    if (!any) return unavailable("opencode", "sem uso hoje");
    return finish("opencode", totals);
  } catch {
    return unavailable("opencode", "consulta falhou");
  } finally {
    try {
      db.close();
    } catch {
      // ignorado
    }
  }
}

async function openSqliteReadOnly(file) {
  // node:sqlite ainda é "experimental" no Node 22: o aviso não deve sair no terminal.
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type !== "ExperimentalWarning") emit.call(process, warning, ...rest);
  };
  let mod;
  try {
    mod = await import("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
  const handle = new mod.DatabaseSync(file, { readOnly: true });
  return {
    all: (sql, ...params) => handle.prepare(sql).all(...params),
    close: () => handle.close(),
  };
}

/** Lê as três fontes. Cada uma é independente: falha de uma não derruba as outras. */
export async function readAllSpend(opts = {}) {
  const now = opts.now ?? Date.now();
  const home = opts.home;
  const fsImpl = opts.fs ?? nodeFs;
  const sources = [
    await readClaudeSpend({ root: opts.claudeRoot ?? (home && path.join(home, ".claude", "projects")), now, fs: fsImpl }),
    await readAgySpend({ root: opts.agyRoot ?? (home && path.join(home, ".gemini", "antigravity-cli", "brain")), now, fs: fsImpl }),
    await readOpenCodeSpend({ dbPath: opts.opencodeDb ?? (home && path.join(home, ".local", "share", "opencode", "opencode.db")), now, fs: fsImpl, openDb: opts.openDb }),
  ];
  return { date: localDateKey(now), now, sources };
}

/**
 * Payload para o aparelho: `{"date","at","src":[...]}` (≤ 512 B; até 3 modelos
 * por fonte). Só entram fontes disponíveis.
 */
export function buildSpendPayload(result) {
  const src = result.sources
    .filter((s) => s.status === "ok")
    .map((s) => ({
      agent: s.agent,
      in: s.in,
      out: s.out,
      cache_r: s.cache_r,
      cache_w: s.cache_w,
      sessions: s.sessions,
      models: s.models.slice(0, MAX_MODELS),
    }));
  const payload = { date: result.date, at: Math.floor(result.now / 1000), src };
  // Só sobra de tamanho se houver muitos modelos: corta-os antes de desistir.
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES) {
    for (const s of payload.src) s.models = s.models.slice(0, 1);
  }
  return payload;
}
