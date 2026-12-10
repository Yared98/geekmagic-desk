import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Datas do teste em horário de São Paulo (UTC-3), como o resto da suíte.
process.env.TZ = "America/Sao_Paulo";

import { runSpend, formatSpendTable } from "../lib/commands.mjs";
import {
  buildSpendPayload,
  localDateKey,
  localDayBounds,
  readAgySpend,
  readAllSpend,
  readClaudeSpend,
  readOpenCodeSpend,
} from "../lib/spend.mjs";

const sample = (name) =>
  fs.readFileSync(new URL(`../testdata/spend/${name}`, import.meta.url), "utf8");

// Meio-dia de 4 de dezembro (hora local): "hoje" para todos os testes.
const NOW = new Date(2026, 11, 4, 12, 0).getTime();
const HOUR = 3600 * 1000;
const DAY_OLD = NOW - 5 * 24 * HOUR;
const TODAY_MTIME = NOW - HOUR;

/**
 * Sistema de arquivos falso: `files` mapeia caminho -> { text, mtime }.
 * Caminhos usam path.join, como o código sob teste.
 */
function fakeFs(files) {
  const get = (p) => {
    const f = files[path.normalize(p)];
    if (!f) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    return f;
  };
  return {
    readdirSync(dir) {
      const base = path.normalize(dir) + path.sep;
      const names = new Map();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(base)) continue;
        const rest = p.slice(base.length);
        const first = rest.split(path.sep)[0];
        names.set(first, rest.includes(path.sep));
      }
      if (names.size === 0) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return [...names].map(([name, isDir]) => ({
        name,
        isDirectory: () => isDir,
        isFile: () => !isDir,
      }));
    },
    statSync(p) {
      return { mtimeMs: get(p).mtime };
    },
    createReadStream(p) {
      return Readable.from([get(p).text]);
    },
  };
}

describe("dia local", () => {
  it("limites e data local do instante", () => {
    const { start, end } = localDayBounds(NOW);
    assert.equal(end - start, 24 * HOUR);
    assert.equal(localDateKey(NOW), "2026-12-04");
    assert.equal(localDateKey(start - 1), "2026-12-03");
  });
});

describe("Claude Code", () => {
  const CLAUDE_ROOT = path.join("/home", "u", ".claude", "projects");
  const SUB = path.join(CLAUDE_ROOT, "proj", "sess-a", "subagents", "agent.jsonl");
  const MAIN = path.join(CLAUDE_ROOT, "proj", "main.jsonl");
  const OLD = path.join(CLAUDE_ROOT, "old", "old.jsonl");

  it("deduplica streaming, ignora ontem, linhas corrompidas e arquivos antigos", async () => {
    const fsImpl = fakeFs({
      [MAIN]: { text: sample("claude-sample.jsonl"), mtime: TODAY_MTIME },
      [SUB]: { text: sample("claude-subagent-sample.jsonl"), mtime: TODAY_MTIME },
      [OLD]: { text: sample("claude-sample.jsonl"), mtime: DAY_OLD },
    });
    const r = await readClaudeSpend({ root: CLAUDE_ROOT, now: NOW, fs: fsImpl });
    assert.equal(r.status, "ok");
    // msg_1 (3/2000/15000/40), msg_2 (5/0/20000/300), msg_5 (2/100/4000/50),
    // msg_3 (1000/500/0/200), sem id (10/0/0/20). msg_4 e msg_2 repetido não somam.
    assert.equal(r.in, 3 + 5 + 2 + 1000 + 10);
    assert.equal(r.out, 40 + 300 + 50 + 200 + 20);
    assert.equal(r.cache_r, 15000 + 20000 + 4000 + 0);
    assert.equal(r.cache_w, 2000 + 0 + 100 + 500 + 0);
    // sessões: sess-a, sess-b, sess-c (o arquivo de ontem é de sess-old)
    assert.equal(r.sessions, 3);
    assert.deepEqual(r.models, ["claude-opus-5-5", "claude-haiku-5-5"]);
  });

  it("sem pasta ou sem uso hoje vira indisponível", async () => {
    const empty = await readClaudeSpend({ root: CLAUDE_ROOT, now: NOW, fs: fakeFs({}) });
    assert.equal(empty.status, "indisponivel");
    const old = await readClaudeSpend({
      root: CLAUDE_ROOT,
      now: NOW,
      fs: fakeFs({ [OLD]: { text: sample("claude-sample.jsonl"), mtime: DAY_OLD } }),
    });
    assert.equal(old.status, "indisponivel");
  });
});

describe("agy", () => {
  const AGY_ROOT = path.join("/home", "u", ".gemini", "antigravity-cli", "brain");
  const TR = path.join(AGY_ROOT, "conv-1", ".system_generated", "logs", "transcript_full.jsonl");
  const OLD = path.join(AGY_ROOT, "conv-old", ".system_generated", "logs", "transcript_full.jsonl");

  it("usa a última versão de cada passo, ignora ontem e linha corrompida", async () => {
    const r = await readAgySpend({
      root: AGY_ROOT,
      now: NOW,
      fs: fakeFs({
        [TR]: { text: sample("agy-transcript-sample.jsonl"), mtime: TODAY_MTIME },
        [OLD]: { text: sample("agy-transcript-sample.jsonl"), mtime: DAY_OLD },
      }),
    });
    assert.equal(r.status, "ok");
    // passo 1 (última linha: 1200/800/95), passo 2 (1500/1000/40); passo 3 é de ontem
    assert.equal(r.in, 1200 + 1500);
    assert.equal(r.out, 95 + 40);
    assert.equal(r.cache_r, 800 + 1000);
    assert.equal(r.cache_w, 0);
    assert.equal(r.sessions, 1);
    assert.deepEqual(r.models, ["gemini-3.8-flash-high"]);
  });
});

