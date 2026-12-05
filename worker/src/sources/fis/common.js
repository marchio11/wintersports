// Parser HTML condivisi per le pagine FIS (www.fis-ski.com).
// Sono volutamente "difensivi": lavorano su porzioni di pagina individuate da marcatori
// stabili (id e classi) e lanciano un errore se la struttura non è quella attesa,
// così l'updater mantiene l'ultimo dato valido.

export const FIS = 'https://www.fis-ski.com/DB';

const SECTOR_PATH = { AL: 'alpine-skiing', CC: 'cross-country', JP: 'ski-jumping' };

export const urls = {
  calendar: (sector, season, category) =>
    `${FIS}/${SECTOR_PATH[sector]}/calendar-results.html?sectorcode=${sector}&seasoncode=${season}&categorycode=${category}`,
  event: (sector, eventId, season) =>
    `${FIS}/general/event-details.html?sectorcode=${sector}&eventid=${eventId}&seasoncode=${season}`,
  results: (sector, raceId) => `${FIS}/general/results.html?sectorcode=${sector}&raceid=${raceId}`,
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };
export function decode(s) {
  return String(s ?? '')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function between(html, startMarker, endMarker) {
  const i = html.indexOf(startMarker);
  if (i < 0) return null;
  const j = endMarker ? html.indexOf(endMarker, i) : -1;
  return html.slice(i, j > i ? j : undefined);
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/**
 * Intervallo di date di una tappa dal testo FIS:
 * "24-25 Oct 2026", "22 Dec 2026", "30 Nov-01 Dec 2026", "28 Dec 2026-02 Jan 2027".
 * Ritorna { start, end } come "YYYY-MM-DD" (approssimate, servono solo per pianificare).
 */
export function parseDateRange(text) {
  const t = decode(text);
  const parts = t.split('-').map((p) => p.trim());
  const parsed = parts.map((p) => {
    const m = p.match(/^(\d{1,2})(?:\s+([A-Z][a-z]{2}))?(?:\s+(\d{4}))?$/);
    return m ? { d: +m[1], m: m[2] ? MONTHS[m[2]] : undefined, y: m[3] ? +m[3] : undefined } : null;
  });
  if (!parsed.length || parsed.some((p) => !p)) return null;
  const last = parsed[parsed.length - 1];
  if (last.m === undefined || last.y === undefined) return null;
  const first = parsed[0];
  const fm = first.m ?? last.m;
  let fy = first.y ?? last.y;
  if (first.y === undefined && fm > last.m) fy = last.y - 1;
  const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { start: iso(fy, fm, first.d), end: iso(last.y, last.m, last.d) };
}

/** Pagina calendario: elenco delle tappe. */
export function parseCalendar(html) {
  const body = between(html, 'id="calendardata"');
  if (!body) throw new Error('FIS: tabella calendario non trovata');
  const rows = body.split('<div class="table-row reset-padding"').slice(1);
  const events = [];
  for (const r of rows) {
    const id = r.match(/^[^>]*\bid="(\d+)"/)?.[1];
    if (!id) continue;
    const dateText = r.match(/target="_self">\s*([^<]*(?:<br\s*\/?>[^<]*)?\d{4})\s*<\/a>/)?.[1]?.replace(/<br\s*\/?>/g, '');
    const place = r.match(/<div class="clip bold font_md_large font_lg_large">([^<]+)<\/div>/)?.[1]
      || r.match(/<span class="bold clip-xs">([^<]+)<\/span>/)?.[1];
    const nation = r.match(/country__name-short">([A-Z]{3})</)?.[1] || null;
    const cancelled = /title="Cancelled"/.test(r);
    const range = dateText ? parseDateRange(dateText) : null;
    if (!place) continue;
    events.push({
      eventId: id,
      place: decode(place),
      nation,
      start: range?.start || null,
      end: range?.end || null,
      cancelled,
    });
  }
  if (!events.length) throw new Error('FIS: calendario vuoto');
  return events;
}

/** Pagina dettaglio tappa: elenco gare con orari e stato. */
export function parseEventDetails(html) {
  const body = between(html, 'id="eventdetailscontent"');
  if (!body) throw new Error('FIS: dettaglio tappa non trovato');
  const header = html.match(/<h1 class="heading[^"]*">([^<]+)<\/h1>/)?.[1];
  const rows = body.split('<div class="table-row reset-padding').slice(1);
  const races = [];
  for (const r of rows) {
    const raceId = r.match(/raceid=(\d+)/)?.[1];
    if (!raceId) continue;
    const titles = [...r.matchAll(/title="([^"]+)">[A-Z]<\/span>/g)].map((m) => m[1]);
    const discipline = decode(r.match(/<div class="clip">\s*([^<]+?)\s*<\/div>/)?.[1] || '');
    const category = r.match(/justify-center hidden-sm-down"\s+href="[^"]*"\s+target="_self">\s*([A-Z]{2,5})\s*<\/a>/)?.[1]
      || r.match(/<div class="g-xs-12 justify-left">\s*([A-Z]{2,5})\s*<\/div>/)?.[1] || null;
    const genders = [...new Set([...r.matchAll(/gender__item gender__item_\w">(\w)<\/div>/g)].map((m) => m[1]))];
    const startIso = r.match(/data-iso-date="([^"]+)"/)?.[1] || null;
    const date = r.match(/data-date="(\d{4}-\d{2}-\d{2})"/)?.[1] || null;
    const timezone = r.match(/data-timezone="([^"]+)"/)?.[1] || null;
    const runs = [...r.matchAll(
      /justify-left">\s*([\w.]+)\s*<\/div>\s*<div class="g-lg g-md g-sm g-xs justify-left">\s*(?:<div class="timezone-time"[^>]*data-iso-date="([^"]*)"[^>]*>[^<]*<\/div>)?\s*<\/div>\s*<div class="g-lg-5 g-md-9 justify-left hidden-sm-down">\s*([^<]*?)\s*<\/div>/g,
    )].map((m) => ({ label: m[1], startIso: m[2] || null, status: decode(m[3]) }));
    const comments = decode(r.match(/<a class="hidden-xs px-1[^"]*"[^>]*>\s*([^<]*?)\s*<\/a>/)?.[1] || '');
    races.push({
      raceId,
      discipline,
      category,
      genders,
      startIso,
      date,
      timezone,
      runs,
      dataAvailable: titles.includes('Data available'),
      cancelled: titles.includes('Cancelled'),
      changed: titles.some((t) => /^Changes?$/.test(t) || t === 'Changed'),
      comments,
    });
  }
  return { place: header ? decode(header) : null, races };
}

const SECTION_STATUS = [
  [/did not start/i, 'DNS'],
  [/did not finish/i, 'DNF'],
  [/disqualified/i, 'DSQ'],
  [/did not qualify/i, 'DNQ'],
  [/not permitted to start/i, 'DNS'],
  [/lapped/i, 'LAP'],
];

// intestazioni di sezione che indicano una fase della gara, non un ritiro
// (FIS aggiunge a volte " - Heat N" alla dicitura: la sprint di Trondheim 2026 usa "Final - Heat 1")
const HEAT = String.raw`(?:\s*-\s*heat\s*\d+)?`;
const PHASES = [
  [new RegExp(`^final${HEAT}$`, 'i'), 'Finale'],
  [new RegExp(`^small final${HEAT}$`, 'i'), 'Finale B'],
  [new RegExp(`^semi-?final${HEAT}$`, 'i'), 'Semifinale'],
  [new RegExp(`^(?:1/4 final|quarter-?final)${HEAT}$`, 'i'), 'Quarti di finale'],
  [new RegExp(`^qualification${HEAT}$`, 'i'), 'Qualificazione'],
];

function sectionStatus(title) {
  for (const [re, st] of SECTION_STATUS) if (re.test(title)) return st;
  return 'NC';
}

/**
 * Scorre le righe della classifica di una pagina risultati FIS.
 * Ritorna null se non c'è una classifica (gara futura o lista di partenza "Order").
 * Ogni riga: { html, status, statusDetail, basics }.
 */
export function resultRows(html) {
  const start = html.indexOf('id="events-info-results"');
  if (start < 0) return null;
  // intestazione della tabella: se è una lista di partenza ("Order") non ci sono risultati
  const head = html.slice(Math.max(0, html.lastIndexOf('class="table__head"', start)), start);
  if (/>\s*Order\s*</.test(head)) return null;
  const body = html.slice(start);
  // le sezioni (Did not finish…) sono intestazioni "thead_slave" tra un blocco e l'altro
  const chunks = body.split(/<div class="thead thead_slave">/);
  const out = [];
  let status = null;
  let statusDetail = null;
  let phase = null;
  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    if (ci > 0) {
      const t = decode(chunk.match(/<div class="g-xs-24 bold">([^<]+)<\/div>/)?.[1] || '');
      if (t && PHASES.some(([re]) => re.test(t))) {
        // batterie della sprint (Final, Semifinal, 1/4 Final, Qualification): atleti classificati
        status = null; statusDetail = null; phase = PHASES.find(([re]) => re.test(t))[1];
      } else if (t) { status = sectionStatus(t); statusDetail = t; phase = null; }
    }
    for (const r of chunk.split(/<a class="table-row[\s"]/).slice(1)) {
      const basics = rowBasics(r);
      if (!basics.name) continue;
      out.push({ html: r, status, statusDetail: status ? statusDetail : null, phase, basics });
    }
  }
  return out;
}

/** Campi comuni a tutte le righe FIS: posizione, pettorale, codice, nome, nazione. */
export function rowBasics(r) {
  const name = r.match(/athlete-name">([^<]+)</)?.[1]
    || r.match(/<div class="g-lg[^"]*justify-left bold">\s*([^<]+?)\s*</)?.[1];
  const rankTxt = r.match(/<div class="g-lg-1 g-md-1 g-sm-1 g-xs-2 justify-right[^"]*">\s*(\d*)\s*</)?.[1];
  const bib = r.match(/<div class="g-lg-1 g-md-1 g-sm-1[^"]*gray">\s*([\d-]+)\s*</)?.[1];
  const fisCode = r.match(/hidden-xs justify-right gray[^"]*">\s*(\d+)\s*</)?.[1];
  const nation = r.match(/country__name-short">([A-Z]{3})</)?.[1] || null;
  return {
    name: name ? decode(name) : null,
    rank: rankTxt ? parseInt(rankTxt, 10) : null,
    bib: bib && /^\d+$/.test(bib) ? parseInt(bib, 10) : (bib || null),
    athleteId: fisCode ? `fis-${fisCode}` : null,
    nation,
    team: /table-row_theme_main/.test(r.slice(0, 120)),
    member: /table-row_theme_additional/.test(r.slice(0, 120)),
  };
}

export function headerInfo(html) {
  return {
    title: decode(html.match(/event-header__kind">([\s\S]*?)<\/div>/)?.[1] || ''),
    raceIso: html.match(/event-header__date[\s\S]*?data-iso-date="([^"]+)"/)?.[1] || null,
  };
}

/**
 * Pagina risultati FIS "a tempo" (alpino, fondo). Le colonne si riconoscono dalla classe CSS:
 *  - "g-sm-2 justify-right bold hidden-xs"      → tempi delle manche/frazioni
 *  - "justify-right blue bold"                  → tempo totale (desktop)
 *  - "g-sm-3 g-xs-5 justify-right bold"         → tempo (vincitore) o distacco
 *  - "g-sm-2 justify-right hidden-xs"           → punti Coppa (ultima colonna)
 */
export function parseResults(html) {
  const list = resultRows(html);
  if (!list) return null;
  const rows = list.map(({ html: r, status, statusDetail, basics }) => {
    const tail = r.slice(r.indexOf('country__name-short'));
    const runs = [...tail.matchAll(/<div class="[^"]*g-sm-2 justify-right bold hidden-xs">\s*([^<]*?)\s*<\/div>/g)].map((m) => m[1]);
    const total = tail.match(/justify-right blue bold[^"]*">\s*([^<]*?)\s*<\/div>/)?.[1] || '';
    const timeOrGap = decode(tail.match(/g-xs-5 justify-right bold">\s*(?:<span[^>]*>)?\s*([^<]*?)\s*</)?.[1] || '');
    const cup = [...tail.matchAll(/<div class="g-lg-2 g-md-2 g-sm-2 justify-right hidden-xs">\s*([^<]*?)\s*<\/div>/g)].map((m) => m[1]).pop();
    return {
      rank: status ? null : basics.rank,
      bib: basics.bib,
      athleteId: basics.athleteId,
      name: basics.name,
      nation: basics.nation,
      time: status ? null : (total || (timeOrGap.startsWith('+') ? null : timeOrGap) || null),
      gap: status || !timeOrGap.startsWith('+') ? null : timeOrGap,
      points: null,
      cupPoints: cup && /^\d+$/.test(cup) ? parseInt(cup, 10) : null,
      status,
      statusDetail,
      extra: { runs: runs.filter((x) => x !== '') },
    };
  });
  if (!rows.length) return null;
  return { ...headerInfo(html), rows };
}

/** Orario di partenza: istante esatto, oppure solo la data (orario da definire). */
export function startOf(d) {
  if (d.startIso) {
    const t = Date.parse(d.startIso);
    if (!Number.isNaN(t)) return { startUtc: new Date(t).toISOString(), timeTbc: false };
  }
  if (d.date) return { startUtc: `${d.date}T11:00:00.000Z`, timeTbc: true };
  return { startUtc: null, timeTbc: true };
}

/** Punti di Coppa del Mondo per posizione (gare individuali di salto e fondo). */
export const WC_POINTS = [100, 80, 60, 50, 45, 40, 36, 32, 29, 26, 24, 22, 20, 18, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
export const cupPointsFor = (rank) => (rank && rank <= 30 ? WC_POINTS[rank - 1] : null);

export const standingsUrl = (sector, season, gender) =>
  `${FIS}/${SECTOR_PATH[sector]}/cup-standings.html?sectorcode=${sector}&seasoncode=${season}&cupcode=WC&disciplinecode=ALL&gendercode=${gender}`;

const toPoints = (s) => {
  const v = parseInt(String(s).replace(/['’.\s]/g, ''), 10);
  return Number.isFinite(v) ? v : null;
};

/**
 * Pagina classifiche di Coppa FIS (un genere): ogni atleta ha un blocco per classifica
 * (ALL = generale, poi le specialità) con posizione e punti.
 * Ritorna { [codice]: [{ rank, athleteId, name, nation, points }] } ordinati per posizione.
 */
export function parseCupStandings(html) {
  // se la Coppa del Mondo non ha ancora una classifica, FIS mostra in silenzio un'altra coppa
  const selected = [...html.matchAll(/<option[^>]*selected[^>]*>\s*([^<]*?)\s*<\/option>/gi)].map((m) => m[1]);
  if (selected.length && !selected.some((t) => /world cup/i.test(t))) return {};
  const start = html.indexOf('athlete-biography');
  if (start < 0) return {};
  const body = html.slice(html.lastIndexOf('class="table__body', start) > 0 ? html.lastIndexOf('class="table__body', start) : 0);
  const out = {};
  for (const r of body.split(/class="table-row[\s"]/).slice(1)) {
    const name = r.match(/justify-left bold align-xs-top">\s*(?:<a [^>]*>)?\s*([^<]+?)\s*</)?.[1];
    if (!name) continue;
    const nation = r.match(/country__name-short">([A-Z]{3})</)?.[1] || null;
    const fisId = r.match(/competitorid=(\d+)/)?.[1];
    const blocks = r.split(/<div class="g-xs-24 g-sm-24 g-md">/).slice(1);
    for (const b of blocks) {
      const code = b.match(/g-xs-9 hidden-sm-up justify-left">\s*([A-Z]+)\s*</)?.[1];
      const rank = b.match(/g-lg-8 justify-right[^"]*">\s*(\d+)\s*</)?.[1];
      const pts = b.match(/g-md-9 g-lg-8 justify-right[^"]*">\s*([\d'’.]+)\s*</)?.[1];
      if (!code || !rank) continue;
      (out[code] ||= []).push({ rank: parseInt(rank, 10), athleteId: fisId ? `fis-c${fisId}` : null, name: decode(name), nation, points: toPoints(pts) });
    }
  }
  for (const c of Object.keys(out)) out[c].sort((a, b) => a.rank - b.rank);
  return out;
}

/** Aggiunge il distacco dal primo. */
export function withGaps(rows) {
  const best = rows[0]?.points ?? 0;
  return rows.map((r) => ({ ...r, gap: r.points != null && r.rank > 1 ? best - r.points : null }));
}
