// Aggiornamento incrementale generico per gli sport FIS (alpino, fondo, salto).
// Ogni sport fornisce un "modulo" con: SECTOR, SPORT, SEASON_CODE, CATEGORIES,
// isRealRace(detail), toRace(detail, event, competition, now), toResult(parsed, race, now)
// e, se servono, isRealEvent(event) e parseResultsFor(html) (parser risultati specifico).

import { KEYS, sortRaces, isValidRace } from '../schema.js';
import { getJson, putIfChanged } from '../store.js';
import { fetchText } from '../http.js';
import { urls, parseCalendar, parseEventDetails, parseResults, standingsUrl, parseCupStandings, withGaps } from '../sources/fis/common.js';
import { mergeRace, raceIdsNeedingResults } from './common.js';

const DAY = 24 * 3600e3;
const CALENDAR_EVERY = 6 * 3600e3;   // il calendario cambia raramente
const HOT_EVERY = 9 * 60e3;          // tappe in corso / imminenti: a ogni tick
const COLD_EVERY = DAY;              // tutte le altre: una volta al giorno
const STANDINGS_EVERY = 12 * 3600e3;
const BLOCK_BASE = 6 * 3600e3;      // se FIS rifiuta (403/429): pausa di 6 ore, poi 12, poi 24
const BLOCK_MAX = 24 * 3600e3;

export class FisBlockedError extends Error {}

/**
 * Fetch verso FIS con rispetto dei rifiuti: al primo 403/429 tutte le richieste FIS
 * (di tutti gli sport) si fermano fino a state.fisBlock.until, con pausa crescente.
 * Lo stato è condiviso: ctx.state.fisBlock = { until, strikes, status }.
 */
export function makeFisFetch(state, now, stats) {
  return async function fisFetch(url) {
    const block = state.fisBlock;
    if (block && now < block.until) {
      throw new FisBlockedError(`FIS rifiuta le richieste (HTTP ${block.status}): in pausa fino a ${new Date(block.until).toISOString()}`);
    }
    const res = await fetchText(url);
    stats.fetched++;
    if (res.status === 403 || res.status === 429) {
      const strikes = (block?.strikes || 0) + 1;
      state.fisBlock = { until: now + Math.min(BLOCK_BASE * 2 ** (strikes - 1), BLOCK_MAX), strikes, status: res.status, since: block?.since || now };
      stats.failed = (stats.failed || 0) + 1;
      throw new FisBlockedError(`FIS rifiuta le richieste (HTTP ${res.status}): in pausa fino a ${new Date(state.fisBlock.until).toISOString()}`);
    }
    if (!res.ok) stats.failed = (stats.failed || 0) + 1;
    else if (block) delete state.fisBlock; // FIS risponde di nuovo
    return res;
  };
}

const dayMs = (iso) => (iso ? Date.parse(`${iso}T12:00:00Z`) : NaN);

/** Tappe di cui aggiornare il dettaglio in questo tick, in ordine di priorità. */
export function pickEvents(events, detailsAt, now, max) {
  const hot = [];
  const cold = [];
  for (const e of events) {
    if (e.cancelled) continue;
    const start = dayMs(e.start);
    const end = dayMs(e.end || e.start);
    const last = detailsAt[e.eventId] || 0;
    const isHot = Number.isFinite(start) && now >= start - 7 * DAY && now <= end + 1.5 * DAY;
    if (isHot && now - last >= HOT_EVERY) hot.push([start, e]);
    else if (!isHot && now - last >= COLD_EVERY) cold.push([last, e]);
  }
  hot.sort((a, b) => a[0] - b[0]);
  cold.sort((a, b) => a[0] - b[0]); // prima le tappe mai/meno recentemente aggiornate
  return [...hot, ...cold].slice(0, max).map(([, e]) => e);
}