describe("OpenCode", () => {
  const DB = path.join("/home", "u", ".local", "share", "opencode", "opencode.db");

  it("banco ausente vira indisponível", async () => {
    const r = await readOpenCodeSpend({ dbPath: DB, now: NOW, fs: fakeFs({}) });
    assert.equal(r.status, "indisponivel");
  });

  it("falha ao abrir o banco (ex.: Node sem node:sqlite) vira indisponível", async () => {
    const r = await readOpenCodeSpend({
      dbPath: DB,
      now: NOW,
      fs: fakeFs({ [DB]: { text: "", mtime: TODAY_MTIME } }),
      openDb: () => {
        throw Object.assign(new Error("x"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
      },
    });
    assert.equal(r.status, "indisponivel");
    assert.match(r.reason, /22\.5/);
  });

  it("soma as mensagens assistant de hoje (SQLite real, se o Node tiver node:sqlite)", async (t) => {
    let sqlite = null;
    try {
      sqlite = await import("node:sqlite");
    } catch {
      t.skip("node:sqlite indisponível neste Node");
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spend-oc-"));
    const file = path.join(dir, "opencode.db");
    try {
      const db = new sqlite.DatabaseSync(file);
      db.exec(
        "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      const rows = JSON.parse(sample("opencode-session-messages.json"));
      const ins = db.prepare(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, 0, ?, ?, ?)",
      );
      for (const r of rows) ins.run(r.id, r.session_id, r.type, r.time_created, r.time_created, JSON.stringify(r.data));
      db.close();

      const r = await readOpenCodeSpend({ dbPath: file, now: NOW });
      assert.equal(r.status, "ok");
      assert.equal(r.in, 4000 + 800);
      assert.equal(r.out, 300 + 120);
      assert.equal(r.cache_r, 12000);
      assert.equal(r.cache_w, 900);
      assert.equal(r.sessions, 2);
      assert.deepEqual(r.models, ["gpt-6-luna", "claude-haiku-5-5"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("payload e saída", () => {
  const claudeRoot = path.join("/home", "u", ".claude", "projects");
  const agyRoot = path.join("/home", "u", ".gemini", "antigravity-cli", "brain");
  const fsImpl = () =>
    fakeFs({
      [path.join(claudeRoot, "p", "main.jsonl")]: { text: sample("claude-sample.jsonl"), mtime: TODAY_MTIME },
      [path.join(agyRoot, "c1", ".system_generated", "logs", "transcript_full.jsonl")]: {
        text: sample("agy-transcript-sample.jsonl"),
        mtime: TODAY_MTIME,
      },
    });

  it("payload no formato do aparelho, sem texto nem caminhos", async () => {
    const result = await readAllSpend({
      now: NOW,
      fs: fsImpl(),
      claudeRoot,
      agyRoot,
      opencodeDb: path.join("/home", "u", "nao-existe.db"),
    });
    const payload = buildSpendPayload(result);
    assert.equal(payload.date, "2026-12-04");
    assert.equal(payload.at, Math.floor(NOW / 1000));
    assert.deepEqual(payload.src.map((s) => s.agent), ["claude", "agy"]);
    const raw = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(raw) <= 512);
    for (const marca of ["sintetico", "/home", "projects", "texto", "saida", "caminho"]) {
      assert.equal(raw.includes(marca), false, `vazou: ${marca}`);
    }
    for (const s of payload.src) assert.ok(s.models.length <= 3);
  });

  it("gasto --json imprime o payload e a tabela lista as fontes", async () => {
    const out = [];
    const stdout = { write: (s) => out.push(s) };
    const args = { now: () => NOW, fs: fsImpl(), claudeRoot, agyRoot, opencodeDb: path.join("/home", "u", "x.db") };
    assert.equal(await runSpend(["--json"], { stdout, ...args }), 0);
    const parsed = JSON.parse(out.join(""));
    assert.equal(parsed.src[0].agent, "claude");

    out.length = 0;
    assert.equal(await runSpend([], { stdout, ...args }), 0);
    const text = out.join("");
    assert.match(text, /claude\s+/);
    assert.match(text, /agy\s+/);
    assert.match(text, /opencode: indisponível/);
  });

  it("tabela formata milhões e milhares", () => {
    const text = formatSpendTable({
      date: "2026-12-04",
      sources: [
        { agent: "claude", status: "ok", in: 1234567, out: 7890, cache_r: 0, cache_w: 2500, sessions: 2, models: ["m1"] },
      ],
    });
    assert.match(text, /1,23 mi/);
    assert.match(text, /7,9 mil/);
  });
});
