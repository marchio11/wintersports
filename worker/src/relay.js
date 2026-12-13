// Lato Worker del "relay" FIS: copia nel KV i dati che l'automazione GitHub pubblica nel ramo `data`
// (vedi worker/scripts/fis-relay.mjs). Il Worker non chiama più FIS: da Cloudflare risponde 403.

import { getJson } from './store.js';

// Il ramo `data` è pubblico: si accettano solo le chiavi dei dati FIS, mai quelle di stato o di altri sport.
const ALLOWED_KEY = /^(?:(?:cal|std):(?:alpine|jumping|crosscountry)|res:fis-(?:al|cc|jp)-\d+)$/;
const STALE_AFTER_MS = 12 * 3600e3;

export const encodeKey = (key) => key.replace(':', '__');

/**
 * Copia i file nuovi o cambiati (confronto per impronta). Al massimo `batch` per passaggio:
 * se ce ne sono di più, `pending` dice quanti restano e il passaggio dopo continua.
 */
export async function syncFromRelay({ kv, env, now = Date.now(), log = () => {} }) {
  const base = env.RELAY_BASE;
  if (!base) return { ok: false, error: 'RELAY_BASE non configurato' };
  const batchSize = Number(env.RELAY_BATCH || 35);

  const res = await fetch(`${base}/manifest.json?v=${Math.floor(now / 60e3)}`);
  if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
  const manifest = await res.json();
  if (!manifest || typeof manifest.files !== 'object' || !manifest.generatedAt) throw new Error('manifest non valido');

  const stored = await getJson(kv, 'meta:relay', { files: {} });
  const todo = Object.entries(manifest.files).filter(([k, s]) => ALLOWED_KEY.test(k) && stored.files[k] !== s);
  const errors = [];
  let copied = 0;
  for (const [key, s] of todo.slice(0, batchSize)) {
    try {
      const r = await fetch(`${base}/kv/${encodeKey(key)}.json?s=${s}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      JSON.parse(text); // deve essere JSON valido, altrimenti si tiene il dato precedente
      await kv.put(key, text);
      stored.files[key] = s;
      copied++;
    } catch (e) {
      errors.push(`${key}: ${e.message}`);
    }
  }
  // si salva (1 scrittura) solo l'elenco dei file copiati, e solo quando ne viene copiato qualcuno
  if (copied > 0) await kv.put('meta:relay', JSON.stringify({ files: stored.files }));
  if (errors.length) log('relay errors', errors.join(' | '));
  return {
    ok: errors.length === 0, copied, pending: Math.max(0, todo.length - batchSize),
    generatedAt: manifest.generatedAt, health: manifest.health || {}, error: errors.slice(0, 3).join(' | ') || undefined,
  };
}

/** Stato di salute di uno sport FIS, ricavato dal relay. */
export function relayHealth(sport, relay, prev, now) {
  const nowIso = new Date(now).toISOString();
  // se l'errore è lo stesso del passaggio precedente si tiene la data originale (così lo stato non cambia e non si riscrive)
  const stamp = (error) => (prev && prev.ok === false && prev.error === error ? prev.errorAt : nowIso);
  if (!relay || (relay.ok === false && !relay.generatedAt)) {
    return { ok: false, updatedAt: prev?.updatedAt || null, error: `Impossibile leggere i dati FIS: ${relay?.error || 'nessuna risposta'}`, errorAt: stamp(`Impossibile leggere i dati FIS: ${relay?.error || 'nessuna risposta'}`) };
  }
  const h = relay.health?.[sport];
  if (h && h.ok === false) return { ok: false, updatedAt: h.updatedAt || null, error: h.error, errorAt: h.errorAt || stamp(h.error) };
  if (now - Date.parse(relay.generatedAt) > STALE_AFTER_MS) {
    return { ok: false, updatedAt: relay.generatedAt, error: 'Il download dei dati FIS non si aggiorna da più di 12 ore', errorAt: stamp('Il download dei dati FIS non si aggiorna da più di 12 ore') };
  }
  return { ok: true, updatedAt: h?.updatedAt || relay.generatedAt, lastError: h?.lastError || null };
}