export function makeFisUpdater(mod) {
  return async function updateFis(ctx) {
    const { kv, now, log = () => {} } = ctx;
    const st = (ctx.state[mod.SPORT] ||= {});
    st.detailsAt ||= {};
    const budget = ctx.budget.fis || { details: 3, results: 3 };
    const stats = { fetched: 0, failed: 0, events: 0, details: 0, resultsWritten: 0, discovered: 0, calendarWritten: false };
    const errors = [];
    const fisFetch = makeFisFetch(ctx.state, now, stats);
    const blocked = (e) => e instanceof FisBlockedError;

    const key = KEYS.calendar(mod.SPORT);
    const stored = await getJson(kv, key, []);
    const byId = new Map(stored.map((r) => [r.id, r]));

    // 1) Calendario (tappe) per ogni categoria: WC, WSC…
    if (!st.events || !st.calendarAt || now - st.calendarAt > CALENDAR_EVERY || (mod.isRealEvent && !st.specialEvents)) {
      const merged = new Map((st.events || []).map((e) => [e.eventId, e]));
      let okCount = 0;
      for (const cat of mod.CATEGORIES) {
        try {
          const res = await fisFetch(urls.calendar(mod.SECTOR, mod.SEASON_CODE, cat));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          let events;
          try { events = parseCalendar(res.text); } catch (e) {
            if (cat !== 'WC' && /vuoto|non trovata/.test(e.message)) continue; // es. nessun Mondiale quest'anno
            throw e;
          }
          for (const e of events) {
            if (mod.isRealEvent && !mod.isRealEvent(e)) {
              // "tappe" speciali (es. Four Hills, Tour de Ski): servono solo per le classifiche
              (st.specialEvents ||= {})[e.eventId] = { ...e, competition: cat };
              continue;
            }
            merged.set(e.eventId, { ...e, competition: cat });
          }
          okCount++;
        } catch (e) {
          errors.push(blocked(e) ? e.message : `calendario ${cat}: ${e.message}`);
          if (blocked(e)) break;
        }
      }
      if (okCount) {
        st.events = [...merged.values()].sort((a, b) => (a.start || '').localeCompare(b.start || ''));
        st.calendarAt = now;
      }
    }
    const events = st.events || [];
    stats.events = events.length;

    // 2) Dettaglio delle tappe (gare, orari, stato)
    for (const ev of pickEvents(events, st.detailsAt, now, budget.details)) {
      if (ctx.state.fisBlock && now < ctx.state.fisBlock.until) break;
      try {
        const res = await fisFetch(urls.event(mod.SECTOR, ev.eventId, mod.SEASON_CODE));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const details = parseEventDetails(res.text);
        const races = details.races.filter(mod.isRealRace).map((d) => mod.toRace(d, ev, ev.competition, now));
        st.detailsAt[ev.eventId] = now;
        stats.details++;
        if (!races.length) continue;
        // gare sparite dalla tappa (es. riprogrammate altrove): rimosse
        const ids = new Set(races.map((r) => r.id));
        for (const [id, r] of byId) if (r.source.eventId === ev.eventId && !ids.has(id)) byId.delete(id);
        for (const r of races) {
          if (!isValidRace(r)) continue;
          if (!byId.has(r.id)) stats.discovered++;
          byId.set(r.id, mergeRace(byId.get(r.id), r));
        }
      } catch (e) {
        errors.push(blocked(e) ? e.message : `tappa ${ev.eventId}: ${e.message}`);
        // si segna comunque il tentativo: la tappa si riprova dopo la solita pausa (9 minuti se in corso, 1 giorno altrimenti),
        // non a ogni passaggio. Con FIS che rifiuta (pausa) non si segna: si riprova appena riparte.
        if (!blocked(e)) st.detailsAt[ev.eventId] = now;
      }
    }
    // gare già partite di cui non abbiamo dati freschi: non restano "in programma"
    for (const r of byId.values()) {
      if (r.status !== 'scheduled' || r.timeTbc || !r.startUtc) continue;
      const start = Date.parse(r.startUtc);
      if (now >= start) byId.set(r.id, { ...r, status: now - start < 4 * 3600e3 ? 'live' : 'finished' });
    }
    // tappe annullate per intero
    for (const ev of events.filter((e) => e.cancelled)) {
      for (const r of byId.values()) if (r.source.eventId === ev.eventId) r.status = 'cancelled';
    }

    // 3) Risultati delle gare iniziate di recente
    for (const raceId of raceIdsNeedingResults([...byId.values()], now).slice(0, budget.results)) {
      if (ctx.state.fisBlock && now < ctx.state.fisBlock.until) break;
      const id = `fis-${mod.SECTOR.toLowerCase()}-${raceId}`;
      try {
        const res = await fisFetch(urls.results(mod.SECTOR, raceId));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = (mod.parseResultsFor || parseResults)(res.text);
        if (!parsed) {
          // classifica non ancora pubblicata; se la gara è vecchia e non si riesce a leggerla si smette di insistere
          // (il controllo giornaliero della tappa rimette resultsAvailable e permette un nuovo tentativo)
          const r = byId.get(id);
          if (r && r.startUtc && now - Date.parse(r.startUtc) > 24 * 3600e3) byId.set(id, { ...r, resultsAvailable: false });
          continue;
        }
        const race = { ...byId.get(id), hasResults: true };
        byId.set(id, race);
        const result = mod.toResult(parsed, race, now);
        if (await putIfChanged(kv, KEYS.result(id), result)) stats.resultsWritten++;
      } catch (e) {
        errors.push(blocked(e) ? e.message : `risultati ${raceId}: ${e.message}`);
      }
    }

    // 4) Classifiche di Coppa: dopo nuovi risultati, altrimenti due volte al giorno
    const fisPaused = ctx.state.fisBlock && now < ctx.state.fisBlock.until;
    if (!fisPaused && (stats.resultsWritten > 0 || !st.standingsAt || now - st.standingsAt > STANDINGS_EVERY)) {
      try {
        const written = await updateStandings(mod, { ...ctx, fisFetch }, st, stats);
        if (written) st.standingsAt = now;
      } catch (e) {
        errors.push(`classifiche: ${e.message}`);
      }
    }

    // 5) Salva il calendario solo se cambiato
    const races = sortRaces([...byId.values()]);
    if (races.length) stats.calendarWritten = await putIfChanged(kv, key, races, stored);
    if (errors.length) log(`${mod.SPORT} errors`, errors.join(' | '));

    stats.pending = events.some((e) => !e.cancelled && !st.detailsAt[e.eventId]) ||
      races.some((r) => r.resultsAvailable && !r.hasResults && r.status === 'finished');
    // ok solo se almeno una richiesta è andata a buon fine (o non c'erano errori)
    const ok = errors.length === 0 || stats.fetched > stats.failed;
    const uniq = [...new Set(errors)];
    return { ok, error: uniq.slice(0, 5).join(' | ') || undefined, stats };
  };
}

