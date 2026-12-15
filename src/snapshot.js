// Prebuilt lists and the title store, one JSON file per language:
//   { built, titles: { tt..: entry }, lists: { "type/id[@region]": [tt..] } }
// (see store.js). scripts/build-snapshot.js writes them and a GitHub Action
// publishes them to the repository's `data` branch once a day. The
// add-on reads the file from GitHub's CDN and keeps it in memory for a few
// minutes, so a catalog or search request costs one download at most, never
// a Wikidata query.

const { getJson } = require('./http');

const BASE =
  process.env.SNAPSHOT_URL || 'https://raw.githubusercontent.com/tomervered/wikimaze/data/snapshot';
const TTL = 10 * 60; // seconds

// The snapshot for `lang`, or null when there is none (or it can't be read
// within the time limit). Never throws.
async function load(lang) {
  if (process.env.SNAPSHOT_URL === 'off') return null;
  try {
    const data = await getJson(`${BASE}/${lang}.json`, { ttl: TTL, timeout: 6000 });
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

// One list from the snapshot as store entries (preview shape plus g, year),
// or null. Regional Trending lists are stored under "type/id@region".
// Snapshots written before the store held whole items; both work.
async function list(type, id, lang, region = null) {
  const snap = await load(lang);
  const items = snap && snap.lists[`${type}/${id}${region ? '@' + region : ''}`];
  if (!Array.isArray(items)) return null;
  if (!snap.titles) return items;
  return items.map((tid) => snap.titles[tid]).filter(Boolean);
}

// One genre pool (see pools.js), or null. Read only when a genre filter
// needs it, and kept in memory like the snapshot.
async function pool(type, genre, lang) {
  if (process.env.SNAPSHOT_URL === 'off') return null;
  try {
    return await getJson(`${BASE}/pools/${lang}/${type}-${genre}.json`, { ttl: TTL, timeout: 6000 });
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

module.exports = { load, list, titles, pool, details, BASE };
