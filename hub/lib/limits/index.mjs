// Escolha da fonte mais nova e controle de consultas dos limites (fase 3).
// Tempos em epoch de segundos; relógio injetado (clock()) para teste.

const WINDOWS = ['five_hour', 'seven_day'];
const nowS = () => Math.floor(Date.now() / 1000);

function pickWindow(sources, key) {
  let best = null;
  let bestAt = -Infinity;
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    const w = s[key];
    if (!w || typeof w !== 'object') continue;
    if (w.used_pct == null && w.resets_at == null) continue;
    const at = Number.isFinite(s.captured_at) ? s.captured_at : -Infinity;
    if (best === null || at > bestAt) {
      best = { used_pct: w.used_pct ?? null, resets_at: w.resets_at ?? null, captured_at: Number.isFinite(s.captured_at) ? s.captured_at : null, source: s.source ?? null };
      bestAt = at;
    }
  }
  return best;
}

// sources: [{ captured_at, five_hour, seven_day, source? }]. Para cada janela,
// ganha a fonte mais nova que tenha essa janela (empate: a primeira da lista).
export function pickFreshest(sources) {
  const list = Array.isArray(sources) ? sources : [];
  const out = {};
  for (const key of WINDOWS) out[key] = pickWindow(list, key);
  return out;
}

// Idade, em segundos, de uma captura. null se não há captured_at.
export function ageS(now = nowS(), capturedAt) {
  if (!Number.isFinite(capturedAt)) return null;
  return Math.max(0, Math.floor(now - capturedAt));
}

// Só consulta se houve atividade desde a última consulta e se passou
// minIntervalS desde ela. intervalS é o período que o chamador deve usar para
// agendar tick() (nextCheckInS diz quanto falta).
export class Poller {
  constructor({ clock = nowS, run, minIntervalS = 300, intervalS = 600 } = {}) {
    if (typeof run !== 'function') throw new TypeError('Poller precisa de run()');
    this.clock = clock;
    this.run = run;
    this.minIntervalS = minIntervalS;
    this.intervalS = intervalS;
    this.pending = false;
    this.lastRunAt = null;
    this.last = null;
    this.lastError = null;
  }

  markActivity() {
    this.pending = true;
  }

  async tick(now = this.clock()) {
    if (!this.pending) return { ran: false, reason: 'sem atividade' };
    if (this.lastRunAt !== null && now - this.lastRunAt < this.minIntervalS) {
      return { ran: false, reason: 'intervalo mínimo' };
    }
    this.pending = false;
    this.lastRunAt = now;
    try {
      this.last = await this.run();
      this.lastError = null;
    } catch (e) {
      this.lastError = (e && e.message) || String(e);
    }
    return { ran: true, result: this.last, error: this.lastError };
  }

  nextCheckInS(now = this.clock()) {
    if (this.lastRunAt === null) return 0;
    return Math.max(0, this.intervalS - (now - this.lastRunAt));
  }
}
