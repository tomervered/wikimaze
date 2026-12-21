// Wikidata (CC0). Everything goes through the query service (SPARQL) and the
// CDN-cached Special:EntityData pages. The action API (w/api.php) is avoided:
// it rate-limits shared IPs hard. Full-text search runs inside the query
// service through its MWAPI bridge.

const { getJson } = require('./http');

const SPARQL = 'https://query.wikidata.org/sparql';
const ENTITY = 'https://www.wikidata.org/wiki/Special:EntityData/';

const FILM_CLASSES = ['Q11424', 'Q24869', 'Q202866', 'Q29168811', 'Q506240', 'Q93204'];
const SERIES_CLASSES = ['Q5398426', 'Q1259759', 'Q581714', 'Q63952888', 'Q526877'];

const CLASSES = { movie: FILM_CLASSES, series: SERIES_CLASSES };

// Label languages to try in order: the viewer's language, then English, then
// the language-neutral "mul" label Wikidata added in 2024. The query
// service's label service ignores "mul", so the fallback is spelled out.
function langChain(lang) {
  return [...new Set([lang, 'en', 'mul'])];
}

function labelClause(lang, v = '?item', out = '?label') {
  const chain = langChain(lang);
  const parts = chain.map(
    (l, i) => `OPTIONAL { ${v} rdfs:label ?lab${i} FILTER(LANG(?lab${i}) = "${l}") }`
  );
  return `${parts.join('\n      ')}\n      BIND(COALESCE(${chain.map((_, i) => `?lab${i}`).join(', ')}) AS ${out})`;
}

function sparql(query, ttl, timeout, keep = true) {
  const accept = 'application/sparql-results+json';
  const done = (r) => (r ? r.results.bindings : []);
  // Long queries (hundreds of titles) go as a POST body. Measure the encoded
  // form: quotes and spaces triple in size, and the server rejects long URLs.
  const q = encodeURIComponent(query);
  if (q.length > 6000) {
    return getJson(SPARQL, { ttl, accept, timeout, keep, body: `format=json&query=${q}` }).then(done);
  }
  return getJson(`${SPARQL}?format=json&query=${q}`, { ttl, accept, timeout, keep }).then(done);
}

function qid(uri) {
  return uri.slice(uri.lastIndexOf('/') + 1);
}

