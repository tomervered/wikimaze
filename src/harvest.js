// Collects every title for the search index (searchindex.js) during the
// daily build: films and series on Wikidata with an IMDb id, joined with
// TVmaze's show index.
//
// It keeps itself up to date without anyone's help:
//   - Every run asks Wikidata for the full list of ids (two queries), so new
//     titles come in and deleted ones go out within a day.
//   - Names, years and genres are asked for new titles at once, and for
//     1/REFRESH_DAYS of the rest each day, so changes arrive in turn and no
//     day is heavy.
//   - What was collected is kept in snapshot/titles.jsonl.gz for the next
//     run. A failed query leaves the previous data in place.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const wikidata = require('./wikidata');
const genres = require('./genres');
const tvmaze = require('./tvmaze');
const searchindex = require('./searchindex');

const SOURCE = 'titles.jsonl.gz';
const INDEX = 'index.bin.zst';
const OLD_INDEX = 'index.bin.gz'; // 0.3.0's, kept until a build succeeds
const INFO = 'index.json';
const REFRESH_DAYS = 14;
const BATCH = 800;
const MAX_OTHER_NAMES = 6;
// A list of ids this much shorter than yesterday's is a broken answer.
const SHRINK_LIMIT = 0.9;

const dayNumber = () => Math.floor(Date.now() / 86400000);

function readSource(dir) {
  try {
    const text = zlib.gunzipSync(fs.readFileSync(path.join(dir || '', SOURCE))).toString();
    return new Map(text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.q, r]));
  } catch {
    return new Map();
  }
}

// Titles to ask about today, best known first: ones never asked (or asked
// under another IMDb id), then today's share of the rest.
function due(ids, known, day) {
  const fresh = [];
  const turn = [];
  for (const x of ids) {
    const r = known.get(x.q);
    if (!r || r.t !== x.t) fresh.push(x);
    else if (r.u !== day && (Number(x.q.slice(1)) % REFRESH_DAYS === day % REFRESH_DAYS || day - r.u > 2 * REFRESH_DAYS)) turn.push(x);
  }
  const famous = (a, b) => b.s - a.s;
  return [...fresh.sort(famous), ...turn.sort(famous)];
}

const same = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();

// One title's facts (wikidata.titleFacts) as a stored record.
function record(id, f, day) {
  const en = f.en || f.mul || f.title || f.he;
  if (!en) return { q: id.q, t: id.t, u: day }; // no name yet: not searchable
  const al = [];
  for (const n of [f.title, f.mul, ...f.other]) {
    if (n && !same(n, en) && !same(n, f.he) && !al.some((x) => same(x, n))) al.push(n);
  }
  const r = { q: id.q, t: id.t, u: day, en };
  if (f.he && f.he !== en) r.he = f.he;
  if (al.length) r.al = al.slice(0, MAX_OTHER_NAMES);
  if (f.year) r.y = f.year;
  if (f.end) r.end = f.end;
  const g = genres.keysFor({ ids: f.genres });
  if (g.length) r.g = g;
  if (f.indian) r.in = 1;
  return r;
}

const MAZE_IMAGE = /\/medium_portrait\/(.+)$/;

// Index rows: the stored records with fame, joined with TVmaze's shows by
// IMDb id. TVmaze wins for a show's genres, years and picture, as on title
// pages. Shows only TVmaze has are added.
function rows(ids, known, shows) {
  const out = new Map();
  for (const x of ids) {
    const r = known.get(x.q);
    if (!r || !r.en || r.t !== x.t) continue;
    out.set(x.t, { t: x.t, series: x.series, fame: x.s, wiki: x.s, en: r.en, he: r.he, al: r.al, y: r.y, end: r.end, g: r.g, in: r.in });
  }
  for (const s of shows) {
    const t = s.externals && s.externals.imdb;
    if (!/^tt\d{7,9}$/.test(t || '') || !s.name) continue;
    const r = out.get(t) || { t, fame: 0, en: s.name, al: [] };
    // TVmaze lists some TV films Wikidata files under films: they stay films.
    if (out.has(t) && !r.series) continue;
    r.series = true;
    // TVmaze's weight (0 to 100) on the scale of Wikipedia editions: 100 is
    // about 33, 50 about 8.
    r.fame = Math.max(r.fame, Math.round((s.weight || 0) ** 2 / 300));
    if (!same(s.name, r.en) && !(r.al || []).some((n) => same(n, s.name))) r.al = [...(r.al || []), s.name];
    if (s.premiered) r.y = Number(s.premiered.slice(0, 4));
    r.end = s.ended ? Number(s.ended.slice(0, 4)) : undefined;
    r.running = s.status === 'Running' || undefined;
    const g = genres.keysFor({ maze: s.genres || [] });
    if (g.length) r.g = g;
    if (tvmaze.isIndian(s)) r.in = 1;
    const img = MAZE_IMAGE.exec((s.image && s.image.medium) || '');
    if (img) r.img = img[1];
    r.maze = s.id;
    out.set(t, r);
  }
  return [...out.values()];
}

