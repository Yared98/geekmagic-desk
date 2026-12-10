import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAgyUsage, runAgyUsage } from '../lib/limits/agy.mjs';

const sample = readFileSync(new URL('../testdata/limits/agy-usage.txt', import.meta.url), 'utf8');
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

test('amostra real: famílias, semana e 5 h, reset 1970 vira null', () => {
  const u = parseAgyUsage(sample);
  assert.deepEqual(u, {
    'Gemini Models': {
      weekly: { remaining_pct: 52, resets_at: sec('2026-12-08T11:28:31Z') },
      five_hour: { remaining_pct: 56, resets_at: sec('2026-12-04T06:43:15Z') },
    },
    'Claude and GPT models': {
      weekly: { remaining_pct: 71, resets_at: sec('2026-12-10T04:39:08Z') },
      five_hour: { remaining_pct: 100, resets_at: null },
    },
  });
});

test('texto vazio, estranho ou não-string -> objeto vazio', () => {
  assert.deepEqual(parseAgyUsage(''), {});
  assert.deepEqual(parseAgyUsage('nada aqui\tnem ali'), {});
  assert.deepEqual(parseAgyUsage(undefined), {});
  assert.deepEqual(parseAgyUsage('X\tWeekly Limit Remaining\t150%\t2026-12-08T11:28:31Z'), {});
});

test('runAgyUsage chama exec(bin, ["usage"])', async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push([bin, args]);
    return sample;
  };
  const r = await runAgyUsage({ exec, bin: 'C:\\exemplo\\agy.exe' });
  assert.deepEqual(calls, [['C:\\exemplo\\agy.exe', ['usage']]]);
  assert.equal(r.reason, null);
  assert.equal(r.usage['Gemini Models'].weekly.remaining_pct, 52);

  await runAgyUsage({ exec, });
  assert.equal(calls[1][0], 'agy');
});

test('runAgyUsage trata falha e saída vazia', async () => {
  const fail = await runAgyUsage({ exec: async () => { throw new Error('sem agy'); } });
  assert.equal(fail.usage, null);
  assert.match(fail.reason, /sem agy/);
  const empty = await runAgyUsage({ exec: async () => '   ' });
  assert.equal(empty.usage, null);
  const junk = await runAgyUsage({ exec: async () => 'lixo' });
  assert.equal(junk.usage, null);
  assert.match(junk.reason, /nenhuma linha/);
});
