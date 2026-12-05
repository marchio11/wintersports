import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, rm, readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { runRelay } from '../scripts/fis-relay.mjs';
import { syncFromRelay, relayHealth } from '../src/relay.js';

const fx = (sport, n) => gunzipSync(readFileSync(new URL(`./fixtures/${sport}/${n}.gz`, import.meta.url))).toString('utf8');
const NOW = Date.parse('2026-11-22T15:00:00Z');
const BASE = 'https://relay.test/data';

async function tmpDir(name) {
  const dir = new URL(`./.tmp/${name}-${process.pid}`, import.meta.url).pathname;
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

function memoryKv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } };
}

// FIS "finto": le pagine salvate nei test degli altri sport
function fakeFis(url) {
  if (url.includes('sectorcode=AL')) {
    if (url.includes('calendar-results') && url.includes('categorycode=WC')) return fx('alpine', 'calendar-wc.html');
    if (url.includes('calendar-results')) return fx('alpine', 'calendar-wsc.html');
    if (url.includes('eventid=62773')) return fx('alpine', 'event-gurgl.html');
    if (url.includes('raceid=131582') || url.includes('raceid=131581')) return fx('alpine', 'result-slalom.html');
  }
  if (url.includes('sectorcode=JP') && url.includes('calendar-results')) return url.includes('categorycode=WC') ? fx('jumping', 'calendar-wc.html') : fx('jumping', 'calendar-wsc.html');
  if (url.includes('sectorcode=CC') && url.includes('calendar-results')) return url.includes('categorycode=WC') ? fx('crosscountry', 'calendar-wc.html') : fx('crosscountry', 'calendar-wsc.html');
  return null;
}

test('relay: FIS finto → file → manifesto → copia nel KV del Worker', async () => {
  const dir = await tmpDir('e2e');
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => { const body = fakeFis(String(url)); return body ? new Response(body) : new Response('', { status: 404 }); };
    const r = await runRelay({ dir, now: NOW, delayMs: 0, maxRounds: 3, log: () => {} });
    assert.equal(r.ran, true);
    const manifest = JSON.parse(await readFile(`${dir}/manifest.json`, 'utf8'));
    assert.ok(manifest.files['cal:alpine'] && manifest.files['res:fis-al-131582']);
    assert.equal(manifest.health.alpine.ok, true);

    // il Worker legge i file "dal ramo data" (qui: dalla cartella)
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      const file = u.pathname.replace('/data/', '');
      try { return new Response(await readFile(`${dir}/${file}`)); } catch { return new Response('', { status: 404 }); }
    };
    const kv = memoryKv();
    const s1 = await syncFromRelay({ kv, env: { RELAY_BASE: BASE }, now: NOW });
    assert.equal(s1.ok, true);
    assert.ok(s1.copied >= 3);
    assert.ok(kv.m.has('cal:alpine') && kv.m.has('res:fis-al-131582'));
    assert.equal(JSON.parse(kv.m.get('res:fis-al-131582')).rows[0].name, 'HAUGAN Timon');
    assert.equal(relayHealth('alpine', s1, null, NOW).ok, true);

    // seconda copia: nulla è cambiato → nessuna scrittura di dati
    const s2 = await syncFromRelay({ kv, env: { RELAY_BASE: BASE }, now: NOW + 60e3 });
    assert.equal(s2.copied, 0);

    // sicurezza: chiavi non ammesse nel manifesto (es. lo stato del Worker) vengono ignorate
    manifest.files['meta:state'] = 'abc123abc123';
    manifest.files['res:fis-al-../x'] = 'abc123abc123';
    const orig = globalThis.fetch;
    globalThis.fetch = async (url) => String(url).includes('manifest.json') ? new Response(JSON.stringify(manifest)) : orig(url);
    const s3 = await syncFromRelay({ kv, env: { RELAY_BASE: BASE }, now: NOW + 120e3 });
    assert.equal(kv.m.has('meta:state'), false);
    assert.equal(s3.copied, 0);
  } finally {
    globalThis.fetch = real;
    await rm(dir, { recursive: true, force: true });
  }
});

test('relay: se FIS rifiuta (403) l\'automazione si ferma, lo registra e il Worker lo segnala', async () => {
  const dir = await tmpDir('block');
  const real = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async () => { calls++; return new Response('Forbidden', { status: 403 }); };
    const r = await runRelay({ dir, now: NOW, delayMs: 0, log: () => {} });
    assert.equal(r.ran, true);
    assert.equal(calls, 1, 'una sola richiesta, poi pausa');
    const manifest = JSON.parse(await readFile(`${dir}/manifest.json`, 'utf8'));
    assert.equal(manifest.health.alpine.ok, false);
    assert.match(manifest.health.alpine.error, /FIS rifiuta le richieste \(HTTP 403\)/);
    assert.equal(manifest.fisBlock.status, 403);

    // il Worker trasforma tutto questo nello stato di salute mostrato nell'app
    const relay = { ok: true, generatedAt: manifest.generatedAt, health: manifest.health };
    const h = relayHealth('crosscountry', relay, null, NOW);
    assert.equal(h.ok, false);
    assert.match(h.error, /FIS rifiuta/);

    // durante la pausa un nuovo passaggio non fa altre richieste
    await runRelay({ dir, now: NOW + 3600e3, force: true, delayMs: 0, log: () => {} });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = real;
    await rm(dir, { recursive: true, force: true });
  }
});

test('relay: fuori dalle gare e con dati recenti non scarica nulla', async () => {
  const dir = await tmpDir('quiet');
  const real = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (url) => { calls++; const body = fakeFis(String(url)); return body ? new Response(body) : new Response('', { status: 404 }); };
    await runRelay({ dir, now: NOW, delayMs: 0, maxRounds: 8, log: () => {} });
    const before = calls;
    // 20 giorni dopo non ci sono gare in corso: dopo il primo scaricamento completo basta una volta ogni ~3 ore
    const later = Date.parse('2026-12-20T03:00:00Z');
    await runRelay({ dir, now: later, delayMs: 0, maxRounds: 8, log: () => {} });
    const afterFirst = calls;
    const r = await runRelay({ dir, now: later + 30 * 60e3, delayMs: 0, log: () => {} });
    assert.equal(r.ran, false);
    assert.equal(calls, afterFirst);
    assert.ok(before > 0);
  } finally {
    globalThis.fetch = real;
    await rm(dir, { recursive: true, force: true });
  }
});

test('relay non raggiungibile o troppo vecchio: salute "non ok"', () => {
  assert.equal(relayHealth('alpine', { ok: false, error: 'manifest HTTP 404' }, null, NOW).ok, false);
  const old = { ok: true, generatedAt: new Date(NOW - 13 * 3600e3).toISOString(), health: {} };
  assert.match(relayHealth('alpine', old, null, NOW).error, /più di 12 ore/);
});
