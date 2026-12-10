// Coletor de métricas locais do PC (CPU, memória e GPU NVIDIA opcional).

import { execFile } from "node:child_process";
import os from "node:os";

const BYTES_PER_GB = 1024 ** 3;
const MIB_PER_GB = 1024;

export const NVIDIA_SMI_ARGS = Object.freeze([
  "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu",
  "--format=csv,noheader,nounits",
]);

function round1(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10) / 10;
}

function clampInt(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function sumCpuTimes(times) {
  if (!times || typeof times !== "object") return { total: 0, idle: 0 };
  const user = Number(times.user) || 0;
  const nice = Number(times.nice) || 0;
  const sys = Number(times.sys) || 0;
  const idle = Number(times.idle) || 0;
  const irq = Number(times.irq) || 0;
  return { total: user + nice + sys + idle + irq, idle };
}

/**
 * Calcula o percentual médio de CPU entre duas amostras de `os.cpus()`.
 */
export function calcCpuPercent(sample1, sample2) {
  if (!Array.isArray(sample1) || !Array.isArray(sample2)) return 0;
  const count = Math.min(sample1.length, sample2.length);
  if (count === 0) return 0;

  let totalDelta = 0;
  let idleDelta = 0;
  for (let i = 0; i < count; i++) {
    const a = sumCpuTimes(sample1[i]?.times);
    const b = sumCpuTimes(sample2[i]?.times);
    const dt = b.total - a.total;
    const di = b.idle - a.idle;
    if (dt > 0) {
      totalDelta += dt;
      idleDelta += Math.max(0, di);
    }
  }

  if (totalDelta <= 0) return 0;
  const pct = ((totalDelta - idleDelta) / totalDelta) * 100;
  return clampInt(pct, 0, 100);
}

/**
 * Interpreta a saída CSV do `nvidia-smi` (sem cabeçalho nem unidades).
 */
export function parseNvidiaSmi(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  const firstLine = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return null;

  const parts = firstLine.split(",").map((p) => p.trim());
  if (parts.length < 4) return null;

  const util = Number(parts[0]);
  const memUsedMib = Number(parts[1]);
  const memTotalMib = Number(parts[2]);
  const tempC = Number(parts[3]);

  if (
    !Number.isFinite(util) ||
    !Number.isFinite(memUsedMib) ||
    !Number.isFinite(memTotalMib) ||
    !Number.isFinite(tempC)
  ) {
    return null;
  }

  return {
    util: clampInt(util, 0, 100),
    mem_used_gb: round1(memUsedMib / MIB_PER_GB),
    mem_total_gb: round1(memTotalMib / MIB_PER_GB),
    temp_c: clampInt(tempC, -50, 200),
  };
}

/**
 * Consulta GPU NVIDIA via `execFile` sem shell (timeout 3 s).
 * Devolve `null` sem erro se `nvidia-smi` não estiver disponível.
 */
export function readGpu({ execFileFn = execFile, timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFileFn(
        "nvidia-smi",
        NVIDIA_SMI_ARGS,
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          resolve(parseNvidiaSmi(String(stdout ?? "")));
        },
      );
    } catch {
      resolve(null);
    }
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Coleta amostra de CPU, memória e GPU (opcional).
 */
export async function samplePc({
  intervalMs = 1000,
  cpusFn = os.cpus,
  totalmemFn = os.totalmem,
  freememFn = os.freemem,
  execFileFn = execFile,
  sleepFn = defaultSleep,
  now = Date.now,
  gpuTimeoutMs = 3000,
} = {}) {
  const cpuStart = cpusFn();
  const gpuPromise = readGpu({ execFileFn, timeoutMs: gpuTimeoutMs });

  if (intervalMs > 0) {
    await sleepFn(intervalMs);
  }

  const cpuEnd = cpusFn();
  const gpu = await gpuPromise;

  const totalBytes = Math.max(0, Number(totalmemFn()) || 0);
  const freeBytes = Math.max(0, Number(freememFn()) || 0);
  const usedBytes = Math.max(0, totalBytes - freeBytes);

  return {
    cpu: calcCpuPercent(cpuStart, cpuEnd),
    mem: {
      used_gb: round1(usedBytes / BYTES_PER_GB),
      total_gb: round1(totalBytes / BYTES_PER_GB),
    },
    gpu,
    at: Math.floor(now() / 1000),
  };
}

/**
 * Monta o corpo JSON compacto (<= 256 B) para envio ao aparelho.
 */
export function buildPcPayload(sample) {
  const s = sample && typeof sample === "object" ? sample : {};
  const mem = s.mem && typeof s.mem === "object" ? s.mem : {};
  const g = s.gpu && typeof s.gpu === "object" ? s.gpu : null;

  return {
    cpu: clampInt(s.cpu, 0, 100),
    mem: {
      used_gb: round1(mem.used_gb),
      total_gb: round1(mem.total_gb),
    },
    gpu: g
      ? {
          util: clampInt(g.util, 0, 100),
          mem_used_gb: round1(g.mem_used_gb),
          mem_total_gb: round1(g.mem_total_gb),
          temp_c: clampInt(g.temp_c, -50, 200),
        }
      : null,
    at: Number.isFinite(s.at) ? Math.floor(s.at) : Math.floor(Date.now() / 1000),
  };
}
