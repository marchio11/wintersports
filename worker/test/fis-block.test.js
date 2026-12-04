import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFisUpdater } from '../src/updaters/fis.js';
import * as alpine from '../src/sources/fis/alpine.js';
import * as cc from '../src/sources/fis/crosscountry.js';

function memoryKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } };
}

const NOW = Date.parse('2026-12-04T20:30:00Z');
const race = (id, start) => ({
  id: `fis-al-${id}`, sport: 'alpine', source: { name: 'fis', raceId: id, eventId: 'E1' }, competition: 'WC',
  discipline: 'DH', disciplineName: 'Discesa libera', gender: 'M', location: 'Beaver Creek', country: 'USA',
  startUtc: new Date(start).toISOString(), timeTbc: false, status: 'scheduled', hasResults: false, runs: [], updatedAt: 'x',
});

test('FIS risponde 403: pausa condivisa, stato non "ok", nessuna nuova richiesta durante la pausa', async () => {
  const kv = memoryKv({ 'cal:alpine': [race('1', NOW - 2 * 3600e3), race('2', NOW - 6 * 3600e3), race('3', NOW + 3600e3)] });
  const state = { alpine: { events: [{ eventId: 'E1', start: '2026-12-03', end: '2026-12-06' }], calendarAt: NOW, specialEvents: {} } };
  let calls = 0;
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => { calls++; return new Response('Forbidden', { status: 403 }); };
    const r = await makeFisUpdater(alpine)({ kv, now: NOW, state, budget: { fis: { details: 3, results: 3 } } });
    assert.equal(calls, 1, 'dopo il primo 403 non deve insistere');
    assert.equal(r.ok, false);
    assert.match(r.error, /FIS rifiuta le richieste \(HTTP 403\)/);
    assert.equal(state.fisBlock.until, NOW + 6 * 3600e3);

    // gare già partite: non restano "in programma"
    const cal = JSON.parse(kv.m.get('cal:alpine'));
    assert.deepEqual(cal.map((x) => x.status), ['finished', 'live', 'scheduled']);

    // un altro sport FIS nello stesso tick (o più tardi, durante la pausa): zero richieste
    const r2 = await makeFisUpdater(cc)({ kv, now: NOW + 3600e3, state, budget: { fis: { details: 3, results: 3 } } });
    assert.equal(calls, 1);
    assert.equal(r2.ok, false);

    // dopo la pausa riprova; se rifiuta ancora la pausa raddoppia
    await makeFisUpdater(alpine)({ kv, now: NOW + 7 * 3600e3, state, budget: { fis: { details: 3, results: 3 } } });
    assert.equal(calls, 2);
    assert.equal(state.fisBlock.strikes, 2);
    assert.equal(state.fisBlock.until, NOW + 7 * 3600e3 + 12 * 3600e3);

    // quando FIS torna a rispondere la pausa sparisce
    globalThis.fetch = async () => { calls++; return new Response('<html></html>', { status: 200 }); };
    await makeFisUpdater(alpine)({ kv, now: NOW + 20 * 3600e3, state, budget: { fis: { details: 3, results: 3 } } });
    assert.equal(state.fisBlock, undefined);
  } finally {
    globalThis.fetch = real;
  }
});
