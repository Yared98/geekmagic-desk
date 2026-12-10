// Comandos CLI `pc` e `agenda` para inspecionar os coletores da fase 6.

import { loadConfig } from "../config.mjs";
import { redactSecrets } from "../redact.mjs";
import {
  buildAgendaPayload,
  fetchIcs,
  nextEvent,
  parseIcs,
} from "./ics.mjs";
import { buildPcPayload, samplePc } from "./pc.mjs";

function formatDurationS(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${h} h ${remMin} min` : `${h} h`;
}

function formatClock(epochS) {
  const d = new Date(epochS * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export async function runPc(
  args = [],
  {
    stdout = process.stdout,
    intervalMs,
    cpusFn,
    totalmemFn,
    freememFn,
    execFileFn,
    sleepFn,
    now,
    gpuTimeoutMs,
  } = {},
) {
  const jsonMode = args.includes("--json");
  const sample = await samplePc({
    intervalMs,
    cpusFn,
    totalmemFn,
    freememFn,
    execFileFn,
    sleepFn,
    now,
    gpuTimeoutMs,
  });
  const payload = buildPcPayload(sample);

  if (jsonMode) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  stdout.write(`CPU: ${payload.cpu}%\n`);
  stdout.write(
    `Memória: ${payload.mem.used_gb} / ${payload.mem.total_gb} GB\n`,
  );
  if (payload.gpu) {
    stdout.write(
      `GPU: ${payload.gpu.util}% | ${payload.gpu.mem_used_gb} / ${payload.gpu.mem_total_gb} GB | ${payload.gpu.temp_c}°C\n`,
    );
  } else {
    stdout.write("GPU: indisponível\n");
  }
  return 0;
}

export async function runAgenda(
  args = [],
  {
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
    fetchFn,
    timeoutMs,
    ttlMs,
    cache,
    now = Date.now,
  } = {},
) {
  const jsonMode = args.includes("--json");
  const cfg = loadConfig({ configDir, homeDir }, env, platform);

  if (!cfg.icsUrl) {
    stderr.write(
      `URL da agenda não configurada. Adicione "ics_url" no arquivo ${cfg.configPath}, por exemplo:\n  "ics_url": "https://exemplo.com/agenda.ics"\n`,
    );
    return 1;
  }

  let icsText;
  try {
    icsText = await fetchIcs(cfg.icsUrl, {
      fetchFn,
      timeoutMs,
      ttlMs,
      cache,
      now,
    });
  } catch (err) {
    const safeMsg = redactSecrets(err?.message || String(err), [cfg.icsUrl]);
    stderr.write(`${safeMsg}\n`);
    return 1;
  }

  const nowMs = now();
  const events = parseIcs(icsText);
  const ev = nextEvent(events, nowMs);
  const payload = buildAgendaPayload(ev, nowMs);

  if (jsonMode) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  if (!payload) {
    stdout.write("Nenhum evento em andamento ou nas próximas 24 h.\n");
    return 0;
  }

  const statusText = payload.ongoing
    ? "em andamento"
    : `em ${formatDurationS(payload.in_s)}`;
  stdout.write(
    `${payload.title} (${statusText}, ${formatClock(payload.start)}-${formatClock(payload.end)})\n`,
  );
  return 0;
}
