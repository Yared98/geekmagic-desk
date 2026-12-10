// Parser de agenda (.ics / RFC 5545) e seletor do próximo evento nas próximas 24 h.

import { redactSecrets } from "../redact.mjs";
import { toDeviceText } from "../text.mjs";

export const ICS_FETCH_TIMEOUT_MS = 10_000;
export const ICS_CACHE_TTL_MS = 15 * 60 * 1000;
export const AGENDA_LOOKAHEAD_S = 24 * 60 * 60;
export const AGENDA_TITLE_MAX = 28;
export const AGENDA_TITLE_MAX_BYTES = 40;

const WEEKDAY_MAP = Object.freeze({
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
});

const formatterCache = new Map();

function getZonedFormatter(tzid) {
  let fmt = formatterCache.get(tzid);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(tzid, fmt);
  }
  return fmt;
}

function zonedToEpochS(wall, tzid) {
  let fmt;
  try {
    fmt = getZonedFormatter(tzid);
  } catch {
    return Math.floor(
      new Date(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
      ).getTime() / 1000,
    );
  }

  const guessUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
  let utcMs = guessUtc;

  for (let i = 0; i < 2; i++) {
    const parts = fmt.formatToParts(new Date(utcMs));
    const map = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    const asUtc = Date.UTC(
      map.year,
      map.month - 1,
      map.day,
      map.hour,
      map.minute,
      map.second,
    );
    const diff = asUtc - guessUtc;
    utcMs -= diff;
    if (diff === 0) break;
  }

  return Math.floor(utcMs / 1000);
}

function wallToEpochS(wall, info) {
  if (info.kind === "utc") {
    return Math.floor(
      Date.UTC(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
      ) / 1000,
    );
  }
  if (info.kind === "tzid" && info.tzid) {
    return zonedToEpochS(wall, info.tzid);
  }
  return Math.floor(
    new Date(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
      wall.second,
    ).getTime() / 1000,
  );
}

function parseIcsDateTime(rawValue, params = {}) {
  const value = String(rawValue ?? "").trim();
  if (!value) return null;

  if (
    String(params.VALUE ?? "").toUpperCase() === "DATE" ||
    /^\d{8}$/.test(value)
  ) {
    const m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;
    return {
      isDateOnly: true,
      wall: {
        year: Number(m[1]),
        month: Number(m[2]),
        day: Number(m[3]),
        hour: 0,
        minute: 0,
        second: 0,
      },
    };
  }

  const m = value.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i,
  );
  if (!m) return null;

  const wall = {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6]),
  };
  const isUtc = Boolean(m[7]);
  const tzid = !isUtc && params.TZID ? String(params.TZID).trim() : "";
  const kind = isUtc ? "utc" : tzid ? "tzid" : "floating";
  const info = { isDateOnly: false, kind, tzid, wall };
  info.epochS = wallToEpochS(wall, info);
  return info;
}

function parsePropertyLine(line) {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ":" && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx === -1) return null;

  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segments = left.split(";");
  const name = segments[0].trim().toUpperCase();
  const params = {};

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const eq = seg.indexOf("=");
    if (eq === -1) continue;
    const k = seg.slice(0, eq).trim().toUpperCase();
    let v = seg.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      v = v.slice(1, -1);
    }
    params[k] = v;
  }

  return { name, params, value };
}

