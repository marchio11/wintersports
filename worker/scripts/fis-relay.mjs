// "Relay" FIS: scarica i dati di sci alpino, fondo e salto fuori da Cloudflare (dove FIS rifiuta le richieste)
// e li salva come file JSON in una cartella; l'automazione GitHub li pubblica nel ramo `data`,
// da cui il Worker li copia nel proprio database (vedi src/relay.js).
//
// Rispetta le stesse regole del Worker: poche richieste, pausa tra una e l'altra, e stop con pausa
// crescente (6/12/24 ore) al primo 403/429. Nessun travestimento: stesso identificativo dell'app.
//
// Uso: node worker/scripts/fis-relay.mjs <cartella-dati>
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { makeFisUpdater } from '../src/updaters/fis.js';
import * as alpine from '../src/sources/fis/alpine.js';
import * as jumping from '../src/sources/fis/jumping.js';
import * as crosscountry from '../src/sources/fis/crosscountry.js';
import { KEYS } from '../src/schema.js';
import { inRaceWindow } from '../src/scheduler.js';

const MODULES = [alpine, jumping, crosscountry];
const QUIET_INTERVAL_MS = 3 * 3600e3 - 5 * 60e3; // fuori dalle gare: ogni ~3 ore

/** "Database" su file: la chiave "res:fis-al-1" diventa kv/res__fis-al-1.json */
export function fileKv(dir) {
  const path = (k) => `${dir}/kv/${k.replace(':', '__')}.json`;
  return {
    async get(k, type) {
      try {
        const text = await readFile(path(k), 'utf8');
        return type === 'json' ? JSON.parse(text) : text;
      } catch { return null; }
    },
    async put(k, v) { await writeFile(path(k), v); },
  };
}

const keyOf = (file) => file.replace(/\.json$/, '').replace('__', ':');
const sha = (buf) => createHash('sha1').update(buf).digest('hex').slice(0, 12);

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

/** Rallenta le richieste verso FIS (una ogni `delayMs`). */
function paced(delayMs) {
  const realFetch = globalThis.fetch;
  let last = 0;
  globalThis.fetch = async (...args) => {
    const wait = last + delayMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    return realFetch(...args);
  };
  return () => { globalThis.fetch = realFetch; };
}

export async function runRelay({ dir, now = Date.now(), force = false, delayMs = 1200, maxRounds = 8, details = 25, resultsPerRound = 15, log = console.log } = {}) {
  await mkdir(`${dir}/kv`, { recursive: true });
  const kv = fileKv(dir);
  const state = await readJson(`${dir}/state.json`, {});
  const oldManifest = await readJson(`${dir}/manifest.json`, {});

  // niente da fare? (fuori dalle gare basta un passaggio ogni ~3 ore)
  const calendars = await Promise.all(MODULES.map((m) => kv.get(KEYS.calendar(m.SPORT), 'json')));
  const races = calendars.flat().filter(Boolean);
  const bootstrapping = Object.values(state.pending || {}).some(Boolean) || !state.alpine?.events;
  if (!force && !bootstrapping && !inRaceWindow(races, now) && state.lastRunAt && now - state.lastRunAt < QUIET_INTERVAL_MS) {
    return { ran: false, reason: 'fuori dalle gare, dati recenti' };
  }

  const restore = paced(delayMs);
  const results = {};
  let rounds = 0;
  try {
    let pending = true;
    state.pending ||= {};
    // l'automazione non ha i limiti del Worker: scarica più tappe per volta, ma sempre con calma
    const budget = { fis: { details, results: resultsPerRound } };
    while (pending && rounds < maxRounds) {
      rounds++;
      pending = false;
      for (const mod of MODULES) {
        const r = await makeFisUpdater(mod)({ kv, now, state, budget, log });
        results[mod.SPORT] = r;
        state.pending[mod.SPORT] = !!r.stats?.pending;
        if (r.stats?.pending) pending = true;
      }
      if (state.fisBlock && now < state.fisBlock.until) break; // FIS rifiuta: ci si ferma
    }
  } finally {
    restore();
  }
  state.lastRunAt = now;

  // stato di salute per sport, come nel Worker
  const health = {};
  for (const mod of MODULES) {
    const r = results[mod.SPORT];
    const prev = oldManifest.health?.[mod.SPORT] || {};
    health[mod.SPORT] = r.ok
      ? { ok: true, updatedAt: new Date(now).toISOString(), lastError: r.error || null }
      : { ok: false, updatedAt: prev.updatedAt || null, error: r.error, errorAt: new Date(now).toISOString() };
  }

  // elenco dei file con la loro impronta: il Worker copia solo quelli cambiati
  const files = {};
  for (const f of (await readdir(`${dir}/kv`)).sort()) {
    if (f.endsWith('.json')) files[keyOf(f)] = sha(await readFile(`${dir}/kv/${f}`));
  }
  const manifest = { generatedAt: new Date(now).toISOString(), health, rounds, fisBlock: state.fisBlock || null, files };
  await writeFile(`${dir}/state.json`, JSON.stringify(state));
  await writeFile(`${dir}/manifest.json`, JSON.stringify(manifest));
  return { ran: true, rounds, manifest, results };
}

// ---- esecuzione da riga di comando (automazione GitHub) ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || 'data';
  const num = (v, d) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
  const r = await runRelay({
    dir, force: process.env.FORCE === '1',
    maxRounds: num(process.env.RELAY_ROUNDS, 8), details: num(process.env.RELAY_DETAILS, 25), resultsPerRound: num(process.env.RELAY_RESULTS, 15),
  });
  if (r.ran) {
    const total = Object.values(r.results).reduce((n, x) => n + (x.stats?.fetched || 0), 0);
    console.log(`Passaggi: ${r.rounds}, richieste a FIS: ${total}, file: ${Object.keys(r.manifest.files).length}`);
    for (const [s, h] of Object.entries(r.manifest.health)) console.log(`  ${s}: ${h.ok ? 'ok' : `ERRORE ${h.error}`}`);
  } else {
    console.log(`Niente da fare: ${r.reason}`);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ran=${r.ran}\n`);
}
