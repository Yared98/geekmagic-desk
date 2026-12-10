import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  WORKER_MAX_BYTES,
  buildWorkersPayload,
  exitCodeOf,
  runWorkers,
  scanWorkers,
} from "../lib/workers.mjs";

// Layout real: <base>\<pasta>-wt\agy-*.log (e oc-*.log) e
// <base>\<pasta>-wt\<worktree>\agy2-*.log. Relógio e disco são injetados.
const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const BASE = path.join("proj", "root");
const PATTERN = path.join(BASE, "*-wt");
const WT = path.join(BASE, "geekmagic-desk-wt");
const WT2 = path.join(BASE, "dental-wt");
const SUB = path.join(WT, "hub-workers");
const at = (minAgo) => NOW - minAgo * MIN;

/**
 * Sistema de arquivos falso (subconjunto do node:fs usado pelo módulo).
 * dirs:  { [pasta]: ["nome", "subpasta/"] }  (barra final = diretório)
 * files: { [caminho]: { text, birth, mtime, pad? } }  (pad = bytes à frente)
 */
function fakeFs(dirs, files) {
  const reads = [];
  const notFound = (p) => {
    const err = new Error(`ENOENT: ${p}`);
    err.code = "ENOENT";
    return err;
  };
  return {
    reads,
    readdirSync(dir) {
      if (!(dir in dirs)) throw notFound(dir);
      return dirs[dir].map((name) => {
        const isDir = name.endsWith("/");
        const bare = isDir ? name.slice(0, -1) : name;
        return {
          name: bare,
          isDirectory: () => isDir,
          isFile: () => !isDir,
        };
      });
    },
    statSync(p) {
      const f = files[p];
      if (!f) throw notFound(p);
      const size = (f.pad || 0) + Buffer.byteLength(f.text);
      return { size, mtimeMs: f.mtime, birthtimeMs: f.birth };
    },
    openSync(p) {
      if (!files[p]) throw notFound(p);
      return p;
    },
    readSync(fd, buf, off, len, pos) {
      const f = files[fd];
      const full = Buffer.concat([
        Buffer.alloc(f.pad || 0, "\n"),
        Buffer.from(f.text),
      ]);
      reads.push({ fd, pos, len });
      full.copy(buf, off, pos, pos + len);
      return len;
    },
    closeSync() {},
  };
}

describe("exitCodeOf: só a última linha não vazia conta", () => {
  it("lê o código da última linha", () => {
    assert.equal(exitCodeOf("algo\nAGY_EXIT=0\n"), 0);
    assert.equal(exitCodeOf("AGY2_EXIT=3\r\n\r\n"), 3);
    assert.equal(exitCodeOf("OC_EXIT=-1"), -1);
  });
  it("ignora marcadores fora do fim e textos vazios", () => {
    assert.equal(exitCodeOf("AGY_EXIT=0\nmais saída"), null);
    assert.equal(exitCodeOf(""), null);
    assert.equal(exitCodeOf(undefined), null);
  });
});

