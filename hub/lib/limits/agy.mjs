// Limites do agy (Antigravity CLI), por família de modelo (fase 3 do Hub).
// Saída de `agy usage`: colunas separadas por TAB, uma janela por linha:
//   <família> TAB <Weekly|Five Hour> Limit Remaining TAB <n>% TAB <ISO-8601 Z>
// Reset 1970-01-01T00:00:00Z = janela sem uso, sem reset (vira null).

const NO_RESET_EPOCH_MS = 0;

function metricKind(metric) {
  if (/weekly/i.test(metric)) return 'weekly';
  if (/five\s*hour/i.test(metric)) return 'five_hour';
  return null;
}

function parseResetS(cell) {
  const ms = Date.parse(cell);
  if (Number.isNaN(ms) || ms === NO_RESET_EPOCH_MS) return null;
  return Math.floor(ms / 1000);
}

// Texto de `agy usage` -> { "<família>": { weekly: {remaining_pct, resets_at}, five_hour: {...} } }.
// Nunca lança; linhas que não reconhece são ignoradas.
export function parseAgyUsage(text) {
  const out = {};
  try {
    if (typeof text !== 'string') return out;
    for (const line of text.split(/\r?\n/)) {
      const cells = line.split('\t').map((c) => c.trim());
      if (cells.length < 4) continue;
      const [family, metric, pctCell, resetCell] = cells;
      const kind = metricKind(metric);
      const pm = pctCell.match(/^(\d{1,3}(?:\.\d+)?)\s*%$/);
      if (!family || !kind || !pm) continue;
      const remaining_pct = Number(pm[1]);
      if (remaining_pct > 100) continue;
      (out[family] ??= {})[kind] = { remaining_pct, resets_at: parseResetS(resetCell) };
    }
  } catch {
    // devolve o que já leu
  }
  return out;
}

// Roda `<bin> usage` sem shell. Devolve { usage, reason }.
export async function runAgyUsage({ exec, bin = 'agy' } = {}) {
  let raw;
  try {
    raw = await exec(bin, ['usage']);
  } catch (e) {
    return { usage: null, reason: `exec falhou: ${e && e.message}` };
  }
  if (typeof raw !== 'string' || !raw.trim()) return { usage: null, reason: 'saída vazia' };
  const parsed = parseAgyUsage(raw);
  if (!Object.keys(parsed).length) return { usage: null, reason: 'nenhuma linha reconhecida' };
  return { usage: parsed, reason: null };
}
