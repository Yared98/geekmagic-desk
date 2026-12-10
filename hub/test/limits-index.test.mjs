import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFreshest, ageS, Poller } from '../lib/limits/index.mjs';

test('pickFreshest: por janela, ganha a fonte mais nova que tenha essa janela', () => {
  const r = pickFreshest([
    { source: 'statusline', captured_at: 100, five_hour: { used_pct: 10, resets_at: 5 }, seven_day: null },
    { source: 'slash', captured_at: 200, five_hour: null, seven_day: { used_pct: 50, resets_at: 9 } },
    { source: 'slash2', captured_at: 300, five_hour: { used_pct: 20, resets_at: 6 }, seven_day: null },
  ]);
  assert.deepEqual(r.five_hour, { used_pct: 20, resets_at: 6, captured_at: 300, source: 'slash2' });
  assert.deepEqual(r.seven_day, { used_pct: 50, resets_at: 9, captured_at: 200, source: 'slash' });
});

test('pickFreshest: fonte mais nova sem a janela não ganha', () => {
  const r = pickFreshest([
    { source: 'velha', captured_at: 100, five_hour: { used_pct: 1, resets_at: 2 }, seven_day: null },
    { source: 'nova', captured_at: 999, five_hour: null, seven_day: null },
  ]);
  assert.equal(r.five_hour.source, 'velha');
  assert.equal(r.seven_day, null);
});

test('pickFreshest: empate fica com a primeira; captured_at ausente perde', () => {
  const r = pickFreshest([
    { source: 'a', captured_at: 50, five_hour: { used_pct: 1, resets_at: null } },
    { source: 'b', captured_at: 50, five_hour: { used_pct: 2, resets_at: null } },
    { source: 'c', five_hour: { used_pct: 3, resets_at: null } },
  ]);
  assert.equal(r.five_hour.source, 'a');
  assert.deepEqual(pickFreshest(null), { five_hour: null, seven_day: null });
});

test('ageS', () => {
  assert.equal(ageS(1000, 940), 60);
  assert.equal(ageS(900, 1000), 0);
  assert.equal(ageS(1000, null), null);
});

function fakeClock(t) {
  return { t, now() { return this.t; } };
}

test('Poller: intervalos padrão 300 e 600', () => {
  const p = new Poller({ clock: () => 0, run: async () => 1 });
  assert.equal(p.minIntervalS, 300);
  assert.equal(p.intervalS, 600);
});

test('Poller: sem atividade não roda', async () => {
  let calls = 0;
  const clk = fakeClock(1000);
  const p = new Poller({ clock: () => clk.now(), run: async () => { calls++; } });
  const r = await p.tick();
  assert.equal(r.ran, false);
  assert.equal(calls, 0);
});

test('Poller: roda com atividade, respeita o intervalo mínimo e exige nova atividade', async () => {
  let calls = 0;
  const clk = fakeClock(1000);
  const p = new Poller({ clock: () => clk.now(), run: async () => { calls++; return 'ok'; } });

  p.markActivity();
  assert.equal((await p.tick(1000)).ran, true); // primeira consulta
  assert.equal(calls, 1);

  p.markActivity();
  assert.equal((await p.tick(1100)).ran, false); // só 100 s depois
  assert.equal((await p.tick(1299)).ran, false); // 299 s
  assert.equal(calls, 1);

  assert.equal((await p.tick(1300)).ran, true); // 300 s: ok, atividade pendente
  assert.equal(calls, 2);

  assert.equal((await p.tick(1900)).ran, false); // sem atividade nova
  assert.equal(calls, 2);
  assert.equal(p.last, 'ok');
});

test('Poller: falha do run é registrada e não lança; conta como consulta', async () => {
  const p = new Poller({ clock: () => 0, run: async () => { throw new Error('sem rede'); } });
  p.markActivity();
  const r = await p.tick(500);
  assert.equal(r.ran, true);
  assert.equal(r.error, 'sem rede');
  assert.equal(p.lastError, 'sem rede');
  p.markActivity();
  assert.equal((await p.tick(600)).ran, false); // ainda dentro do mínimo
});

test('Poller: nextCheckInS usa intervalS', async () => {
  const p = new Poller({ clock: () => 0, run: async () => {} });
  assert.equal(p.nextCheckInS(0), 0); // nunca consultou
  p.markActivity();
  await p.tick(1000);
  assert.equal(p.nextCheckInS(1100), 500);
  assert.equal(p.nextCheckInS(5000), 0);
});

test('Poller: exige run()', () => {
  assert.throws(() => new Poller({}), TypeError);
});
