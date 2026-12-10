// Comandos de rotina do desk-hub: foco, timer, parar, recado, reuniao, contagem, rotina.

import { loadConfig } from "./config.mjs";
import { requestJson } from "./http.mjs";
import { redactSecrets } from "./redact.mjs";
import { toDeviceText, utf8Bytes } from "./text.mjs";

export const ROUTINE_COMMANDS = new Set([
  "foco",
  "timer",
  "parar",
  "recado",
  "reuniao",
  "contagem",
  "rotina",
]);

export const MIN_MINUTES = 1;
export const MAX_MINUTES = 180;
// Limites do aparelho em bytes UTF-8 (routine_core.h: kNoteCap 40, kLabelCap 16
// com o NUL). Uma letra acentuada conta 2.
export const MAX_NOTE_BYTES = 39;
export const MAX_LABEL_BYTES = 15;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

/**
 * Valida minutos inteiros entre 1 e 180. Devolve { ok, value, error }.
 */
export function parseMinutes(raw) {
  const s = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(s)) {
    return {
      ok: false,
      error: `Minutos inválidos ("${s}"): informe um número inteiro entre ${MIN_MINUTES} e ${MAX_MINUTES}.`,
    };
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n < MIN_MINUTES || n > MAX_MINUTES) {
    return {
      ok: false,
      error: `Minutos fora do intervalo (${n}): use um valor entre ${MIN_MINUTES} e ${MAX_MINUTES}.`,
    };
  }
  return { ok: true, value: n };
}

/**
 * Valida o recado para a tela: mantém acentos do português/espanhol, troca o
 * que tem equivalente (— → -, å → a), recusa emoji e símbolos sem glifo e
 * textos com mais de 39 bytes. Devolve { ok, text, replaced, error }.
 */
export function sanitizeNoteText(raw) {
  const r = toDeviceText(raw);
  if (r.unsupported) {
    return {
      ok: false,
      error:
        "Recado inválido: a tela mostra letras (com os acentos do português e do espanhol), números, pontuação, '°' e '·'; emoji e outros símbolos não aparecem.",
    };
  }
  const bytes = utf8Bytes(r.text);
  if (bytes > MAX_NOTE_BYTES) {
    return {
      ok: false,
      error: `Recado muito longo (${bytes} bytes; letra acentuada conta 2): o máximo é ${MAX_NOTE_BYTES}.`,
    };
  }
  return { ok: true, text: r.text, replaced: r.changed };
}

/** Rótulo de foco, timer ou contagem: adaptado à tela e cortado em 15 bytes. */
export function deviceLabel(raw) {
  return toDeviceText(String(raw ?? "").trim(), { maxBytes: MAX_LABEL_BYTES }).text.trimEnd();
}

/**
 * Converte AAAA-MM-DD ou AAAA-MM-DDTHH:MM (horário local do PC) em epoch (segundos).
 * Devolve { ok, epoch, formatted, error }.
 */
export function parseLocalCountdownEpoch(raw) {
  const s = String(raw ?? "").trim();
  const m = DATE_RE.exec(s);
  if (!m) {
    return {
      ok: false,
      error: `Data inválida ("${s}"): use AAAA-MM-DD ou AAAA-MM-DDTHH:MM.`,
    };
  }

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] !== undefined ? Number(m[4]) : 0;
  const minute = m[5] !== undefined ? Number(m[5]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return {
      ok: false,
      error: `Data/hora inválida ("${s}").`,
    };
  }

  const dt = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month - 1 ||
    dt.getDate() !== day ||
    dt.getHours() !== hour ||
    dt.getMinutes() !== minute
  ) {
    return {
      ok: false,
      error: `Data inexistente no calendário ("${s}").`,
    };
  }

  const pad = (n) => String(n).padStart(2, "0");
  const formatted = `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`;
  return {
    ok: true,
    epoch: Math.floor(dt.getTime() / 1000),
    formatted,
  };
}

