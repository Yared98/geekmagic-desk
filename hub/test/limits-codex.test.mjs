import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestCodexLimits } from '../lib/limits/codex.mjs';

const sample = (name) => readFileSync(new URL(`../testdata/limits/${name}`, import.meta.url), 'utf8');
const ts = (iso) => Math.floor(Date.parse(iso) / 1000);

// Uma linha token_count com as janelas dadas.
const tokenLine = (timestamp, rateLimits) =>
  JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rateLimits } });

test('resets_at: pega a última linha com rate_limits (ignora null e lixo)', () => {
  const r = latestCodexLimits([{ path: 'a.jsonl', mtimeMs: 1, text: sample('codex-resets-at.jsonl') }]);
  assert.deepEqual(r.five_hour, { used_pct: 12, resets_at: 1796274000 });
  assert.deepEqual(r.seven_day, { used_pct: 34.5, resets_at: 1796700000 });
  assert.equal(r.captured_at, ts('2026-12-03T10:06:00.000Z'));
  assert.equal(r.source, 'a.jsonl');
});

test('resets_in_seconds soma ao timestamp; campo used_percent null fica null', () => {
  const r = latestCodexLimits([{ path: 'b.jsonl', mtimeMs: 1, text: sample('codex-resets-in.jsonl') }]);
  const t = ts('2026-12-03T11:00:30.000Z');
  assert.deepEqual(r.five_hour, { used_pct: 40, resets_at: t + 9000 });
  assert.deepEqual(r.seven_day, { used_pct: null, resets_at: t + 400000 });
});

test('classifica pela janela: primary de 7 dias vira semana', () => {
  const text = tokenLine('2026-12-03T12:00:00.000Z', {
    primary: { used_percent: 61, window_minutes: 10080, resets_at: 1796700000 },
    secondary: { used_percent: 9, window_minutes: 300, resets_at: 1796274000 },
  });
  const r = latestCodexLimits([{ path: 'c', mtimeMs: 1, text }]);
  assert.deepEqual(r.seven_day, { used_pct: 61, resets_at: 1796700000 });
  assert.deepEqual(r.five_hour, { used_pct: 9, resets_at: 1796274000 });
});

test('campos ausentes não quebram; janela vazia vira null', () => {
  const text = tokenLine('2026-12-03T12:00:00.000Z', { primary: {}, secondary: { used_percent: 3 } });
  const r = latestCodexLimits([{ path: 'd', mtimeMs: 1, text }]);
  assert.equal(r.five_hour, null);
  assert.deepEqual(r.seven_day, { used_pct: 3, resets_at: null });
});

test('resets em milissegundos é convertido para segundos', () => {
  const text = tokenLine('2026-12-03T12:00:00.000Z', { primary: { used_percent: 1, window_minutes: 300, resets_at: 1796274000000 } });
  assert.equal(latestCodexLimits([{ path: 'e', mtimeMs: 1, text }]).five_hour.resets_at, 1796274000);
});

test('arquivos: o mais novo primeiro; sem token_count cai para o anterior', () => {
  const velho = { path: 'velho', mtimeMs: 1000, text: sample('codex-resets-at.jsonl') };
  const novo = { path: 'novo', mtimeMs: 2000, text: sample('codex-resets-in.jsonl') };
  assert.equal(latestCodexLimits([velho, novo]).source, 'novo');
  assert.equal(latestCodexLimits([novo, velho]).source, 'novo');
  const semEvento = { path: 'vazio', mtimeMs: 3000, text: '{"type":"session_meta","payload":{}}\n' };
  assert.equal(latestCodexLimits([semEvento, velho]).source, 'velho');
});

test('sem nenhum limite, entradas ruins ou tipos errados -> null', () => {
  assert.equal(latestCodexLimits([]), null);
  assert.equal(latestCodexLimits([{ path: 'x', mtimeMs: 1, text: '' }]), null);
  assert.equal(latestCodexLimits(null), null);
  assert.equal(latestCodexLimits([null, { path: 'y' }]), null);
  assert.equal(latestCodexLimits([{ path: 'z', mtimeMs: 1, text: '{quebrado' }]), null);
});
