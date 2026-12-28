// Stremio add-on logic: manifest, catalogs and meta, merging Wikidata and
// TVmaze. Every title is keyed by its IMDb id (tt...), so stream add-ons
// match it and the same title never shows up twice.

const pkg = require('../package.json');
const wikidata = require('./wikidata');
const tvmaze = require('./tvmaze');
const genres = require('./genres');
const { REGIONS } = require('./trending');
const lists = require('./lists');
const snapshot = require('./snapshot');
const store = require('./store');
const pools = require('./pools');

const PAGE = 100;

// Images are linked, never copied. Movies get Stremio's public metahub
// artwork (keyed by IMDb id); series use TVmaze's own images.
const metahub = (kind, imdb, size = 'medium') =>
  `https://images.metahub.space/${kind}/${size}/${imdb}/img`;

function genreExtra(type, lang, source) {
  return { name: 'genre', options: genres.options(type, lang, source) };
}

// Lists a viewer can switch on or off on the install page; the letters go in
// the install link ("he.tc" = Trending and Classics, Hebrew). No letters =
// DEFAULT_FLAGS.
const LIST_FLAGS = {
  t: 'wikimaze-trending',
  v: 'wikimaze-hot',
  n: 'wikimaze-new',
  c: ['wikimaze-popular', 'wikimaze-classics'],
  a: 'wikimaze-airing',
};
const DEFAULT_FLAGS = 'tvnca';

function manifest(lang, lists = null, region = null) {
  let m = fullManifest(lang);
  if (region && REGIONS.includes(region)) {
    m = { ...m, id: `${m.id}-${region}`, name: `${m.name} ${region.toUpperCase()}` };
  }
  const flags = lists || DEFAULT_FLAGS;
  const keep = new Set([...flags].flatMap((f) => [].concat(LIST_FLAGS[f] || [])));
  const catalogs = m.catalogs.filter((c) => keep.has(c.id));
  // Every list finds the same titles, and Stremio asks each searchable list
  // on its own: only the first film list and the first series list take part,
  // so a search costs two requests, not nine.
  const first = new Set(m.types.map((t) => catalogs.find((c) => c.type === t)));
  const shown = catalogs.map((c) => (first.has(c) ? c : { ...c, extra: c.extra.filter((e) => e.name !== 'search') }));
  return lists
    ? { ...m, id: `${m.id}.${[...lists].sort().join('')}`, catalogs: shown }
    : { ...m, catalogs: shown };
}

