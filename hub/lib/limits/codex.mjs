// Limites do Codex, lidos dos logs de sessão em ~/.codex/sessions/ (fase 3).
// Evento alvo (uma linha JSON):
//   {"timestamp":"…","type":"event_msg","payload":{"type":"token_count",
//     "rate_limits":{"primary":{used_percent, window_minutes, resets_at | resets_in_seconds},
//                    "secondary":{…}}}}
// primary com janela <= 360 min = cinco horas; >= 10080 min = semana.
// resets_at em epoch de segundos (se vier em ms, converte). resets_in_seconds
// soma ao timestamp da linha. Quem chama lê os arquivos; aqui só parsing.

const FIVE_HOUR_MAX_MIN = 360;
const WEEK_MIN = 10080;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parseTsS(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.floor(v) : null;
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function resetOf(w, tsS) {
  const at = num(w.resets_at);
  if (at !== null) return at > 1e12 ? Math.floor(at / 1000) : Math.floor(at);
  const inS = num(w.resets_in_seconds);
  if (inS !== null && tsS !== null) return tsS + Math.round(inS);
  return null;
}

function windowsOf(rl, tsS) {
  const out = { five_hour: null, seven_day: null };
  for (const [key, fallback] of [['primary', 'five_hour'], ['secondary', 'seven_day']]) {
    const w = rl[key];
    if (!w || typeof w !== 'object') continue;
    const mins = num(w.window_minutes);
    let kind = fallback;
    if (mins !== null) {
      if (mins <= FIVE_HOUR_MAX_MIN) kind = 'five_hour';
      else if (mins >= WEEK_MIN) kind = 'seven_day';
      else kind = null;
    }
    if (!kind || out[kind]) continue;
    const win = { used_pct: num(w.used_percent), resets_at: resetOf(w, tsS) };
    if (win.used_pct === null && win.resets_at === null) continue;
    out[kind] = win;
  }
  return out;
}

// Linhas de token_count de um texto, da última para a primeira, já com janelas.
function* candidates(text, fileMtimeS) {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const rl = obj && obj.payload && obj.payload.rate_limits;
    if (obj.type !== 'event_msg' || obj.payload.type !== 'token_count' || !rl || typeof rl !== 'object') continue;
    const tsS = parseTsS(obj.timestamp) ?? fileMtimeS;
    const windows = windowsOf(rl, tsS);
    if (windows.five_hour || windows.seven_day) yield { ...windows, captured_at: tsS };
  }
}

// files: [{ path, mtimeMs, text }], mais novos primeiro (ordena de novo por mtimeMs).
// Devolve { five_hour, seven_day, captured_at, source } ou null.
export function latestCodexLimits(files) {
  try {
    if (!Array.isArray(files)) return null;
    const ordered = files
      .filter((f) => f && typeof f.text === 'string')
      .slice()
      .sort((a, b) => (num(b.mtimeMs) ?? 0) - (num(a.mtimeMs) ?? 0));
    for (const f of ordered) {
      const mtimeS = num(f.mtimeMs) === null ? null : Math.floor(f.mtimeMs / 1000);
      for (const hit of candidates(f.text, mtimeS)) {
        return { ...hit, source: f.path ?? null };
      }
    }
  } catch {
    // sem limites legíveis
  }
  return null;
}
