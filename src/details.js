// Prebuilt title details: what Wikidata knows about every title in the
// store and every well-known title of the search index (FAMOUS), one small file per title and language on the `data` branch:
//   snapshot/details/<lang>/<tt>.json   { type, mazeId, ...wikidata.details }
//   snapshot/details/<lang>/index.json  { tt: 'YYYY-MM-DD' built }
// A title page then needs no Wikidata query at all, so a crowd (or a
// flood) of visitors never reaches Wikidata. Titles outside the store, and
// ones not built yet, are still looked up live (addon.titleDetails).
//
// The build refreshes a title every REFRESH_DAYS, newest titles first,
// within a time budget, and carries the rest over from the previous run.
// The build date lives only in the index, so an unchanged title keeps the
// same file and the data branch barely grows.

const fs = require('node:fs');
const path = require('node:path');
const wikidata = require('./wikidata');
const tvmaze = require('./tvmaze');

const REFRESH_DAYS = 30;
const BATCH = 50;
// Wikipedia editions (searchindex fame) from which a title is built ahead,
// and the lower mark at which a built one is let go, so a title on the edge
// doesn't come and go.
const FAMOUS = 10;
const FAMOUS_KEEP = 7;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function readIndex(dir, lang) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'details', lang, 'index.json'), 'utf8'));
  } catch {
    return {};
  }
}

// Newest a title was seen in any list, for ordering ('' when never).
function lastSeen(e) {
  return Object.values(e.seen || {}).sort().pop() || '';
}

// Which titles to (re)build, most wanted first: never built, newest seen
// first; then built more than REFRESH_DAYS ago, oldest first.
function due(titles, indexes, now = today()) {
  const cutoff = new Date(Date.parse(now) - REFRESH_DAYS * 86400000).toISOString().slice(0, 10);
  const fresh = [];
  const stale = [];
  for (const e of Object.values(titles)) {
    const built = indexes.map((ix) => ix[e.id] || '');
    const oldest = built.sort()[0];
    if (!oldest) fresh.push(e);
    else if (oldest < cutoff) stale.push({ e, oldest });
  }
  fresh.sort((a, b) => lastSeen(b).localeCompare(lastSeen(a)) || (b.fame || 0) - (a.fame || 0));
  stale.sort((a, b) => a.oldest.localeCompare(b.oldest));
  return [...fresh, ...stale.map((x) => x.e)];
}

// TVmaze show id for a series: a number, null when TVmaze has none,
// undefined when the lookup failed (then the add-on looks it up live).
async function mazeId(imdb) {
  try {
    const show = await tvmaze.showByImdb(imdb);
    return show ? show.id : null;
  } catch {
    return undefined;
  }
}

// Builds and carries over the details files for `langs`.
// `store` is the title store ({ tt: entry }); `famous` the search index's
// rows (harvest.js), or null when there are none today, and then every file
// already built stays. budgetMs bounds the run.
async function buildAll(langs, store, famous, previousDir, outDir, budgetMs, log = () => {}) {
  const started = Date.now();
  const titles = { ...store };
  const keep = new Set(Object.keys(store));
  for (const r of famous || []) {
    if (r.fame >= FAMOUS_KEEP) keep.add(r.t);
    if (r.fame >= FAMOUS && !titles[r.t]) titles[r.t] = { id: r.t, type: r.series ? 'series' : 'movie', fame: r.fame };
  }
  const indexes = {};
  for (const lang of langs) {
    const dir = path.join(outDir, 'details', lang);
    fs.mkdirSync(dir, { recursive: true });
    const prev = previousDir ? readIndex(previousDir, lang) : {};
    indexes[lang] = {};
    // Carry over every title still wanted.
    for (const [id, date] of Object.entries(prev)) {
      if (famous && !keep.has(id)) continue;
      const from = path.join(previousDir, 'details', lang, `${id}.json`);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, `${id}.json`));
      indexes[lang][id] = date;
    }
  }
  // Built ones between the two marks are refreshed in their turn as well.
  for (const r of famous || []) {
    if (!titles[r.t] && indexes[langs[0]][r.t]) titles[r.t] = { id: r.t, type: r.series ? 'series' : 'movie', fame: r.fame };
  }
  const todo = due(titles, langs.map((l) => indexes[l]));
  let built = 0;
  let missing = 0;
  for (let i = 0; i < todo.length && Date.now() - started < budgetMs; i += BATCH) {
    const batch = todo.slice(i, i + BATCH).map((e) => ({ imdb: e.id, type: e.type }));
    let result;
    try {
      result = await wikidata.detailsMany(batch, langs);
    } catch (err) {
      log(`batch at ${i} failed: ${err.message}`);
      continue;
    }
    const mazes = {};
    for (const t of batch) {
      if (t.type === 'series' && !result.none.has(t.imdb)) mazes[t.imdb] = await mazeId(t.imdb);
    }
    for (const lang of langs) {
      for (const t of batch) {
        const d = result.byLang[lang][t.imdb];
        if (d) {
          const file = { type: t.type, ...d };
          if (t.type === 'series' && mazes[t.imdb] !== undefined) file.mazeId = mazes[t.imdb];
          fs.writeFileSync(path.join(outDir, 'details', lang, `${t.imdb}.json`), JSON.stringify(file));
          indexes[lang][t.imdb] = today();
        } else if (result.none.has(t.imdb)) {
          // Not on Wikidata: no file (the add-on asks live), retried in a month.
          fs.rmSync(path.join(outDir, 'details', lang, `${t.imdb}.json`), { force: true });
          indexes[lang][t.imdb] = today();
        }
      }
    }
    built += batch.length - result.none.size;
    missing += result.none.size;
  }
  for (const lang of langs) {
    fs.writeFileSync(path.join(outDir, 'details', lang, 'index.json'), JSON.stringify(indexes[lang]));
  }
  const total = Object.keys(titles).length;
  const done = Object.keys(indexes[langs[0]] || {}).length;
  return { built, missing, left: Math.max(0, todo.length - built - missing), done, total, ms: Date.now() - started };
}

module.exports = { buildAll, due, REFRESH_DAYS };