function fullManifest(lang) {
  const suffix = lang === 'en' ? '' : ` (${lang})`;
  // Every list can be filtered by genre and year in Discover. manifest()
  // leaves search on one list per type.
  const extras = (type, source) => [
    genreExtra(type, lang, source),
    { name: 'year', options: store.yearOptions() },
    { name: 'search' },
    { name: 'skip' },
  ];
  const list = (type, id, name, source) => ({ type, id, name, extra: extras(type, source) });
  return {
    id: 'community.wikimaze' + (lang === 'en' ? '' : '.' + lang),
    version: pkg.version,
    name: 'WikiMaze' + suffix,
    description:
      'Movie and series details from Wikidata (CC0) and TVmaze (CC BY-SA), titles in your language. ' +
      'Search ends with "!" to ask Wikidata and TVmaze directly. ' +
      'TV data from TVmaze.com, licensed CC BY-SA 4.0.',
    logo: undefined,
    resources: ['catalog', { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt'] }],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [
      // Stremio adds the type to each name ("Trending movies"), so names
      // carry no type. Movies first, then series.
      // Surging movies: Wikipedia readership climb, a PLACEHOLDER source
      // (see trending.js). Surging series: TVmaze, shows with a new
      // episode in the last two days by TVmaze's popularity weight.
      list('movie', 'wikimaze-trending', 'Trending'),
      list('movie', 'wikimaze-hot', 'Surging'),
      list('movie', 'wikimaze-new', 'Brand New'),
      list('movie', 'wikimaze-popular', 'Classics'),
      list('series', 'wikimaze-trending', 'Trending'),
      list('series', 'wikimaze-hot', 'Surging', 'tvmaze'),
      list('series', 'wikimaze-new', 'Brand New', 'tvmaze'),
      list('series', 'wikimaze-classics', 'Classics'),
      list('series', 'wikimaze-airing', 'Airing now', 'tvmaze'),
      // The whole title store ("wikimaze-library") is not a Stremio row;
      // apps reach it through /api/search (see server.js).
    ],
    behaviorHints: { configurable: true },
  };
}

function moviePreview(row) {
  return {
    id: row.imdb,
    type: 'movie',
    name: row.name,
    poster: metahub('poster', row.imdb),
    releaseInfo: row.year,
  };
}

function seriesPreview(show, name) {
  const imdb = show.externals && show.externals.imdb;
  return {
    id: imdb,
    type: 'series',
    name: name || show.name,
    poster: tvmaze.image(show.image, 'medium') || metahub('poster', imdb),
    releaseInfo: show.premiered ? show.premiered.slice(0, 4) : undefined,
    genres: show.genres,
  };
}

function wikidataSeriesPreview(r) {
  return { id: r.imdb, type: 'series', name: r.name, poster: metahub('poster', r.imdb), releaseInfo: r.year };
}

async function localNames(imdbs, lang) {
  if (lang === 'en') return {};
  try {
    return await wikidata.labelsByImdb(imdbs, lang);
  } catch {
    return {}; // fall back to TVmaze's own names
  }
}

// Whole lists built at request time, when no snapshot is available. Kept
// per instance so paging through a list doesn't rebuild it.
const built = new Map(); // "lang/type/id" -> { expires, promise }
const LIVE_TTL = 3 * 3600 * 1000;

function liveList(type, id, lang, region) {
  const key = `${lang}/${type}/${id}${region ? '@' + region : ''}`;
  const hit = built.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const promise = lists.build(type, id, lang, region);
  built.set(key, { expires: Date.now() + LIVE_TTL, promise });
  promise.catch(() => built.delete(key));
  return promise;
}

// Fewer stored matches than this and All titles adds live results.
const LIVE_BELOW = 20;
// All titles asks live unless the store alone has a full page of matches.
const ALL_TITLES_LIVE_BELOW = 100;

// Few stored matches: add Wikidata and TVmaze results after them, so a
// search never finds less than it did before the store existed. Live
// results carry no genre or year, so a filtered search stays in the store.
async function withLive(rows, type, q, lang, filters, below = LIVE_BELOW) {
  if (rows.length >= below || filters.genre || filters.from || filters.to) return { rows, source: 'store' };
  const extra = await live(type, q, lang, filters.india).catch(() => []);
  const have = new Set(rows.map((x) => x.id));
  const more = extra.filter((x) => x.id && !have.has(x.id));
  return { rows: [...rows, ...more], source: rows.length ? 'store+live' : 'live' };
}

// "breaking bad!" forces a live search; the "!" is dropped.
function parseQuery(raw) {
  const q = String(raw || '').trim();
  const forced = /^!|!$/.test(q);
  return { q: q.replace(/^!+|!+$/g, '').trim(), forced };
}

function genreSource(type, id) {
  return id === 'wikimaze-airing' || (type === 'series' && (id === 'wikimaze-hot' || id === 'wikimaze-new'))
    ? 'tvmaze'
    : 'wikidata';
}

// Live search on Wikidata and TVmaze.
function live(type, q, lang, india = false) {
  return type === 'movie' ? searchMovies(q, lang, india) : searchSeries(q, lang, india);
}

// Search in the index of every title (searchindex.js), or null when there is
// no index (then the caller asks the sources live). No match is an answer
// too: the index has what Wikidata and TVmaze have, a day old at most, so
// nonsense searches never reach them. A query ending in "!" still does.
// The build puts the store's titles in the index too, so the store itself is
// not needed here.
async function indexSearch(q, lang, filters) {
  const ix = await snapshot.searchIndex(lang);
  return ix && ix.search(q, { ...filters, lang });
}

// Rows for one catalog: a list (or the whole store) filtered by genre, year
// and search text. Shared by Stremio catalogs and the JSON search API.
//   returns { rows: store entries or previews, source: 'store' | 'live' }
async function findAll(type, id, extra, lang, region = null) {
  const india = region === 'in';
  const { q, forced } = parseQuery(extra.search);
  // 'wikimaze-live' / 'wikimaze-search': ids older installs may still ask for.
  if (id === 'wikimaze-live' || id === 'wikimaze-search') {
    return { rows: q ? await live(type, q, lang, india) : [], source: 'live' };
  }
  if (q && forced) return { rows: await live(type, q, lang, india), source: 'live' };

  const genre = genres.lookup(type, extra.genre, lang, genreSource(type, id)) ||
    (extra.genre && genres.byKey(extra.genre));
  if (extra.genre && !genre) return { rows: [], source: 'store' };
  const years = store.yearRange(extra.year);
  const filters = {
    type,
    q,
    genre: genre && genre.key,
    from: extra.from ? Number(extra.from) : years && years[0],
    to: extra.to ? Number(extra.to) : years && years[1],
  };

  const known = id === 'wikimaze-library' || lists.LISTS.includes(`${type}/${id}`);
  if (q && known) {
    const rows = await indexSearch(q, lang, { ...filters, india });
    if (rows) return { rows, source: 'store' };
  }

  if (id === 'wikimaze-library') {
    const titles = await snapshot.titles(lang);
    if (!titles) return { rows: q ? await live(type, q, lang, india) : [], source: 'live' };
    const rows = store.query(titles, filters);
    // All titles is the search engine: saved matches first, then every
    // Wikidata/TVmaze match not saved yet (unless genre/year filters are
    // on, which live results can't honour).
    return q ? withLive(rows, type, q, lang, { ...filters, india }, ALL_TITLES_LIVE_BELOW) : { rows, source: 'store' };
  }

  if (!lists.LISTS.includes(`${type}/${id}`)) return { rows: [], source: 'store' };
  // A region changes only Trending; the other lists are the same everywhere.
  const r = id === 'wikimaze-trending' && REGIONS.includes(region) ? region : null;
  const all = (await snapshot.list(type, id, lang, r)) || (await liveList(type, id, lang, r)) || [];
  const byId = Object.fromEntries(all.map((x) => [x.id, { ...x, year: x.year || parseInt(x.releaseInfo, 10) || undefined }]));
  const rows = store.query(byId, { ...filters, ids: all.map((x) => x.id) });
  // A search in any list shows the list's own matches first, then Wikidata
  // and TVmaze matches when the list has fewer than LIVE_BELOW.
  if (q) return withLive(rows, type, q, lang, { ...filters, india });
  if (filters.genre) return withPool(rows, type, filters, lang, Number(extra.skip) || 0, india);
  return { rows, source: 'store' };
}

// Live years for one catalog request: as many as fit in this time (a
// year asked before is cached and costs nothing), at most LIVE_YEARS_MAX.
// A page is never left empty while years remain: Stremio stops scrolling
// at an empty page.
const LIVE_BUDGET_MS = 8000;
const LIVE_YEARS_MAX = 15;

// A genre filter never runs dry: after the list's own titles of the genre
// come the genre's pool from WikiMaze's data (see pools.js), then, for
// films, older years asked live as the viewer scrolls past the stored ones.
async function withPool(rows, type, filters, lang, skip, india) {
  const { items, deepest } = pools.entries(await snapshot.pool(type, filters.genre, lang));
  const have = new Set(rows.map((x) => x.id));
  const byId = Object.fromEntries(items.filter((x) => !have.has(x.id)).map((x) => [x.id, x]));
  const out = [...rows, ...store.query(byId, { ...filters, ids: Object.keys(byId) })];
  for (const x of out) have.add(x.id);
  const shown = () => out.filter((x) => india || !x.in).length;
  const need = skip + PAGE + 1;
  // No stored pool at all means no snapshot either (tests, outages).
  if (!deepest || type !== 'movie' || shown() >= need) return { rows: out, source: 'store' };

  const genre = genres.byKey(filters.genre);
  const floor = Math.max(pools.OLDEST_YEAR, filters.from || 0);
  const until = Date.now() + LIVE_BUDGET_MS;
  let asked = 0;
  let source = 'store';
  for (let year = Math.min(deepest - 1, filters.to || Infinity); year >= floor && shown() < need && asked < LIVE_YEARS_MAX && (Date.now() < until || shown() <= skip); year--) {
    const got = await pools.movieYear(genre, year, lang, lists.fromWikidata, 500).catch(() => null);
    if (!got) break;
    asked++;
    source = 'store+live';
    for (const x of got) if (!have.has(x.id)) have.add(x.id) && out.push(x);
  }
  return { rows: out, source };
}

// Indian titles (store flag `in`, set by the snapshot build) are left out
// everywhere unless the install's region is India.
async function find(type, id, extra, lang, region = null) {
  const res = await findAll(type, id, extra, lang, region);
  if (region === 'in') return res;
  return { ...res, rows: res.rows.filter((x) => !x.in) };
}

// A page of a list as the build cut it, or null when the request filters or
// searches, or the build has no such file. Region India sees more titles, and
// only its own Trending list is cut that way.
async function readyPage(type, id, extra, lang, region, skip) {
  if (extra.search || extra.genre || extra.year || skip < 0 || skip % PAGE) return null;
  if (!lists.LISTS.includes(`${type}/${id}`)) return null;
  const r = id === 'wikimaze-trending' && REGIONS.includes(region) ? region : null;
  if (region === 'in' && !r) return null;
  return snapshot.page(type, id, lang, r, skip / PAGE);
}

async function catalog(type, id, extra, lang, region = null) {
  const skip = Number(extra.skip) || 0;
  const ready = await readyPage(type, id, extra, lang, region, skip);
  if (ready) return ready;
  const { rows } = await find(type, id, extra, lang, region);
  return rows.slice(skip, skip + PAGE).map((x) => (x.poster !== undefined && x.g !== undefined ? store.preview(x) : x));
}

async function searchMovies(q, lang, india = false) {
  const rows = await wikidata.search('movie', q, lang);
  return rows.filter((r) => india || !r.indian).map(moviePreview);
}

async function searchSeries(q, lang, india = false) {
  // Both sources in parallel; one failing must not empty the results.
  const [maze, wd] = await Promise.all([
    tvmaze.search(q).catch(() => []),
    wikidata.search('series', q, lang).catch(() => []),
  ]);
  const out = new Map();
  const mazeWithImdb = maze.filter((s) => s.externals && s.externals.imdb && (india || !tvmaze.isIndian(s)));
  const indianWd = new Set(wd.filter((r) => r.indian).map((r) => r.imdb));
  const wdByImdb = new Map(wd.map((r) => [r.imdb, r]));
  const missing = mazeWithImdb.map((s) => s.externals.imdb).filter((x) => !wdByImdb.has(x));
  const names = await localNames(missing, lang);

  for (const s of mazeWithImdb) {
    const imdb = s.externals.imdb;
    if (out.has(imdb) || (!india && indianWd.has(imdb))) continue;
    const local = wdByImdb.get(imdb) || names[imdb];
    out.set(imdb, seriesPreview(s, lang === 'en' ? undefined : local && local.name));
  }
  for (const r of wd) {
    if (!out.has(r.imdb) && (india || !r.indian)) out.set(r.imdb, wikidataSeriesPreview(r));
  }
  return [...out.values()];
}

function joinDescription(...parts) {
  const seen = new Set();
  const kept = parts.filter((p) => p && !seen.has(p) && seen.add(p));
  return kept.length ? kept.join('\n\n') : undefined;
}

// The prebuilt details of a title (snapshot.details), when they are for
// this type; null otherwise.
async function prebuilt(imdb, type, lang) {
  const d = await snapshot.details(lang, imdb).catch(() => null);
  return d && d.type === type ? d : null;
}

async function movieMeta(imdb, lang) {
  const wd = (await prebuilt(imdb, 'movie', lang)) || (await wikidata.details(imdb, 'movie', lang));
  if (!wd || !wd.name) return null;
  return {
    id: imdb,
    type: 'movie',
    name: wd.name,
    poster: metahub('poster', imdb),
    background: metahub('background', imdb, 'large'),
    logo: metahub('logo', imdb),
    description: wd.description,
    releaseInfo: wd.year,
    released: wd.released,
    runtime: wd.runtime,
    genres: wd.genres,
    director: wd.director,
    writer: wd.writer,
    cast: wd.cast,
    country: wd.country.join(', ') || undefined,
    links: wikiLinks(wd),
    behaviorHints: { defaultVideoId: imdb },
  };
}

function wikiLinks(wd) {
  const links = [];
  if (wd.wikipedia && wd.wikipedia.url) {
    links.push({ name: 'Wikipedia', category: 'Wikipedia', url: wd.wikipedia.url });
  }
  links.push({ name: 'Wikidata', category: 'Wikidata', url: `https://www.wikidata.org/wiki/${wd.qid}` });
  return links;
}

async function seriesMeta(imdb, lang) {
  // Prebuilt details carry the TVmaze id too: no Wikidata query and only
  // one TVmaze call (episodes stay live, so new ones show up at once).
  const pre = await prebuilt(imdb, 'series', lang);
  const knownMaze = pre && pre.mazeId !== undefined;
  const [wd, found] = await Promise.all([
    pre || wikidata.details(imdb, 'series', lang).catch(() => null),
    knownMaze ? (pre.mazeId ? { id: pre.mazeId } : null) : tvmaze.showByImdb(imdb).catch(() => null),
  ]);
  let show = found;
  if (!show && wd && wd.tvmazeId) show = { id: wd.tvmazeId };
  const full = show ? await tvmaze.showFull(show.id).catch(() => null) : null;

  if (!full && !(wd && wd.name)) return null;

  const emb = (full && full._embedded) || {};
  const useLocal = lang !== 'en' && wd;
  const name = (useLocal && wd.name) || (full && full.name) || (wd && wd.name);

  const videos = (emb.episodes || [])
    .filter((e) => e.season != null && e.number != null)
    .map((e) => ({
      id: `${imdb}:${e.season}:${e.number}`,
      title: e.name || `Episode ${e.number}`,
      season: e.season,
      episode: e.number,
      released: e.airstamp || (e.airdate ? `${e.airdate}T00:00:00Z` : undefined),
      overview: tvmaze.stripHtml(e.summary),
      thumbnail: tvmaze.image(e.image, 'original'),
    }));

  const start = (full && full.premiered && full.premiered.slice(0, 4)) || (wd && wd.year);
  const end = full ? full.ended && full.ended.slice(0, 4) : wd && wd.endYear;
  const running = full ? full.status === 'Running' : !end;
  const releaseInfo = start ? (running ? `${start}-` : end && end !== start ? `${start}-${end}` : start) : undefined;

  const genres = useLocal && wd.genres.length ? wd.genres : (full && full.genres) || (wd && wd.genres) || [];
  const cast = (emb.cast || []).slice(0, 15).map((c) => c.person && c.person.name).filter(Boolean);

  const links = wd ? wikiLinks(wd) : [];
  if (full) links.push({ name: 'TVmaze', category: 'TVmaze', url: full.url });

  return {
    id: imdb,
    type: 'series',
    name,
    poster: (full && tvmaze.image(full.image, 'original')) || metahub('poster', imdb),
    background: (full && tvmaze.bestBackground(full)) || metahub('background', imdb, 'large'),
    logo: (full && tvmaze.bestLogo(full)) || metahub('logo', imdb),
    description: joinDescription(useLocal ? wd.description : undefined, full && tvmaze.stripHtml(full.summary), !full && wd && wd.description),
    releaseInfo,
    released: full && full.premiered ? `${full.premiered}T00:00:00Z` : wd && wd.released,
    runtime: full && (full.averageRuntime || full.runtime) ? `${full.averageRuntime || full.runtime} min` : wd && wd.runtime,
    genres,
    cast: cast.length ? cast : wd ? wd.cast : [],
    director: wd ? wd.director : [],
    country: full && full.network && full.network.country ? full.network.country.name : wd && wd.country.join(', ') || undefined,
    links,
    videos,
  };
}

async function meta(type, id, lang) {
  const imdb = id.split(':')[0];
  if (!/^tt\d+$/.test(imdb)) return null;
  if (type !== 'movie' && type !== 'series') return null;
  try {
    const full = await (type === 'movie' ? movieMeta(imdb, lang) : seriesMeta(imdb, lang));
    if (full) return full;
  } catch (err) {
    // Wikidata is often slow or busy for Vercel's servers. A title the store
    // knows still gets a basic page instead of an error.
    const basic = await storedMeta(type, imdb, lang);
    if (basic) return basic;
    throw err;
  }
  return storedMeta(type, imdb, lang);
}

// A short meta from the title store or the search index, marked `partial` so it is cached briefly.
async function storedMeta(type, imdb, lang) {
  const titles = await snapshot.titles(lang).catch(() => null);
  let e = titles && titles[imdb];
  if (!e) {
    const ix = await snapshot.searchIndex(lang).catch(() => null);
    e = ix && ix.get(imdb, lang);
  }
  if (!e || e.type !== type) return null;
  return {
    id: imdb,
    type,
    name: e.name,
    poster: e.poster || metahub('poster', imdb),
    background: metahub('background', imdb, 'large'),
    logo: metahub('logo', imdb),
    releaseInfo: e.releaseInfo,
    released: e.date ? `${e.date}T00:00:00.000Z` : undefined,
    genres: genres.all(lang).filter((g) => (e.g || []).includes(g.key)).map((g) => g.label),
    behaviorHints: type === 'movie' ? { defaultVideoId: imdb } : undefined,
    videos: type === 'series' ? [] : undefined,
    partial: true,
  };
}

module.exports = {
  PAGE,
  LIST_FLAGS,
  DEFAULT_FLAGS,
  find,
  parseQuery,
  manifest,
  catalog,
  meta,
  clearLists: () => built.clear(),
};