function unescapeIcsText(value) {
  return String(value ?? "")
    .replace(/\\n/gi, " ")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRRule(value) {
  const parts = String(value ?? "")
    .trim()
    .split(";")
    .filter(Boolean);
  const raw = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    raw[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
  }

  const freq = (raw.FREQ || "").toUpperCase();
  if (freq !== "DAILY" && freq !== "WEEKLY") return null;

  const intervalNum = raw.INTERVAL ? Number(raw.INTERVAL) : 1;
  const interval =
    Number.isInteger(intervalNum) && intervalNum >= 1 ? intervalNum : 1;

  let count = null;
  if (raw.COUNT !== undefined) {
    const c = Number(raw.COUNT);
    if (Number.isInteger(c) && c >= 1) count = c;
  }

  let untilS = null;
  if (raw.UNTIL) {
    const parsed = parseIcsDateTime(raw.UNTIL);
    if (parsed) {
      if (parsed.isDateOnly) {
        untilS = Math.floor(
          Date.UTC(
            parsed.wall.year,
            parsed.wall.month - 1,
            parsed.wall.day,
            23,
            59,
            59,
          ) / 1000,
        );
      } else {
        untilS = parsed.epochS;
      }
    }
  }

  let byday = null;
  if (raw.BYDAY) {
    const days = new Set();
    for (const token of raw.BYDAY.split(",")) {
      const m = token.trim().toUpperCase().match(/(?:[+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
      if (m && WEEKDAY_MAP[m[1]] !== undefined) {
        days.add(WEEKDAY_MAP[m[1]]);
      }
    }
    if (days.size > 0) byday = [...days];
  }

  return { freq, interval, count, untilS, byday };
}

/**
 * Faz o parse de um texto `.ics` (RFC 5545), retornando lista de VEVENTs válidos.
 * Ignora `STATUS:CANCELLED` e eventos de dia inteiro (`VALUE=DATE`).
 */
export function parseIcs(text) {
  const unfolded = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n[ \t]/g, "");

  const lines = unfolded.split("\n");
  const events = [];
  let current = null;
  let nestedDepth = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.toUpperCase() === "BEGIN:VEVENT") {
      current = {
        summary: "",
        dtstart: null,
        dtend: null,
        status: "",
        rrule: null,
        exdates: new Set(),
      };
      nestedDepth = 0;
      continue;
    }

    if (trimmed.toUpperCase() === "END:VEVENT") {
      if (current) {
        const cancelled = current.status.toUpperCase() === "CANCELLED";
        if (!cancelled && current.dtstart && !current.dtstart.isDateOnly) {
          const start = current.dtstart.epochS;
          let end = start;
          if (current.dtend && !current.dtend.isDateOnly) {
            end = Math.max(start, current.dtend.epochS);
          }
          events.push({
            title: current.summary || "(Sem título)",
            start,
            end,
            rrule: current.rrule,
            exdates: current.exdates.size > 0 ? current.exdates : undefined,
            startInfo: current.dtstart,
          });
        }
      }
      current = null;
      nestedDepth = 0;
      continue;
    }

    if (!current) continue;

    if (/^BEGIN:/i.test(trimmed)) {
      nestedDepth++;
      continue;
    }
    if (/^END:/i.test(trimmed)) {
      if (nestedDepth > 0) nestedDepth--;
      continue;
    }
    if (nestedDepth > 0) continue;

    const prop = parsePropertyLine(line);
    if (!prop) continue;

    switch (prop.name) {
      case "SUMMARY":
        current.summary = unescapeIcsText(prop.value);
        break;
      case "STATUS":
        current.status = prop.value.trim();
        break;
      case "DTSTART":
        current.dtstart = parseIcsDateTime(prop.value, prop.params);
        break;
      case "DTEND":
        current.dtend = parseIcsDateTime(prop.value, prop.params);
        break;
      case "RRULE":
        current.rrule = parseRRule(prop.value);
        break;
      case "EXDATE":
        for (const item of prop.value.split(",")) {
          const parsed = parseIcsDateTime(item, prop.params);
          if (parsed && !parsed.isDateOnly) {
            current.exdates.add(parsed.epochS);
          }
        }
        break;
      default:
        break;
    }
  }

  return events;
}

function addDaysWall(wall, days) {
  const d = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: wall.hour,
    minute: wall.minute,
    second: wall.second,
  };
}

function getDayOfWeek(wall) {
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay();
}

function expandOccurrences(ev, minStartS, maxStartS) {
  if (!ev.rrule || !ev.startInfo) {
    if (ev.exdates?.has(ev.start)) return [];
    return [{ title: ev.title, start: ev.start, end: ev.end }];
  }

  const { freq, interval, count, untilS, byday } = ev.rrule;
  const durS = Math.max(0, ev.end - ev.start);
  const startInfo = ev.startInfo;
  const startWall = startInfo.wall;
  const out = [];
  const MAX_STEPS = 100_000;

  if (freq === "DAILY") {
    const bydaySet = byday ? new Set(byday) : null;
    let dayOffset = 0;
    if (count == null && minStartS > ev.start + 86400 * 7) {
      const approxDays = Math.floor((minStartS - ev.start) / 86400);
      dayOffset = Math.max(0, Math.floor(approxDays / interval) * interval - interval);
    }

    let generated = 0;
    for (let step = 0; step < MAX_STEPS; step++, dayOffset += interval) {
      const candWall = addDaysWall(startWall, dayOffset);
      if (bydaySet && !bydaySet.has(getDayOfWeek(candWall))) {
        continue;
      }
      const candStartS = wallToEpochS(candWall, startInfo);
      if (candStartS < ev.start) continue;
      if (untilS !== null && candStartS > untilS) break;
      generated++;
      if (count !== null && generated > count) break;
      if (candStartS > maxStartS) break;

      if (candStartS >= minStartS && !ev.exdates?.has(candStartS)) {
        out.push({ title: ev.title, start: candStartS, end: candStartS + durS });
      }
    }
    return out;
  }

  if (freq === "WEEKLY") {
    const startDow = getDayOfWeek(startWall);
    const bydaySet = new Set(byday && byday.length > 0 ? byday : [startDow]);
    const sinceMon = (startDow + 6) % 7;
    const week0Mon = addDaysWall(startWall, -sinceMon);

    let weekIndex = 0;
    if (count == null && minStartS > ev.start + 86400 * 14) {
      const approxWeeks = Math.floor((minStartS - ev.start) / (7 * 86400));
      weekIndex = Math.max(0, Math.floor(approxWeeks / interval) * interval - interval);
    }

    let generated = 0;
    let done = false;
    for (let step = 0; step < MAX_STEPS && !done; step++, weekIndex += interval) {
      for (let d = 0; d < 7; d++) {
        const candWall = addDaysWall(week0Mon, weekIndex * 7 + d);
        if (!bydaySet.has(getDayOfWeek(candWall))) continue;
        const candStartS = wallToEpochS(candWall, startInfo);
        if (candStartS < ev.start) continue;
        if (untilS !== null && candStartS > untilS) {
          done = true;
          break;
        }
        generated++;
        if (count !== null && generated > count) {
          done = true;
          break;
        }
        if (candStartS > maxStartS) {
          done = true;
          break;
        }
        if (candStartS >= minStartS && !ev.exdates?.has(candStartS)) {
          out.push({ title: ev.title, start: candStartS, end: candStartS + durS });
        }
      }
    }
    return out;
  }

  return [];
}