const GENDERS = [['M', 'M', 'Uomini'], ['W', 'F', 'Donne']];

/** Scarica le classifiche di Coppa (uomini e donne) e le salva in std:<sport>. */
async function updateStandings(mod, ctx, st, stats) {
  const { kv, now } = ctx;
  const key = KEYS.standings(mod.SPORT);
  const prev = await getJson(kv, key, null);
  const prevById = new Map((prev?.standings || []).map((x) => [x.id, x]));
  const list = [];
  let fetchedAny = false;
  for (const [fisG, g, gLabel] of GENDERS) {
    let byCode = null;
    try {
      const res = await ctx.fisFetch(standingsUrl(mod.SECTOR, mod.SEASON_CODE, fisG));
      if (res.ok) byCode = parseCupStandings(res.text);
    } catch (e) { if (e instanceof FisBlockedError) break; /* altrimenti si tengono quelle salvate */ }
    if (byCode) {
      fetchedAny = true;
      const codes = Object.keys(byCode).sort((a, b) => (a === 'ALL' ? -1 : b === 'ALL' ? 1 : 0));
      for (const code of codes) {
        const label = mod.STANDING_LABELS?.[code] || code;
        list.push({ id: `${code}-${g}`, label, gender: g, genderLabel: gLabel, discipline: code, rows: withGaps(byCode[code]) });
      }
    } else {
      for (const x of prevById.values()) if (x.gender === g && !x.group) list.push(x);
    }
  }
  // classifiche extra specifiche dello sport (es. Tournée dei 4 trampolini)
  if (mod.extraStandings) {
    const extra = await mod.extraStandings({ ...ctx, st, stats, prev: prevById });
    list.push(...extra);
  }
  if (!list.length && !fetchedAny) return null;
  const data = { sport: mod.SPORT, source: 'fis', updatedAt: new Date(now).toISOString(), standings: list };
  await putIfChanged(kv, key, data, prev);
  return fetchedAny;
}