describe("scanWorkers: estados, tempos e os três formatos de log", () => {
  it("cobre done, failed, running e stalled nos três formatos", () => {
    const fs = fakeFs(
      {
        [BASE]: ["geekmagic-desk-wt/", "dental-wt/"],
        [WT]: [
          "agy-fase3-fw.log",
          "agy-ingest.log",
          "oc-lint.log",
          "fase3-build.log",
          "hub-workers/",
        ],
        [SUB]: ["agy2-cadastro.log"],
        [WT2]: ["oc-ruim.log"],
      },
      {
        [path.join(WT, "agy-fase3-fw.log")]: {
          text: "linha\nAGY_EXIT=0\n",
          birth: at(90),
          mtime: at(30),
        },
        [path.join(WT, "agy-ingest.log")]: {
          text: "fim\nAGY_EXIT=2\n",
          birth: at(20),
          mtime: at(10),
        },
        [path.join(WT, "oc-lint.log")]: {
          text: "ainda rodando",
          birth: at(40),
          mtime: at(3),
        },
        [path.join(WT, "fase3-build.log")]: {
          text: "ignorado",
          birth: at(40),
          mtime: at(3),
        },
        [path.join(SUB, "agy2-cadastro.log")]: {
          text: "sem saída ainda",
          birth: at(120),
          mtime: at(20),
        },
        [path.join(WT2, "oc-ruim.log")]: {
          text: "OC_EXIT=1\n",
          birth: at(50),
          mtime: at(45),
        },
      },
    );
    const jobs = scanWorkers({ roots: [PATTERN], now: NOW, fs });
    const by = Object.fromEntries(jobs.map((j) => [`${j.acct}:${j.name}`, j]));

    assert.deepEqual(by["agy:fase3-fw"], {
      name: "fase3-fw",
      acct: "agy",
      st: "done",
      s: 60 * 60,
      mt: at(30),
    });
    assert.equal(by["agy:ingest"].st, "failed");
    assert.equal(by["agy:ingest"].s, 10 * 60);
    assert.equal(by["oc:lint"].st, "running");
    assert.equal(by["oc:lint"].s, 40 * 60);
    assert.equal(by["agy2:cadastro"].st, "stalled");
    assert.equal(by["agy2:cadastro"].s, 120 * 60);
    assert.equal(by["oc:ruim"].st, "failed");
    assert.equal(jobs.length, 5);
  });

  it("tarefa terminada há mais de 12 h não entra; a recente entra", () => {
    const fs = fakeFs(
      { [BASE]: ["geekmagic-desk-wt/"], [WT]: ["agy-antiga.log", "agy-nova.log"] },
      {
        [path.join(WT, "agy-antiga.log")]: {
          text: "AGY_EXIT=0\n",
          birth: at(900),
          mtime: at(13 * 60),
        },
        [path.join(WT, "agy-nova.log")]: {
          text: "AGY_EXIT=0\n",
          birth: at(900),
          mtime: at(11 * 60),
        },
      },
    );
    const jobs = scanWorkers({ roots: [PATTERN], now: NOW, fs });
    assert.deepEqual(jobs.map((j) => j.name), ["nova"]);
  });

  it("lê só os últimos 256 bytes de um log grande", () => {
    const fs = fakeFs(
      { [BASE]: ["geekmagic-desk-wt/"], [WT]: ["agy-grande.log"] },
      {
        [path.join(WT, "agy-grande.log")]: {
          text: "AGY_EXIT=0\n",
          pad: 5_000_000,
          birth: at(60),
          mtime: at(1),
        },
      },
    );
    const jobs = scanWorkers({ roots: [PATTERN], now: NOW, fs });
    assert.equal(jobs[0].st, "done");
    assert.equal(fs.reads.length, 1);
    assert.equal(fs.reads[0].len, 256);
  });

  it("nome cortado em 16 caracteres; node_modules ignorada", () => {
    const longName = "tarefa-com-nome-muito-longo";
    const fs = fakeFs(
      {
        [BASE]: ["geekmagic-desk-wt/"],
        [WT]: [`agy-${longName}.log`, "node_modules/"],
        [path.join(WT, "node_modules")]: ["agy-escondida.log"],
      },
      {
        [path.join(WT, `agy-${longName}.log`)]: {
          text: "x",
          birth: at(5),
          mtime: at(1),
        },
        [path.join(WT, "node_modules", "agy-escondida.log")]: {
          text: "x",
          birth: at(5),
          mtime: at(1),
        },
      },
    );
    const jobs = scanWorkers({ roots: [PATTERN], now: NOW, fs });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].name, longName.slice(0, 16));
    assert.equal(jobs[0].name.length, 16);
  });

  it("raiz inexistente não quebra a varredura", () => {
    const jobs = scanWorkers({
      roots: [path.join("nao", "existe", "*-wt")],
      now: NOW,
      fs: fakeFs({}, {}),
    });
    assert.deepEqual(jobs, []);
  });
});

describe("buildWorkersPayload: formato, ordem, limite de 6 e 512 B", () => {
  it("running primeiro, depois os mais recentes, até 6 itens", () => {
    const list = [];
    for (let i = 0; i < 8; i++) {
      list.push({
        name: `t${i}`,
        acct: "agy",
        st: i === 5 ? "running" : "done",
        s: i,
        mt: at(i),
      });
    }
    const body = buildWorkersPayload(list, NOW);
    assert.equal(body.at, Math.floor(NOW / 1000));
    assert.equal(body.jobs.length, 6);
    assert.equal(body.jobs[0].name, "t5");
    assert.deepEqual(
      body.jobs.slice(1).map((j) => j.name),
      ["t0", "t1", "t2", "t3", "t4"],
    );
    assert.deepEqual(Object.keys(body.jobs[0]), ["name", "acct", "st", "s"]);
  });

  it("seis tarefas com nomes de 16 caracteres cabem em 512 bytes", () => {
    const list = Array.from({ length: 6 }, (_, i) => ({
      name: "x".repeat(16),
      acct: "agy2",
      st: "running",
      s: 100000 + i,
      mt: at(i),
    }));
    const raw = JSON.stringify(buildWorkersPayload(list, NOW));
    assert.ok(Buffer.byteLength(raw) <= WORKER_MAX_BYTES);
  });

  it("lista vazia gera jobs vazio", () => {
    assert.deepEqual(buildWorkersPayload([], NOW), {
      at: Math.floor(NOW / 1000),
      jobs: [],
    });
  });
});

describe("runWorkers: saída legível e --json", () => {
  const files = () =>
    fakeFs(
      { [BASE]: ["geekmagic-desk-wt/"], [WT]: ["agy-fase3-fw.log"] },
      {
        [path.join(WT, "agy-fase3-fw.log")]: {
          text: "AGY_EXIT=0\n",
          birth: at(90),
          mtime: at(30),
        },
      },
    );

  it("--json imprime o payload", () => {
    let out = "";
    const code = runWorkers(["--json"], {
      stdout: { write: (s) => (out += s) },
      roots: [PATTERN],
      now: NOW,
      fs: files(),
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out).jobs, [
      { name: "fase3-fw", acct: "agy", st: "done", s: 3600 },
    ]);
  });

  it("texto mostra nome, conta, estado e tempo; sem tarefas avisa", () => {
    let out = "";
    runWorkers([], {
      stdout: { write: (s) => (out += s) },
      roots: [PATTERN],
      now: NOW,
      fs: files(),
    });
    assert.match(out, /fase3-fw\s+agy\s+done\s+1h00m/);

    let empty = "";
    runWorkers([], {
      stdout: { write: (s) => (empty += s) },
      roots: [path.join("nao", "existe", "*-wt")],
      now: NOW,
      fs: fakeFs({}, {}),
    });
    assert.equal(empty, "Nenhuma tarefa de worker recente.\n");
  });
});