function toEpochS(now) {
  if (now == null) return Math.floor(Date.now() / 1000);
  const n = Number(now);
  if (!Number.isFinite(n)) return Math.floor(Date.now() / 1000);
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

/**
 * Seleciona o evento em andamento ou o próximo nas próximas 24 h.
 */
export function nextEvent(events, now = Date.now()) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const nowS = toEpochS(now);
  const horizonS = nowS + AGENDA_LOOKAHEAD_S;

  let bestOngoing = null;
  let bestUpcoming = null;

  for (const ev of events) {
    if (!ev || !Number.isFinite(ev.start) || !Number.isFinite(ev.end)) continue;
    const durS = Math.max(0, ev.end - ev.start);
    const instances = expandOccurrences(ev, nowS - durS, horizonS);

    for (const inst of instances) {
      const ongoing =
        inst.end > inst.start
          ? inst.start <= nowS && nowS < inst.end
          : inst.start === nowS;

      if (ongoing) {
        if (
          !bestOngoing ||
          inst.start < bestOngoing.start ||
          (inst.start === bestOngoing.start && inst.end < bestOngoing.end)
        ) {
          bestOngoing = {
            title: inst.title,
            start: inst.start,
            end: inst.end,
            ongoing: true,
          };
        }
      } else if (inst.start > nowS && inst.start <= horizonS) {
        if (
          !bestUpcoming ||
          inst.start < bestUpcoming.start ||
          (inst.start === bestUpcoming.start && inst.end < bestUpcoming.end)
        ) {
          bestUpcoming = {
            title: inst.title,
            start: inst.start,
            end: inst.end,
            ongoing: false,
          };
        }
      }
    }
  }

  return bestOngoing || bestUpcoming || null;
}

/**
 * Título para a tela: acentos do português/espanhol mantidos, o resto adaptado
 * (text.mjs) ou removido, espaços juntados, até `maxLen` caracteres e
 * AGENDA_TITLE_MAX_BYTES bytes (o aparelho guarda 40).
 */
export function toDeviceTitle(title, maxLen = AGENDA_TITLE_MAX) {
  const s = toDeviceText(title, { unknown: "" }).text.replace(/\s+/g, " ").trim();
  const cut = [...s].slice(0, maxLen).join("");
  return toDeviceText(cut, { maxBytes: AGENDA_TITLE_MAX_BYTES }).text.trimEnd();
}

/**
 * Monta o payload JSON para o aparelho.
 */
export function buildAgendaPayload(ev, now = Date.now()) {
  if (!ev) return null;
  const nowS = toEpochS(now);
  const ongoing = Boolean(ev.ongoing);
  return {
    title: toDeviceTitle(ev.title, AGENDA_TITLE_MAX),
    start: Math.floor(ev.start),
    end: Math.floor(ev.end),
    ongoing,
    in_s: ongoing ? 0 : Math.max(0, Math.floor(ev.start - nowS)),
    at: nowS,
  };
}

const defaultCache = { url: "", fetchedAt: 0, text: "" };

export function resetIcsCache(cache = defaultCache) {
  cache.url = "";
  cache.fetchedAt = 0;
  cache.text = "";
}

/**
 * Busca o arquivo `.ics` com timeout de 10 s e cache em memória de 15 min.
 * Nunca expõe a URL em mensagens de erro.
 */
export async function fetchIcs(
  url,
  {
    fetchFn = fetch,
    timeoutMs = ICS_FETCH_TIMEOUT_MS,
    ttlMs = ICS_CACHE_TTL_MS,
    cache = defaultCache,
    now = Date.now,
  } = {},
) {
  const targetUrl = String(url ?? "").trim();
  if (!targetUrl) {
    throw new Error("URL da agenda não configurada.");
  }

  const nowMs = now();
  if (
    cache.url === targetUrl &&
    cache.text &&
    nowMs - cache.fetchedAt < ttlMs
  ) {
    return cache.text;
  }

  let res;
  try {
    res = await fetchFn(targetUrl, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const safeMsg = redactSecrets(err?.message || "erro de rede", [targetUrl]);
    throw new Error(`Falha ao buscar agenda: ${safeMsg}`);
  }

  if (!res.ok) {
    throw new Error(`Falha ao buscar agenda (HTTP ${res.status}).`);
  }

  const text = await res.text();
  cache.url = targetUrl;
  cache.fetchedAt = nowMs;
  cache.text = text;
  return text;
}
