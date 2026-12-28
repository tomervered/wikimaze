// Prebuilt lists and the title store, one JSON file per language:
//   { built, titles: { tt..: entry }, lists: { "type/id[@region]": [tt..] } }
// (see store.js). scripts/build-snapshot.js writes them and a GitHub Action
// publishes them to the repository's `data` branch once a day. The
// add-on reads the file from GitHub's CDN and keeps it in memory for hours,
// so a catalog request costs one download at most, never a Wikidata query.
// A row without filters needs only its page file (15 KB, not 5 MB).

const { getJson, USER_AGENT } = require('./http');
const searchindex = require('./searchindex');

const BASE =
  process.env.SNAPSHOT_URL || 'https://raw.githubusercontent.com/tomervered/wikimaze/data/snapshot';
// Seconds. The files change once a day; one that is missing may appear with
// the next build, so that is asked again sooner.
const TTL = 6 * 3600;
const PAGE_TTL = 3600;
const MISS_TTL = 10 * 60;

// The snapshot for `lang`, or null when there is none (or it can't be read
// within the time limit). Never throws.
async function load(lang) {
  if (process.env.SNAPSHOT_URL === 'off') return null;
  try {
    const data = await getJson(`${BASE}/${lang}.json`, { ttl: TTL, missTtl: MISS_TTL, timeout: 6000 });
    return data && data.lists ? data : null;
  } catch {
    return null;
  }
}

// The store's titles for `lang`, or null.
async function titles(lang) {
  const snap = await load(lang);
  return snap && snap.titles ? snap.titles : null;
}

// "type/id", or "type/id@region" for a regional Trending list.
const listKey = (type, id, region) => `${type}/${id}${region ? '@' + region : ''}`;

// Where page `n` of a list is, under the snapshot folder. The build
// (scripts/build-snapshot.js) writes there.
const pageFile = (lang, key, n) => `pages/${lang}/${key.replace('/', '-')}-${n}.json`;

// One list from the snapshot as store entries (preview shape plus g, year),
// or null. Regional Trending lists are stored under "type/id@region".
// Snapshots written before the store held whole items; both work.
async function list(type, id, lang, region = null) {
  const snap = await load(lang);
  const items = snap && snap.lists[listKey(type, id, region)];
  if (!Array.isArray(items)) return null;
  if (!snap.titles) return items;
  return items.map((tid) => snap.titles[tid]).filter(Boolean);
}

// Page `n` of a list without filters, as Stremio previews ready to send, or
// null when there is no such file (see store.pages).
async function page(type, id, lang, region, n) {
  if (process.env.SNAPSHOT_URL === 'off') return null;
  try {
    return await getJson(`${BASE}/${pageFile(lang, listKey(type, id, region), n)}`, { ttl: PAGE_TTL, missTtl: MISS_TTL, timeout: 3000 });
  } catch {
    return null;
  }
}

// One genre pool (see pools.js), or null. Read only when a genre filter
// needs it, and kept in memory like the snapshot.
async function pool(type, genre, lang) {
  if (process.env.SNAPSHOT_URL === 'off') return null;
  try {
    return await getJson(`${BASE}/pools/${lang}/${type}-${genre}.json`, { ttl: TTL, missTtl: MISS_TTL, timeout: 6000 });
  } catch {
    return null;
  }
}

// A title's prebuilt details (see details.js) in `lang`, or null when the
// build has none (not in the store, not built yet, or unreadable).
async function details(lang, imdb) {
  if (process.env.SNAPSHOT_URL === 'off' || !/^tt\d+$/.test(imdb)) return null;
  try {
    return await getJson(`${BASE}/details/${lang}/${imdb}.json`, { ttl: 6 * 3600, timeout: 3000 });
  } catch {
    return null;
  }
}

// The search index (searchindex.js), or null when `lang` has no names in it
// or the file can't be read; search then works as it did without one.
// Loaded on a server's first search and kept: later searches use the copy in
// memory, and one older than INDEX_TTL is replaced in the background, so
// nobody waits for that and a failed download changes nothing.
const INDEX_TTL = 6 * 3600 * 1000;
const INDEX_RETRY = 60 * 1000;
const INDEX_TIMEOUT = 8000;
let index = null;
let indexLoad = null;
let indexNext = 0; // when to ask for the file again

// The second is WikiMaze 0.3.0's, there until a build has made the first.
const INDEX_FILES = ['index.bin.zst', 'index.bin.gz'];

async function fetchIndex([name, ...older] = INDEX_FILES) {
  const res = await fetch(`${BASE}/${name}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(INDEX_TIMEOUT),
  });
  if (res.status === 404 && older.length) return fetchIndex(older);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return searchindex.open(Buffer.from(await res.arrayBuffer()));
}

async function searchIndex(lang) {
  if (process.env.SNAPSHOT_URL === 'off' || !searchindex.LANGS.includes(lang)) return null;
  if (!indexLoad && Date.now() >= indexNext) {
    indexLoad = fetchIndex()
      .then((ix) => {
        index = ix;
        indexNext = Date.now() + INDEX_TTL;
      })
      .catch((err) => {
        console.error(`search index: ${err.message}`);
        indexNext = Date.now() + INDEX_RETRY;
      })
      .finally(() => (indexLoad = null));
  }
  if (!index && indexLoad) await indexLoad;
  return index;
}

module.exports = { load, list, page, pageFile, titles, pool, details, searchIndex, BASE };