export function formatRemaining(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, "0")}m ${String(rem).padStart(2, "0")}s`;
  }
  return `${m}m ${String(rem).padStart(2, "0")}s`;
}

function parseFocoArgs(args) {
  let cycle = true;
  const positional = [];
  for (const a of args) {
    if (a === "--sem-ciclo") {
      cycle = false;
    } else if (a.startsWith("-")) {
      return { ok: false, error: `Opção desconhecida para foco: ${a}` };
    } else {
      positional.push(a);
    }
  }
  if (positional.length > 2) {
    return {
      ok: false,
      error: "Uso: desk-hub foco [min=25] [rótulo] [--sem-ciclo]",
    };
  }

  let minutes = 25;
  if (positional.length >= 1) {
    const parsedMin = parseMinutes(positional[0]);
    if (!parsedMin.ok) return parsedMin;
    minutes = parsedMin.value;
  }
  const label = deviceLabel(positional[1] ?? "");
  return { ok: true, minutes, label, cycle };
}

function parseTimerArgs(args) {
  for (const a of args) {
    if (a.startsWith("-")) {
      return { ok: false, error: `Opção desconhecida para timer: ${a}` };
    }
  }
  if (args.length < 1 || args.length > 2) {
    return { ok: false, error: "Uso: desk-hub timer <min> [rótulo]" };
  }
  const parsedMin = parseMinutes(args[0]);
  if (!parsedMin.ok) return parsedMin;
  return { ok: true, minutes: parsedMin.value, label: deviceLabel(args[1] ?? "") };
}

function parseRecadoArgs(args) {
  if (args.length === 0) {
    return { ok: false, error: 'Uso: desk-hub recado "<texto>" | off' };
  }
  if (args.length === 1 && args[0] === "off") {
    return { ok: true, off: true, text: "", replaced: false };
  }
  const raw = args.join(" ");
  if (!raw) {
    return { ok: false, error: 'Informe o texto do recado ou "off".' };
  }
  const sanitized = sanitizeNoteText(raw);
  if (!sanitized.ok) return sanitized;
  return {
    ok: true,
    off: false,
    text: sanitized.text,
    replaced: sanitized.replaced,
  };
}

function parseReuniaoArgs(args) {
  if (args.length !== 1 || (args[0] !== "on" && args[0] !== "off")) {
    return { ok: false, error: "Uso: desk-hub reuniao on|off" };
  }
  return { ok: true, on: args[0] === "on" };
}

function parseContagemArgs(args) {
  if (args.length === 1 && args[0] === "off") {
    return { ok: true, off: true, label: "", at: 0 };
  }
  if (args.length !== 2) {
    return {
      ok: false,
      error: 'Uso: desk-hub contagem "<rótulo>" <AAAA-MM-DD[THH:MM]> | off',
    };
  }
  const label = deviceLabel(args[0]);
  if (!label) {
    return { ok: false, error: "Informe um rótulo para a contagem." };
  }
  const parsedDate = parseLocalCountdownEpoch(args[1]);
  if (!parsedDate.ok) return parsedDate;
  return {
    ok: true,
    off: false,
    label,
    at: parsedDate.epoch,
    formatted: parsedDate.formatted,
  };
}

async function callDevice(cfg, endpoint, { method = "POST", body, timeoutMs = 3000 } = {}, stderr) {
  const secrets = cfg.token ? [cfg.token] : [];
  let res;
  try {
    res = await requestJson(`${cfg.url}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
      },
      body,
      timeoutMs,
    });
  } catch (err) {
    const safeErr = redactSecrets(err?.message || String(err), secrets);
    stderr.write(`Erro ao comunicar com o aparelho (${cfg.url}): ${safeErr}\n`);
    return null;
  }

  if (res.status === 401 || res.status === 403) {
    stderr.write(
      `Acesso negado pelo aparelho (HTTP ${res.status}). Confira o pareamento com \`desk-hub pair\`.\n`,
    );
    return null;
  }

  if (res.status < 200 || res.status >= 300) {
    const detail = res.json?.error || res.text || "";
    const safeDetail = redactSecrets(detail, secrets);
    stderr.write(
      `Aparelho respondeu HTTP ${res.status}${safeDetail ? `: ${safeDetail}` : ""}.\n`,
    );
    return null;
  }

  return res;
}

function formatRoutineSummary(data) {
  const mode = data?.mode || "off";
  let modeLine;
  if (mode === "off") {
    modeLine = "desligado";
  } else {
    const parts = [formatRemaining(data?.remaining_s)];
    if (data?.label) parts.push(`"${data.label}"`);
    if (mode === "focus" || mode === "break") {
      parts.push(data?.cycle ? `ciclo ${data?.round ?? 0}/4` : "sem ciclo");
    }
    modeLine = `${mode} (${parts.join(", ")})`;
  }

  const noteLine = data?.note ? `"${data.note}"` : "(nenhum)";
  const meetingLine = data?.meeting ? "ligada" : "desligada";

  let countdownLine = "(nenhuma)";
  const cd = data?.countdown;
  if (cd && Number(cd.at) > 0) {
    const lbl = cd.label || "(sem rótulo)";
    const days = Number(cd.days_left);
    let when = "";
    if (Number.isFinite(days) && days >= 0) {
      if (days === 0) when = "hoje";
      else if (days === 1) when = "amanhã";
      else when = `faltam ${days} dias`;
    } else {
      when = new Date(Number(cd.at) * 1000).toLocaleString();
    }
    countdownLine = `${lbl} (${when})`;
  }

  return [
    `Modo:     ${modeLine}`,
    `Recado:   ${noteLine}`,
    `Reunião:  ${meetingLine}`,
    `Contagem: ${countdownLine}`,
    "",
  ].join("\n");
}

/**
 * Executa um dos comandos de rotina (`foco`, `timer`, `parar`, `recado`, `reuniao`, `contagem`, `rotina`).
 * Códigos de saída: 0 sucesso, 2 argumento inválido, 1 aparelho não configurado/inacessível/401.
 */
