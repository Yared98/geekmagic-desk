// Limites do Claude Code (fase 3 do Hub).
// Tempos em epoch de SEGUNDOS. Tudo puro, exceto runClaudeUsage, que recebe
// `exec` injetado (nos testes é falso; no Hub, um execFile sem shell).

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DAY_MS = 86_400_000;

const nowS = () => Math.floor(Date.now() / 1000);

// Partes da data/hora de um instante (ms) no fuso IANA dado.
function tzParts(ms, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const p = {};
  for (const { type, value } of dtf.formatToParts(new Date(ms))) p[type] = value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second),
  };
}

// Deslocamento do fuso (ms) em relação ao UTC naquele instante.
function tzOffsetMs(ms, tz) {
  const p = tzParts(ms, tz);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

// Hora de parede no fuso -> epoch em ms (duas passadas: cruza a troca de horário).
function wallToMs(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off1 = tzOffsetMs(guess, tz);
  let t = guess - off1;
  const off2 = tzOffsetMs(t, tz);
  if (off2 !== off1) t = guess - off2;
  return t;
}

// "1am", "1:30pm", "12am" -> { h (0-23), mi } ou null.
function parseClock(hh, mm, ap) {
  const h12 = Number(hh);
  const mi = mm === undefined ? 0 : Number(mm);
  if (!Number.isInteger(h12) || h12 < 1 || h12 > 12 || mi < 0 || mi > 59) return null;
  const h = (h12 % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
  return { h, mi };
}

// Texto do reset ("Dec 4, 1am", "Jan 2, 1:30pm", "1am") -> epoch (s) ou null.
// Sem ano: a próxima ocorrência a partir de now - 1 dia. Sem data: hoje, se
// ainda não passou; senão amanhã.
export function parseResetTime(text, tz, now = nowS()) {
  const m = String(text)
    .trim()
    .match(/^(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!m) return null;
  const clock = parseClock(m[4], m[5], m[6]);
  if (!clock) return null;
  const nowMs = now * 1000;
  let ms;
  if (m[1]) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    const d = Number(m[2]);
    if (!mo || d < 1 || d > 31) return null;
    if (m[3]) {
      ms = wallToMs(Number(m[3]), mo, d, clock.h, clock.mi, tz);
    } else {
      const base = tzParts(nowMs - DAY_MS, tz).year;
      ms = null;
      for (let y = base; y <= base + 2 && ms === null; y++) {
        const c = wallToMs(y, mo, d, clock.h, clock.mi, tz);
        if (c >= nowMs - DAY_MS) ms = c;
      }
      if (ms === null) return null;
    }
  } else {
    const today = tzParts(nowMs, tz);
    ms = wallToMs(today.year, today.month, today.day, clock.h, clock.mi, tz);
    if (ms < nowMs) {
      const nx = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
      ms = wallToMs(nx.getUTCFullYear(), nx.getUTCMonth() + 1, nx.getUTCDate(), clock.h, clock.mi, tz);
    }
  }
  return Math.floor(ms / 1000);
}

const SESSION_RE = /Current session:\s*(\d{1,3})\s*%\s*used[^\n]*?resets\s+([^\n(]+?)\s*\(([^)\n]+)\)/i;
const WEEK_RE = /Current week \(all models\):\s*(\d{1,3})\s*%\s*used[^\n]*?resets\s+([^\n(]+?)\s*\(([^)\n]+)\)/i;

function windowFrom(re, text, now) {
  const m = text.match(re);
  if (!m) return null;
  const pct = Number(m[1]);
  if (!Number.isFinite(pct) || pct > 100) return null;
  let resets_at = null;
  try {
    resets_at = parseResetTime(m[2], m[3].trim(), now);
  } catch {
    resets_at = null; // fuso inválido, por exemplo
  }
  return { used_pct: pct, resets_at };
}

function detectPlan(text) {
  if (/using your subscription/i.test(text)) return 'subscription';
  if (/\bAPI key\b/i.test(text)) return 'api';
  return null;
}

// Texto da saída de `claude -p "/usage"`. Nunca lança: texto estranho -> nulls.
export function parseClaudeUsage(text, now = nowS()) {
  const empty = { five_hour: null, seven_day: null, plan: null };
  try {
    if (typeof text !== 'string' || !text) return empty;
    return {
      five_hour: windowFrom(SESSION_RE, text, now),
      seven_day: windowFrom(WEEK_RE, text, now),
      plan: detectPlan(text),
    };
  } catch {
    return empty;
  }
}

function parseIsoS(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.floor(v) : null;
  if (typeof v !== 'string') return null;
  // Date.parse não aceita frações com mais de 3 dígitos (a status line grava 7).
  const ms = Date.parse(v.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function statusWindow(w) {
  if (!w || typeof w !== 'object') return null;
  const pct = typeof w.used_percentage === 'number' && Number.isFinite(w.used_percentage) ? w.used_percentage : null;
  let resets = null;
  if (typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)) {
    resets = w.resets_at > 1e12 ? Math.floor(w.resets_at / 1000) : Math.floor(w.resets_at);
  }
  if (pct === null && resets === null) return null;
  return { used_pct: pct, resets_at: resets };
}

// Arquivo que a status line grava (five_hour no topo) ou o JSON cru da status
// line (rate_limits.five_hour). Mesmo formato de saída + captured_at.
export function parseStatusline(obj) {
  const empty = { five_hour: null, seven_day: null, captured_at: null };
  try {
    if (!obj || typeof obj !== 'object') return empty;
    const rl = obj.rate_limits && typeof obj.rate_limits === 'object' ? obj.rate_limits : obj;
    return {
      five_hour: statusWindow(rl.five_hour),
      seven_day: statusWindow(rl.seven_day),
      captured_at: parseIsoS(obj.captured_at),
    };
  } catch {
    return empty;
  }
}

// Roda `claude -p "/usage" --output-format json` sem shell e recusa a resposta
// se ela chamou o modelo (num_turns > 0) ou cobrou algo (total_cost_usd > 0).
// Devolve { usage, reason }: usage é null quando recusada ou falhou.
export async function runClaudeUsage({ exec, now = nowS() } = {}) {
  let raw;
  try {
    raw = await exec('claude', ['-p', '/usage', '--output-format', 'json']);
  } catch (e) {
    return { usage: null, reason: `exec falhou: ${e && e.message}` };
  }
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { usage: null, reason: 'JSON inválido' };
  }
  if (!obj || typeof obj !== 'object') return { usage: null, reason: 'resposta vazia' };
  if (Number(obj.num_turns) > 0) return { usage: null, reason: 'num_turns > 0: o modelo foi chamado' };
  if (Number(obj.total_cost_usd) > 0) return { usage: null, reason: 'total_cost_usd > 0: houve custo' };
  return { usage: parseClaudeUsage(typeof obj.result === 'string' ? obj.result : '', now), reason: null };
}
