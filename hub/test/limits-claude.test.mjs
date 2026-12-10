import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseClaudeUsage, parseResetTime, parseStatusline, runClaudeUsage } from '../lib/limits/claude.mjs';

const sample = (name) => readFileSync(new URL(`../testdata/limits/${name}`, import.meta.url), 'utf8');
const TZ = 'America/Sao_Paulo'; // UTC-3, sem horário de verão desde 2019

// Epoch (s) de uma hora de parede em São Paulo.
const sp = (y, mo, d, h, mi = 0) => Date.UTC(y, mo - 1, d, h + 3, mi) / 1000;
const NOW = sp(2026, 12, 3, 9); // 3 de dezembro, 9h em São Paulo

const line = (session, week) =>
  `Current session: ${session}\nCurrent week (all models): ${week}\n`;

test('amostra real: as duas janelas e o plano', () => {
  const obj = JSON.parse(sample('claude-usage.json'));
  const u = parseClaudeUsage(obj.result, NOW);
  assert.deepEqual(u.five_hour, { used_pct: 64, resets_at: sp(2026, 12, 4, 1) });
  assert.deepEqual(u.seven_day, { used_pct: 65, resets_at: sp(2026, 12, 4, 3) });
  assert.equal(u.plan, 'subscription');
});

test('formatos de hora: 1am, 1:30pm, 12am, 12pm', () => {
  assert.equal(parseResetTime('Dec 4, 1am', TZ, NOW), sp(2026, 12, 4, 1));
  assert.equal(parseResetTime('Dec 4, 1:30pm', TZ, NOW), sp(2026, 12, 4, 13, 30));
  assert.equal(parseResetTime('Dec 4, 12am', TZ, NOW), sp(2026, 12, 4, 0));
  assert.equal(parseResetTime('Dec 4, 12pm', TZ, NOW), sp(2026, 12, 4, 12));
});

test('sem data: hoje se ainda não passou, senão amanhã', () => {
  assert.equal(parseResetTime('3pm', TZ, NOW), sp(2026, 12, 3, 15));
  assert.equal(parseResetTime('1am', TZ, NOW), sp(2026, 12, 4, 1));
  assert.equal(parseResetTime('12am', TZ, NOW), sp(2026, 12, 4, 0));
});

test('virada de ano: sem ano, a próxima ocorrência', () => {
  const nye = sp(2026, 12, 31, 22); // 31/12, 22h
  assert.equal(parseResetTime('Jan 2, 1am', TZ, nye), sp(2027, 1, 2, 1));
  assert.equal(parseResetTime('Dec 31, 11pm', TZ, nye), sp(2026, 12, 31, 23));
});

test('ano explícito é respeitado', () => {
  assert.equal(parseResetTime('Mar 5, 2027, 8am', TZ, NOW), sp(2027, 3, 5, 8));
});

test('horário ou data inválidos viram null', () => {
  assert.equal(parseResetTime('13am', TZ, NOW), null);
  assert.equal(parseResetTime('Dec 4, 1:75am', TZ, NOW), null);
  assert.equal(parseResetTime('amanha cedo', TZ, NOW), null);
  assert.equal(parseResetTime('Foo 4, 1am', TZ, NOW), null);
});

test('janela faltando vira null; a outra segue', () => {
  const u = parseClaudeUsage(`Current session: 10% used · resets 1am (${TZ})\n`, NOW);
  assert.deepEqual(u.five_hour, { used_pct: 10, resets_at: sp(2026, 12, 4, 1) });
  assert.equal(u.seven_day, null);
  const v = parseClaudeUsage(`Current week (all models): 7% used · resets Dec 4, 3am (${TZ})`, NOW);
  assert.equal(v.five_hour, null);
  assert.deepEqual(v.seven_day, { used_pct: 7, resets_at: sp(2026, 12, 4, 3) });
});

test('fuso inválido: mantém o percentual, reset null', () => {
  const u = parseClaudeUsage(line('20% used · resets 1am (Nao/Existe)', '30% used · resets 3am (Nao/Existe)'), NOW);
  assert.deepEqual(u.five_hour, { used_pct: 20, resets_at: null });
  assert.deepEqual(u.seven_day, { used_pct: 30, resets_at: null });
});

test('texto estranho nunca lança', () => {
  const empty = { five_hour: null, seven_day: null, plan: null };
  assert.deepEqual(parseClaudeUsage('', NOW), empty);
  assert.deepEqual(parseClaudeUsage('oi, tudo bem?', NOW), empty);
  assert.deepEqual(parseClaudeUsage(null, NOW), empty);
  assert.deepEqual(parseClaudeUsage(42, NOW), empty);
  assert.deepEqual(parseClaudeUsage('Current session: 150% used · resets 1am (America/Sao_Paulo)', NOW).five_hour, null);
});

test('runClaudeUsage chama exec sem shell e lê o resultado', async () => {
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, args]);
    return sample('claude-usage.json');
  };
  const r = await runClaudeUsage({ exec, now: NOW });
  assert.deepEqual(calls, [['claude', ['-p', '/usage', '--output-format', 'json']]]);
  assert.equal(r.reason, null);
  assert.equal(r.usage.five_hour.used_pct, 64);
});

test('runClaudeUsage recusa quando o modelo foi chamado', async () => {
  const obj = JSON.parse(sample('claude-usage.json'));
  const r = await runClaudeUsage({ exec: async () => JSON.stringify({ ...obj, num_turns: 1 }), now: NOW });
  assert.equal(r.usage, null);
  assert.match(r.reason, /num_turns/);
});

test('runClaudeUsage recusa quando há custo', async () => {
  const obj = JSON.parse(sample('claude-usage.json'));
  const r = await runClaudeUsage({ exec: async () => JSON.stringify({ ...obj, total_cost_usd: 0.01 }), now: NOW });
  assert.equal(r.usage, null);
  assert.match(r.reason, /total_cost_usd/);
});

test('runClaudeUsage trata exec que falha e JSON inválido', async () => {
  const boom = await runClaudeUsage({ exec: async () => { throw new Error('ENOENT'); }, now: NOW });
  assert.equal(boom.usage, null);
  assert.match(boom.reason, /ENOENT/);
  const bad = await runClaudeUsage({ exec: async () => 'não é json', now: NOW });
  assert.equal(bad.usage, null);
});

test('parseStatusline: arquivo gravado pela status line', () => {
  const s = parseStatusline(JSON.parse(sample('statusline-quota.json')));
  assert.deepEqual(s.five_hour, { used_pct: 23, resets_at: 1795564800 });
  assert.deepEqual(s.seven_day, { used_pct: 71, resets_at: 1795759200 });
  assert.equal(s.captured_at, Math.floor(Date.parse('2026-11-24T19:51:35.801-03:00') / 1000));
});

test('parseStatusline: JSON cru com rate_limits', () => {
  const s = parseStatusline({
    rate_limits: {
      five_hour: { used_percentage: 5, resets_at: 1795564800 },
      seven_day: { used_percentage: 9, resets_at: 1795759200 },
    },
  });
  assert.deepEqual(s.five_hour, { used_pct: 5, resets_at: 1795564800 });
  assert.deepEqual(s.seven_day, { used_pct: 9, resets_at: 1795759200 });
  assert.equal(s.captured_at, null);
  assert.deepEqual(parseStatusline(null), { five_hour: null, seven_day: null, captured_at: null });
});
