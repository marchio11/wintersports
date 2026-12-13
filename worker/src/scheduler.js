// Decide a ogni tick del cron (ogni 30 minuti) se e cosa aggiornare.

import { KEYS, ALL_SPORTS, SPORTS } from './schema.js';
import { getJson } from './store.js';
import { syncFromRelay, relayHealth } from './relay.js';
import { romeDateKey } from './time.js';
import { updateBiathlon } from './updaters/biathlon.js';
import { makeFisUpdater } from './updaters/fis.js';
import * as alpine from './sources/fis/alpine.js';
import * as jumping from './sources/fis/jumping.js';
import * as crosscountry from './sources/fis/crosscountry.js';

const FIS_SPORTS = [SPORTS.ALPINE, SPORTS.JUMPING, SPORTS.CROSSCOUNTRY];

// FIS_MODE = "relay" (predefinito): i dati FIS arrivano dall'automazione GitHub (ramo `data`),
// perché FIS rifiuta le richieste che partono da Cloudflare. "direct": il Worker chiama FIS da solo.
function updatersFor(env) {
  const all = {
    [SPORTS.BIATHLON]: updateBiathlon,
    [SPORTS.ALPINE]: makeFisUpdater(alpine),
    [SPORTS.JUMPING]: makeFisUpdater(jumping),
    [SPORTS.CROSSCOUNTRY]: makeFisUpdater(crosscountry),
  };
  return env.FIS_MODE === 'direct' ? all : { [SPORTS.BIATHLON]: all[SPORTS.BIATHLON] };
}

const QUIET_INTERVAL_MS = 3 * 3600e3 - 5 * 60e3; // fuori dalle gare: ogni ~3 ore
export const MANUAL_MIN_INTERVAL_MS = 5 * 60e3;   // pulsante "Aggiorna": al massimo ogni 5 minuti

/**
 * True se siamo in una "finestra di gara": da 15 minuti prima della partenza
 * fino a quando i risultati sono salvati (al massimo 4 ore dopo la partenza).
 */
export function inRaceWindow(races, now) {
  return races.some((r) => {
    if (!r.startUtc || r.timeTbc || r.status === 'cancelled' || r.status === 'postponed') return false;
    if (r.status === 'finished' && r.hasResults) return false;
    const start = Date.parse(r.startUtc);
    return now >= start - 15 * 60e3 && now <= start + 4 * 3600e3;
  });
}

/** True se oggi (ora italiana) c'è almeno una gara o una gara è in corso. */
export function isRaceDay(races, now) {
  const today = romeDateKey(now);
  return races.some((r) => r.status === 'live' ||
    (r.startUtc && r.status !== 'cancelled' && romeDateKey(r.startUtc) === today));
}

export async function runTick(env, { now = Date.now(), force = false, log = console.log } = {}) {
  const kv = env.KV;
  const state = await getJson(kv, KEYS.state, {});
  const relayMode = env.FIS_MODE !== 'direct';

  // Relay FIS: a ogni passaggio (costa una richiesta) si copiano i dati nuovi pubblicati su GitHub
  let relay = null;
  const health = await getJson(kv, KEYS.health, {});
  // lo stato di salute si scrive una volta sola per passaggio e solo se è cambiato (il piano gratuito
  // concede 1.000 scritture al giorno per tutto l'account Cloudflare)
  const healthBefore = JSON.stringify(health);
  const saveHealth = async () => { if (JSON.stringify(health) !== healthBefore) await kv.put(KEYS.health, JSON.stringify(health)); };
  if (relayMode) {
    try { relay = await syncFromRelay({ kv, env, now, log }); } catch (e) { relay = { ok: false, error: e.message }; }
    state.pending ||= {};
    state.pending.relay = (relay?.pending || 0) > 0;
    for (const sport of FIS_SPORTS) health[sport] = relayHealth(sport, relay, health[sport], now);
  }

  const calendars = await Promise.all(ALL_SPORTS.map((s) => getJson(kv, KEYS.calendar(s), [])));
  const all = calendars.flat();
  const raceDay = isRaceDay(all, now);
  const raceWindow = inRaceWindow(all, now);

  // finché uno sport ha lavoro arretrato (es. primo scaricamento del calendario), lavora a ogni tick
  const bootstrapping = Object.values(state.pending || {}).some(Boolean) || !state.biathlon?.sweepDoneAt;
  if (!force && !raceWindow && !bootstrapping && state.lastWorkAt && now - state.lastWorkAt < QUIET_INTERVAL_MS) {
    await saveHealth();
    return { skipped: true, raceDay, raceWindow };
  }

  const budget = {
    results: Number(env.BUDGET_RESULTS || 4),
    probes: Number(env.BUDGET_PROBES || 12),
    fis: { details: Number(env.FIS_DETAILS || 3), results: Number(env.FIS_RESULTS || 3) },
  };
  state.pending ||= {};
  const report = {};
  if (relayMode) report.relay = { ok: relay?.ok !== false, error: relay?.error, stats: { copied: relay?.copied, pending: relay?.pending } };

  for (const [sport, update] of Object.entries(updatersFor(env))) {
    try {
      const r = await update({ kv, now, state, budget, log });
      report[sport] = r;
      state.pending[sport] = !!r.stats?.pending;
      const prev = health[sport] || {};
      health[sport] = r.ok
        ? { ok: true, updatedAt: new Date(now).toISOString(), lastError: r.error || null }
        : { ok: false, updatedAt: prev.updatedAt || null, error: r.error, errorAt: prev.ok === false && prev.error === r.error ? prev.errorAt : new Date(now).toISOString() };
    } catch (e) {
      // un errore imprevisto non deve mai cancellare l'ultimo dato valido
      report[sport] = { ok: false, error: e.message };
      health[sport] = { ...(health[sport] || {}), ok: false, error: e.message, errorAt: new Date(now).toISOString() };
      log(`update ${sport} failed`, e.stack || e.message);
    }
  }

  state.lastWorkAt = now;
  await kv.put(KEYS.state, JSON.stringify(state));
  await saveHealth();
  return { skipped: false, raceDay, raceWindow, report };
}