function str(lit) {
  // Escape for a SPARQL string literal.
  return '"' + String(lit).replace(/[\\"]/g, '\\$&').replace(/[\r\n]/g, ' ') + '"';
}

// Hebrew (and other) labels often carry Wikipedia's disambiguation:
// "המכון (מיני-סדרה)". Titles never need it in a catalog.
function cleanTitle(label) {
  return label && label.replace(/\s*\([^()]*\)\s*$/, '').trim();
}

function isQidLabel(item, label) {
  return !label || label === item;
}

// Full-text search over items that have an IMDb id and the right class.
// Returns [{ imdb, qid, name }] in search-relevance order, one per IMDb id.
async function search(type, query, lang, limit = 40) {
  const classes = CLASSES[type].map((c) => `P31=${c}`).join('|');
  const term = query.replace(/[\\"]/g, ' ').trim();
  if (!term) return [];
  const srsearch = `${term} haswbstatement:P345 haswbstatement:${classes}`;
  const rows = await sparql(
    `SELECT ?item ?imdb ?label ?date ?ordinal ?indian WHERE {
      SERVICE wikibase:mwapi {
        bd:serviceParam wikibase:endpoint "www.wikidata.org"; wikibase:api "Search";
                        mwapi:srsearch ${str(srsearch)}; mwapi:srlimit "${limit}".
        ?item wikibase:apiOutputItem mwapi:title.
        ?ordinal wikibase:apiOrdinal true.
      }
      ?item wdt:P345 ?imdb. FILTER(STRSTARTS(?imdb, "tt"))
      OPTIONAL { ?item wdt:${type === 'movie' ? 'P577' : 'P580'} ?date. }
      ${INDIAN_CLAUSE}
      ${labelClause(lang)}
    } ORDER BY ?ordinal`,
    3600,
    6000
  );
  const indian = new Set(rows.filter((r) => r.indian).map((r) => r.imdb.value));
  return dedupeRows(rows).map((x) => (indian.has(x.imdb) ? { ...x, indian: true } : x));
}

// Indian titles are left out unless the install's region is India (Tomer,
// 2026-11-24). A title counts as Indian when its country of origin (P495)
// is India or its original language (P364) is an Indian language.
const INDIAN_LANGS = ['Q1568', 'Q5885', 'Q8097', 'Q36236', 'Q33673', 'Q9610', 'Q1571', 'Q58635', 'Q5137', 'Q33810', 'Q1617'];
const INDIAN_CLAUSE = `OPTIONAL { ?item wdt:P495|wdt:P364 ?indian. VALUES ?indian { wd:Q668 ${INDIAN_LANGS.map((q) => 'wd:' + q).join(' ')} } }`;

// IMDb ids (of the given ones) whose title is Indian.
async function indianImdbs(imdbs) {
  const out = new Set();
  const ids = [...new Set(imdbs)].filter((x) => /^tt\d+$/.test(x));
  for (let i = 0; i < ids.length; i += 400) {
    const rows = await sparql(
      `SELECT DISTINCT ?imdb WHERE {
        VALUES ?imdb { ${ids.slice(i, i + 400).map((x) => `"${x}"`).join(' ')} }
        ?item wdt:P345 ?imdb; wdt:P495|wdt:P364 ?c.
        VALUES ?c { wd:Q668 ${INDIAN_LANGS.map((q) => 'wd:' + q).join(' ')} }
      }`,
      24 * 3600,
      60000
    );
    for (const r of rows) out.add(r.imdb.value);
  }
  return out;
}

// Classics: the best-known films or series of all time, optionally in one
// genre. Wikidata has no view counts, so the number of Wikipedia editions
// with an article (sitelinks) stands in for fame. Candidates come from
// full-text search ordered by incoming links, in blocks of 1000; each block
// is re-ranked by sitelinks and the blocks are chained, so scrolling keeps
// loading (search stops at 10000 results) and pages never repeat a title.
// Films not out yet are dropped.
const POPULAR_POOL = 1000;
const SEARCH_MAX = 10000;

// One block: search results offset..offset+999, ranked by sitelinks.
async function classicsBlock(type, lang, genreIds, index) {
  const classes = CLASSES[type].map((c) => `P31=${c}`).join('|');
  const genre = genreIds ? ` haswbstatement:${genreIds.map((g) => `P136=${g}|P31=${g}`).join('|')}` : '';
  const srsearch = `haswbstatement:P345 haswbstatement:${classes}${genre}`;
  const rows = await sparql(
    `SELECT ?item ?imdb ?label ?date ?links ?genre ?end WHERE {
      SERVICE wikibase:mwapi {
        bd:serviceParam wikibase:endpoint "www.wikidata.org"; wikibase:api "Search";
                        mwapi:srsearch ${str(srsearch)}; mwapi:srsort "incoming_links_desc";
                        mwapi:srlimit "max"; mwapi:sroffset "${index * POPULAR_POOL}";
                        wikibase:limit ${POPULAR_POOL} .
        ?item wikibase:apiOutputItem mwapi:title.
      }
      ?item wdt:P345 ?imdb; wikibase:sitelinks ?links. FILTER(STRSTARTS(?imdb, "tt"))
      OPTIONAL { ?item wdt:${type === 'movie' ? 'P577' : 'P580'} ?date. }
      ${type === 'series' ? 'OPTIONAL { ?item wdt:P582 ?end. }' : ''}
      OPTIONAL { ?item wdt:P136|wdt:P31 ?genre. }
      ${labelClause(lang)}
    }`,
    12 * 3600,
    20000
  );
  const links = new Map(rows.map((r) => [r.imdb.value, Number(r.links.value)]));
  const genresOf = genreIdsByImdb(rows);
  const items = dedupeRows(rows)
    .map((x) => ({ ...x, genres: genresOf.get(x.imdb) || [] }))
    .filter((x) => type !== 'movie' || releasedBy(x))
    .sort((p, q) => links.get(q.imdb) - links.get(p.imdb));
  return { items, last: new Set(rows.map((r) => r.item.value)).size < POPULAR_POOL / 2 };
}

async function classics(type, lang, skip = 0, pageSize = 100, genreIds = null) {
  const out = [];
  const seen = new Set();
  // A block keeps roughly 70-90% of its results after filtering, so the
  // blocks this page probably needs are fetched together, then one at a
  // time. Each block is cached on its own; a title already listed in an
  // earlier block is skipped.
  const blocks = SEARCH_MAX / POPULAR_POOL;
  let next = 0;
  let width = Math.min(blocks, Math.ceil((skip + pageSize) / (POPULAR_POOL * 0.7)));
  while (next < blocks) {
    const ids = Array.from({ length: Math.min(width, blocks - next) }, (_, i) => next + i);
    const batch = await Promise.all(ids.map((i) => classicsBlock(type, lang, genreIds, i)));
    next += ids.length;
    width = 1;
    for (const { items, last } of batch) {
      for (const x of items) if (!seen.has(x.imdb)) seen.add(x.imdb) && out.push(x);
      if (out.length >= skip + pageSize || last) return out.slice(skip, skip + pageSize);
    }
  }
  return out.slice(skip, skip + pageSize);
}

// Films (or series) of one genre that came out in one year, best known
// first (sitelinks). Wikidata descriptions carry the year ("2025 American
// horror film"), so a full-text search for the year finds them; the date
// filter then drops other matches. Used to keep a genre list going once a
// list's own titles run out.
async function genreYear(type, lang, genreIds, year) {
  const classes = CLASSES[type].map((c) => `P31=${c}`).join('|');
  const genre = genreIds.map((g) => `P136=${g}|P31=${g}`).join('|');
  const srsearch = `haswbstatement:P345 haswbstatement:${classes} haswbstatement:${genre} ${year}`;
  const rows = await sparql(
    `SELECT ?item ?imdb ?label ?date ?links ?genre ?end ?indian WHERE {
      SERVICE wikibase:mwapi {
        bd:serviceParam wikibase:endpoint "www.wikidata.org"; wikibase:api "Search";
                        mwapi:srsearch ${str(srsearch)}; mwapi:srsort "incoming_links_desc";
                        mwapi:srlimit "max"; wikibase:limit 500 .
        ?item wikibase:apiOutputItem mwapi:title.
      }
      ?item wdt:P345 ?imdb; wikibase:sitelinks ?links; wdt:${type === 'movie' ? 'P577' : 'P580'} ?date.
      FILTER(STRSTARTS(?imdb, "tt"))
      ${type === 'series' ? 'OPTIONAL { ?item wdt:P582 ?end. }' : ''}
      OPTIONAL { ?item wdt:P136|wdt:P31 ?genre. }
      ${INDIAN_CLAUSE}
      ${labelClause(lang)}
    }`,
    24 * 3600,
    30000
  );
  const links = new Map(rows.map((r) => [r.imdb.value, Number(r.links.value)]));
  const genresOf = genreIdsByImdb(rows);
  const indian = new Set(rows.filter((r) => r.indian).map((r) => r.imdb.value));
  return dedupeRows(rows)
    .filter((x) => Number(x.year) === year && (type !== 'movie' || releasedBy(x)))
    .map((x) => ({ ...x, genres: genresOf.get(x.imdb) || [], indian: indian.has(x.imdb) || undefined }))
    .sort((p, q) => links.get(q.imdb) - links.get(p.imdb));
}

// IMDb id -> [Wikidata ids of its genres and classes], from rows with ?genre.
function genreIdsByImdb(rows) {
  const out = new Map();
  for (const r of rows) {
    if (!r.genre) continue;
    const list = out.get(r.imdb.value) || [];
    const id = qid(r.genre.value);
    if (!list.includes(id)) list.push(id);
    out.set(r.imdb.value, list);
  }
  return out;
}

// The query service flattens a year-only date to January 1st, so a Jan 1
// date is read as "some time that year".
function isYearOnly(iso) {
  return /-01-01T00:00:00Z$/.test(iso);
}

function dedupeRows(rows) {
  const out = new Map();
  for (const r of rows) {
    const imdb = r.imdb.value;
    const item = qid(r.item.value);
    const iso = r.date ? r.date.value : undefined;
    const year = iso ? iso.slice(0, 4) : undefined;
    const exact = iso && !isYearOnly(iso) ? iso.slice(0, 10) : undefined;
    const prev = out.get(imdb);
    if (prev) {
      // Several dates: keep the earliest (the first release, not a re-release).
      if (year && (!prev.year || year < prev.year)) prev.year = year;
      if (exact && (!prev.firstDate || exact < prev.firstDate)) prev.firstDate = exact;
      if (r.end && (!prev.endYear || r.end.value.slice(0, 4) > prev.endYear)) prev.endYear = r.end.value.slice(0, 4);
      continue;
    }
    const name = r.label && !isQidLabel(item, r.label.value) ? cleanTitle(r.label.value) : undefined;
    const endYear = r.end ? r.end.value.slice(0, 4) : undefined;
    out.set(imdb, { imdb, qid: item, name, year, firstDate: exact, endYear });
  }
  return [...out.values()].filter((x) => x.name);
}

// Out already, or out within `days` days. With only a year known, it counts
// as out once that year is over.
function releasedBy(x, days = 14) {
  if (x.firstDate) {
    const cutoff = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    return x.firstDate <= cutoff;
  }
  return Boolean(x.year) && Number(x.year) < new Date().getUTCFullYear();
}

// Labels for a batch of IMDb ids in one query: { tt..: { qid, name } }.
async function labelsByImdb(imdbs, lang) {
  const ids = [...new Set(imdbs)].filter((x) => /^tt\d+$/.test(x));
  if (!ids.length) return {};
  const rows = await sparql(
    `SELECT ?item ?imdb ?label WHERE {
      VALUES ?imdb { ${ids.map(str).join(' ')} }
      ?item wdt:P345 ?imdb.
      ${labelClause(lang)}
    }`,
    24 * 3600,
    4000
  );
  const out = {};
  for (const r of rows) {
    const item = qid(r.item.value);
    if (out[r.imdb.value] || !r.label || isQidLabel(item, r.label.value)) continue;
    out[r.imdb.value] = { qid: item, name: cleanTitle(r.label.value) };
  }
  return out;
}

// The Wikidata item for an IMDb id, preferring one of the given type.
async function itemForImdb(imdb, type) {
  if (!/^tt\d+$/.test(imdb)) return null;
  const rows = await sparql(
    `SELECT ?item ?cls WHERE { ?item wdt:P345 ${str(imdb)}. OPTIONAL { ?item wdt:P31 ?cls. } }`,
    7 * 24 * 3600,
    4000
  );
  if (!rows.length) return null;
  const wanted = new Set(CLASSES[type] || []);
  const match = rows.find((r) => r.cls && wanted.has(qid(r.cls.value)));
  return qid((match || rows[0]).item.value);
}

async function entity(id) {
  const data = await getJson(`${ENTITY}${id}.json`, { ttl: 24 * 3600, timeout: 6000 });
  return data && data.entities ? Object.values(data.entities)[0] : null;
}

async function labelsFor(ids, lang, timeout = 4000) {
  const unique = [...new Set(ids)].filter((x) => /^Q\d+$/.test(x));
  if (!unique.length) return {};
  const rows = await sparql(
    `SELECT ?item ?label WHERE {
      VALUES ?item { ${unique.map((x) => 'wd:' + x).join(' ')} }
      ${labelClause(lang)}
    }`,
    7 * 24 * 3600,
    timeout
  );
  const out = {};
  for (const r of rows) {
    const id = qid(r.item.value);
    if (r.label && !isQidLabel(id, r.label.value)) out[id] = r.label.value;
  }
  return out;
}

// Statements of one property, preferred rank first, deprecated dropped.
function claims(ent, prop) {
  const list = (ent.claims && ent.claims[prop]) || [];
  const live = list.filter((c) => c.rank !== 'deprecated' && c.mainsnak.datavalue);
  const preferred = live.filter((c) => c.rank === 'preferred');
  return (preferred.length ? preferred : live).map((c) => c.mainsnak.datavalue.value);
}

function allClaims(ent, prop) {
  const list = (ent.claims && ent.claims[prop]) || [];
  return list
    .filter((c) => c.rank !== 'deprecated' && c.mainsnak.datavalue)
    .map((c) => c.mainsnak.datavalue.value);
}

function pickText(map, lang) {
  if (!map) return undefined;
  for (const l of [lang, 'en', 'mul']) if (map[l]) return map[l].value;
  return undefined;
}

function earliestDate(values) {
  const dates = values
    .filter((v) => v && v.time && v.precision >= 9)
    .map((v) => ({ iso: v.time.replace(/^\+/, ''), precision: v.precision }))
    .sort((a, b) => a.iso.localeCompare(b.iso));
  return dates[0];
}

// The labels a title's details need (genres, people, countries).
function labelIds(ent) {
  return [
    ...allClaims(ent, 'P136').map((v) => v.id),
    ...allClaims(ent, 'P57').map((v) => v.id),
    ...allClaims(ent, 'P161').map((v) => v.id).slice(0, 15),
    ...allClaims(ent, 'P58').map((v) => v.id).slice(0, 5),
    ...allClaims(ent, 'P495').map((v) => v.id),
  ];
}

// A title's details from its entity and a { Qid: label } map in `lang`.
function detailsFrom(id, ent, type, lang, labels) {
  const names = (ids) => [...new Set(ids.map((x) => labels[x]).filter(Boolean))];
  const released = earliestDate(allClaims(ent, type === 'movie' ? 'P577' : 'P580'));
  const ended = type === 'series' ? earliestDate(allClaims(ent, 'P582')) : undefined;
  const duration = claims(ent, 'P2047')[0];
  let runtime;
  if (duration && duration.unit.endsWith('/Q7727')) runtime = `${Math.round(Number(duration.amount))} min`;
  else if (duration && duration.unit.endsWith('/Q11574')) runtime = `${Math.round(Number(duration.amount) / 60)} min`;

  return {
    qid: id,
    name: cleanTitle(pickText(ent.labels, lang)),
    englishName: cleanTitle(pickText(ent.labels, 'en')),
    description: pickText(ent.descriptions, lang),
    released: released && released.iso,
    year: released && released.iso.slice(0, 4),
    endYear: ended && ended.iso.slice(0, 4),
    runtime,
    genres: names(allClaims(ent, 'P136').map((v) => v.id)),
    director: names(allClaims(ent, 'P57').map((v) => v.id)),
    writer: names(allClaims(ent, 'P58').map((v) => v.id).slice(0, 5)),
    cast: names(allClaims(ent, 'P161').map((v) => v.id).slice(0, 15)),
    country: names(allClaims(ent, 'P495').map((v) => v.id)),
    tvmazeId: claims(ent, 'P8600')[0],
    wikipedia: ent.sitelinks && (ent.sitelinks[`${lang}wiki`] || ent.sitelinks.enwiki),
  };
}

// Everything Wikidata knows about a title, already labelled in `lang`.
async function details(imdb, type, lang) {
  const id = await itemForImdb(imdb, type);
  if (!id) return null;
  const ent = await entity(id);
  if (!ent) return null;
  const labels = await labelsFor(labelIds(ent), lang).catch(() => ({}));
  return detailsFrom(id, ent, type, lang, labels);
}

// Wikidata items for many IMDb ids in one query: { tt: Qid }, preferring an
// item of the title's own type. Used by the snapshot build.
async function itemsForImdbs(titles) {
  const out = {};
  const ids = [...new Set(titles.map((t) => t.imdb))].filter((x) => /^tt\d+$/.test(x));
  const typeOf = new Map(titles.map((t) => [t.imdb, t.type]));
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await sparql(
      `SELECT ?imdb ?item ?cls WHERE {
        VALUES ?imdb { ${ids.slice(i, i + 200).map((x) => `"${x}"`).join(' ')} }
        ?item wdt:P345 ?imdb. OPTIONAL { ?item wdt:P31 ?cls. }
      }`,
      3600,
      60000
    );
    for (const r of rows) {
      const imdb = r.imdb.value;
      const wanted = new Set(CLASSES[typeOf.get(imdb)] || []);
      const fits = r.cls && wanted.has(qid(r.cls.value));
      if (!out[imdb] || (fits && !out[imdb].fits)) out[imdb] = { id: qid(r.item.value), fits };
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.id]));
}

// Details for many titles in every language, for the snapshot build:
// one item lookup per 200 titles, one entity download per title and one
// label query per language per batch. Returns { byLang: { lang: { tt:
// details } }, none: Set of ids Wikidata has no item for }. A title whose
// entity or labels failed is in neither, so the next run tries it again.
async function detailsMany(titles, langs) {
  const qids = await itemsForImdbs(titles);
  const none = new Set(titles.map((t) => t.imdb).filter((x) => !qids[x]));
  const ents = [];
  for (const t of titles) {
    const id = qids[t.imdb];
    if (!id) continue;
    const ent = await entity(id).catch(() => null);
    if (ent) ents.push({ ...t, id, ent });
  }
  const byLang = {};
  for (const lang of langs) {
    byLang[lang] = {};
    for (let i = 0; i < ents.length; i += 40) {
      const batch = ents.slice(i, i + 40);
      const labels = await labelsFor(batch.flatMap((x) => labelIds(x.ent)), lang, 30000).catch(() => null);
      if (!labels) continue;
      for (const x of batch) byLang[lang][x.imdb] = detailsFrom(x.id, x.ent, x.type, lang, labels);
    }
  }
  return { byLang, none };
}

// Every film and series with an IMDb id, for the search index:
// [{ q: 'Q..', t: 'tt..', s: Wikipedia editions, series }], one per IMDb id.
// One plain query per class: with all classes in one, the query service runs
// into its 60 s limit.
async function allTitles() {
  const byId = new Map();
  const asked = ['movie', 'series'].flatMap((type) => CLASSES[type].map((c) => [type, c]));
  for (const [type, c] of asked) {
    const ask = () =>
      sparql(`SELECT ?i ?t ?s WHERE { ?i wdt:P31 wd:${c}; wdt:P345 ?t; wikibase:sitelinks ?s. }`, 0, 60000, false);
    const rows = await ask().catch(ask); // one retry; a missing class fails the whole list
    for (const r of rows) {
      const t = r.t.value;
      if (!/^tt\d{7,9}$/.test(t)) continue;
      const x = { q: qid(r.i.value), t, s: Number(r.s.value), series: type === 'series' };
      const old = byId.get(t);
      // Two items for one id: the better known one.
      if (!old || x.s > old.s) byId.set(t, x);
    }
  }
  // One item can carry two IMDb ids; its facts are stored once per item.
  const byItem = new Map();
  for (const x of byId.values()) if (!byItem.has(x.q)) byItem.set(x.q, x);
  return [...byItem.values()];
}

// What the search index needs to know about many items, in one query:
// Map of Qid -> { en, he, mul, title, other: [names], year, end, genres:
// [Qids], indian }.
async function titleFacts(qids) {
  const rows = await sparql(
    `SELECT ?i ?k ?v WHERE {
      VALUES ?i { ${qids.map((q) => 'wd:' + q).join(' ')} }
      { ?i rdfs:label ?v FILTER(LANG(?v) IN ("en", "he", "mul")) BIND("label" AS ?k) }
      UNION { ?i skos:altLabel ?v FILTER(LANG(?v) IN ("en", "he")) BIND("other" AS ?k) }
      UNION { ?i wdt:P1476 ?v BIND("title" AS ?k) }
      UNION { ?i wdt:P577|wdt:P580 ?v BIND("from" AS ?k) }
      UNION { ?i wdt:P582 ?v BIND("end" AS ?k) }
      UNION { ?i wdt:P136|wdt:P31 ?v BIND("genre" AS ?k) }
      UNION { ?i wdt:P495|wdt:P364 ?v VALUES ?v { wd:Q668 ${INDIAN_LANGS.map((q) => 'wd:' + q).join(' ')} } BIND("indian" AS ?k) }
    }`,
    0,
    60000,
    false
  );
  const out = new Map(qids.map((q) => [q, { other: [], genres: [] }]));
  for (const r of rows) {
    const f = out.get(qid(r.i.value));
    const v = r.v.value;
    const k = r.k.value;
    if (!f) continue;
    if (k === 'label') f[r.v['xml:lang']] = cleanTitle(v);
    else if (k === 'other') f.other.push(cleanTitle(v));
    else if (k === 'title') f.title = f.title || cleanTitle(v);
    else if (k === 'genre') f.genres.push(qid(v));
    else if (k === 'indian') f.indian = true;
    else {
      const y = /^\d{4}-/.test(v) ? Number(v.slice(0, 4)) : 0; // "unknown value" has no year
      if (y && k === 'from') f.year = Math.min(f.year || y, y);
      if (y && k === 'end') f.end = Math.max(f.end || y, y);
    }
  }
  return out;
}

// Map Wikipedia article titles (of the `wiki` language edition) to films and
// series in one query: { 'Title': { imdb, qid, name, year, type } }.
async function itemsForWikiTitles(titles, wiki, lang) {
  if (!titles.length) return {};
  const film = new Set(FILM_CLASSES);
  const classes = [...FILM_CLASSES, ...SERIES_CLASSES].map((c) => 'wd:' + c).join(' ');
  const rows = await sparql(
    `SELECT ?title ?item ?cls ?imdb ?label ?date ?end ?genre WHERE {
      VALUES ?title { ${titles.map((t) => str(t) + '@' + wiki).join(' ')} }
      ?article schema:name ?title; schema:isPartOf <https://${wiki}.wikipedia.org/>; schema:about ?item.
      VALUES ?cls { ${classes} }
      ?item wdt:P31 ?cls; wdt:P345 ?imdb. FILTER(STRSTARTS(?imdb, "tt"))
      OPTIONAL { ?item wdt:P577|wdt:P580 ?date. }
      OPTIONAL { ?item wdt:P582 ?end. }
      OPTIONAL { ?item wdt:P136 ?genre. }
      ${labelClause(lang)}
    }`,
    6 * 3600,
    45000 // hundreds of titles: slower than the default deadline
  );
  const byImdb = new Map(dedupeRows(rows).map((x) => [x.imdb, x]));
  // Genres: P136 values plus classes (P31), so "anime television series"
  // and "animated film" match their genre filters.
  const genresOf = new Map();
  for (const r of rows) {
    const set = genresOf.get(r.imdb.value) || new Set();
    set.add(qid(r.cls.value));
    if (r.genre) set.add(qid(r.genre.value));
    genresOf.set(r.imdb.value, set);
  }
  const out = {};
  for (const r of rows) {
    const x = byImdb.get(r.imdb.value);
    if (!x || out[r.title.value]) continue;
    out[r.title.value] = {
      ...x,
      type: film.has(qid(r.cls.value)) ? 'movie' : 'series',
      genres: [...genresOf.get(r.imdb.value)],
    };
  }
  return out;
}

// Brand New films: English Wikipedia's "<year> films" category (this year,
// and last year in January), then the members' release dates, IMDb ids and
// sitelinks in batches. A date-range query over all films times out; the
// category is small (2,000-3,000 a year) and current. Films released in the
// last `days` days, best known first (sitelinks).
async function newFilms(lang, days = 30) {
  const now = new Date();
  const from = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const to = now.toISOString().slice(0, 10);
  const years = [...new Set([from.slice(0, 4), to.slice(0, 4)])];
  const members = [];
  for (const y of years) {
    const rows = await sparql(
      `SELECT ?item WHERE { SERVICE wikibase:mwapi {
        bd:serviceParam wikibase:endpoint "en.wikipedia.org"; wikibase:api "Generator";
                        mwapi:generator "categorymembers"; mwapi:gcmtitle "Category:${y} films";
                        mwapi:gcmlimit "max"; mwapi:gcmnamespace "0" .
        ?item wikibase:apiOutputItem mwapi:item. } }`,
      12 * 3600,
      60000
    );
    for (const r of rows) if (r.item) members.push(qid(r.item.value));
  }
  const out = [];
  const ids = [...new Set(members)];
  for (let i = 0; i < ids.length; i += 300) {
    const rows = await sparql(
      `SELECT ?item ?imdb ?label ?date ?links ?genre WHERE {
        VALUES ?item { ${ids.slice(i, i + 300).map((x) => 'wd:' + x).join(' ')} }
        ?item wdt:P345 ?imdb; wdt:P577 ?date; wikibase:sitelinks ?links. FILTER(STRSTARTS(?imdb, "tt"))
        FILTER(?date >= "${from}T00:00:00Z"^^xsd:dateTime && ?date <= "${to}T23:59:59Z"^^xsd:dateTime)
        OPTIONAL { ?item wdt:P136|wdt:P31 ?genre. }
        ${labelClause(lang)}
      }`,
      12 * 3600,
      60000
    );
    const links = new Map(rows.map((r) => [r.imdb.value, Number(r.links.value)]));
    const genresOf = genreIdsByImdb(rows);
    for (const x of dedupeRows(rows)) out.push({ ...x, genres: genresOf.get(x.imdb) || [], links: links.get(x.imdb) });
  }
  // firstDate is exact (year-only dates read as Jan 1 and are dropped).
  return out
    .filter((x) => x.firstDate && x.firstDate >= from && x.firstDate <= to)
    .sort((a, b) => b.links - a.links);
}

module.exports = {
  newFilms,
  indianImdbs,
  genreYear,
  releasedBy,
  search,
  classics,
  labelsByImdb,
  details,
  detailsMany,
  allTitles,
  titleFacts,
  itemForImdb,
  itemsForWikiTitles,
};