// The title store's titles (store.js) that `list` lacks: ones without a film
// or series class on Wikidata, or newer than today's list of ids.
//   stores: { en: { tt: entry }, he: { tt: entry } }
function storeOnly(list, stores) {
  const have = new Set(list.map((r) => r.t));
  const out = new Map();
  for (const [lang, titles] of Object.entries(stores)) {
    for (const e of Object.values(titles)) {
      if (have.has(e.id) || !/^tt\d+$/.test(e.id)) continue;
      const [, start, dash, end] = /^(\d{4})(-?)(\d{4})?/.exec(e.releaseInfo || '') || [];
      const r = out.get(e.id) || {
        t: e.id,
        series: e.type === 'series',
        fame: 0,
        en: e.en || e.name,
        y: Number(start) || e.year,
        end: Number(end) || undefined,
        running: Boolean(dash && !end) || undefined,
        g: e.g,
        in: e.in ? 1 : undefined,
      };
      if (lang === 'he' && e.name !== r.en) r.he = e.name;
      out.set(e.id, r);
    }
  }
  return [...out.values()];
}

// Facts for a batch; one too heavy for the query service goes in halves.
async function askFacts(qids) {
  try {
    return await wikidata.titleFacts(qids);
  } catch (err) {
    if (qids.length < 2) throw err;
    const half = Math.ceil(qids.length / 2);
    const first = await wikidata.titleFacts(qids.slice(0, half));
    return new Map([...first, ...(await wikidata.titleFacts(qids.slice(half)))]);
  }
}

// Runs the harvest: reads previousDir, writes the three files to outDir.
// `stores` are the title stores of this build, by language.
// Returns the index rows, or null on failure: then the previous files are
// carried over.
async function build(previousDir, outDir, budgetMs, stores = {}, log = () => {}) {
  const started = Date.now();
  const day = dayNumber();
  const known = readSource(previousDir);
  try {
    const ids = await wikidata.allTitles();
    if (ids.length < known.size * SHRINK_LIMIT) throw new Error(`only ${ids.length} ids, had ${known.size}`);
    const todo = due(ids, known, day);
    let asked = 0;
    let failed = 0;
    for (let i = 0; i < todo.length && Date.now() - started < budgetMs && failed < 5; i += BATCH) {
      const batch = todo.slice(i, i + BATCH);
      try {
        const facts = await askFacts(batch.map((x) => x.q));
        for (const x of batch) known.set(x.q, record(x, facts.get(x.q) || { other: [], genres: [] }, day));
        asked += batch.length;
        failed = 0;
      } catch (err) {
        failed++; // the batch keeps its place for the next run
        log(`facts at ${i}: ${err.message}`);
      }
    }
    const shows = await tvmaze.allShowsOnce().catch((err) => {
      log(`TVmaze: ${err.message}`);
      return null;
    });
    // Without TVmaze the index would lose shows: keep yesterday's index.
    if (!shows || !shows.length) throw new Error('no TVmaze index');
    const list = rows(ids, known, shows);
    list.push(...storeOnly(list, stores));
    const keep = new Set(ids.map((x) => x.q));
    const source = [...known.values()].filter((r) => keep.has(r.q)).map((r) => JSON.stringify(r)).join('\n');
    const file = searchindex.encode(list);
    await searchindex.open(file); // never publish a file that can't be opened
    fs.writeFileSync(path.join(outDir, SOURCE), zlib.gzipSync(source));
    fs.writeFileSync(path.join(outDir, INDEX), file);
    fs.writeFileSync(path.join(outDir, INFO), JSON.stringify({ built: new Date().toISOString(), titles: list.length, waiting: todo.length - asked }));
    log(`${list.length} titles, ${asked} asked, ${todo.length - asked} waiting, ${(file.length / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 60000).toFixed(1)} min`);
    return list;
  } catch (err) {
    log(`FAILED (${err.message}); keeping the previous index`);
    for (const f of [SOURCE, INDEX, OLD_INDEX, INFO]) {
      const from = path.join(previousDir || '', f);
      if (previousDir && fs.existsSync(from)) fs.copyFileSync(from, path.join(outDir, f));
    }
    return null;
  }
}

module.exports = { build, due, record, rows, storeOnly, INDEX, REFRESH_DAYS };