export async function runRoutineCommand(
  cmd,
  args = [],
  {
    stdout = process.stdout,
    stderr = process.stderr,
    configDir,
    homeDir,
    env = process.env,
    platform = process.platform,
    timeoutMs = 3000,
  } = {},
) {
  let parsed;
  if (cmd === "foco") {
    parsed = parseFocoArgs(args);
  } else if (cmd === "timer") {
    parsed = parseTimerArgs(args);
  } else if (cmd === "parar") {
    parsed =
      args.length === 0
        ? { ok: true }
        : { ok: false, error: "Uso: desk-hub parar" };
  } else if (cmd === "recado") {
    parsed = parseRecadoArgs(args);
  } else if (cmd === "reuniao") {
    parsed = parseReuniaoArgs(args);
  } else if (cmd === "contagem") {
    parsed = parseContagemArgs(args);
  } else if (cmd === "rotina") {
    parsed =
      args.length === 0
        ? { ok: true }
        : { ok: false, error: "Uso: desk-hub rotina" };
  } else {
    stderr.write(`Comando de rotina desconhecido: ${cmd}\n`);
    return 2;
  }

  if (!parsed.ok) {
    stderr.write(`${parsed.error}\n`);
    return 2;
  }

  const cfg = loadConfig({ configDir, homeDir }, env, platform);
  if (!cfg.url) {
    stderr.write("Aparelho não configurado (rode `desk-hub pair`).\n");
    return 1;
  }
  if (!cfg.token) {
    stderr.write("Token do aparelho não configurado (rode `desk-hub pair`).\n");
    return 1;
  }

  if (cmd === "foco") {
    const res = await callDevice(
      cfg,
      "/api/desk/routine",
      {
        method: "POST",
        body: {
          mode: "focus",
          minutes: parsed.minutes,
          label: parsed.label,
          cycle: parsed.cycle,
        },
        timeoutMs,
      },
      stderr,
    );
    if (!res) return 1;
    const extra = [
      parsed.label ? `"${parsed.label}"` : null,
      parsed.cycle ? "com ciclo" : "sem ciclo",
    ]
      .filter(Boolean)
      .join(", ");
    stdout.write(`Foco iniciado: ${parsed.minutes} min (${extra}).\n`);
    return 0;
  }

  if (cmd === "timer") {
    const res = await callDevice(
      cfg,
      "/api/desk/routine",
      {
        method: "POST",
        body: {
          mode: "timer",
          minutes: parsed.minutes,
          label: parsed.label,
        },
        timeoutMs,
      },
      stderr,
    );
    if (!res) return 1;
    stdout.write(
      `Timer iniciado: ${parsed.minutes} min${parsed.label ? ` ("${parsed.label}")` : ""}.\n`,
    );
    return 0;
  }

  if (cmd === "parar") {
    const res = await callDevice(
      cfg,
      "/api/desk/routine",
      {
        method: "POST",
        body: { mode: "off" },
        timeoutMs,
      },
      stderr,
    );
    if (!res) return 1;
    stdout.write("Rotina parada.\n");
    return 0;
  }

  if (cmd === "recado") {
    if (parsed.replaced) {
      stderr.write(`Aviso: caracteres trocados para a tela ("${parsed.text}").\n`);
    }
    const res = await callDevice(
      cfg,
      "/api/desk/note",
      {
        method: "POST",
        body: { text: parsed.text },
        timeoutMs,
      },
      stderr,
    );
    if (!res) return 1;
    if (parsed.off) {
      stdout.write("Recado removido.\n");
    } else {
      stdout.write(`Recado definido: "${parsed.text}".\n`);
    }
    return 0;
  }

  if (cmd === "reuniao") {
    const res = await callDevice(
      cfg,
      "/api/desk/meeting",
      {
        method: "POST",
        body: { on: parsed.on },
        timeoutMs,
      },
      stderr,
    );
    if (!res) return 1;
    stdout.write(`Modo reunião ${parsed.on ? "ligado" : "desligado"}.\n`);
    return 0;
  }

  if (cmd === "contagem") {
    const res = await callDevice(
      cfg,
      "/api/desk/countdown",
      {
        method: "POST",
        body: { label: parsed.label, at: parsed.at },
        timeoutMs,
      },
      stderr,
    );
    if (!res) return 1;
    if (parsed.off) {
      stdout.write("Contagem removida.\n");
    } else {
      stdout.write(
        `Contagem definida: "${parsed.label}" para ${parsed.formatted}.\n`,
      );
    }
    return 0;
  }

  // cmd === "rotina"
  const res = await callDevice(
    cfg,
    "/api/desk/routine",
    {
      method: "GET",
      timeoutMs,
    },
    stderr,
  );
  if (!res) return 1;
  stdout.write(formatRoutineSummary(res.json || {}));
  return 0;
}
