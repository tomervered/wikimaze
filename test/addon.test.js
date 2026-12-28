// Offline tests: the data sources are replaced with stubs, so these check
// the merging rules, not Wikidata or TVmaze.
// Lists come from the live builders here, never from the published snapshot.
process.env.SNAPSHOT_URL = 'off';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const wikidata = require('../src/wikidata');
const tvmaze = require('../src/tvmaze');
const addon = require('../src/addon');
const { createServer } = require('../src/server');

function stub(obj, name, fn) {
  const orig = obj[name];
  obj[name] = fn;
  return () => (obj[name] = orig);
}

test('series search merges TVmaze and Wikidata by IMDb id, no duplicates', async () => {
  const undo = [
    stub(tvmaze, 'search', async () => [
      { id: 169, name: 'Breaking Bad', premiered: '2008-01-20', image: { medium: 'p.jpg' }, externals: { imdb: 'tt0903747' } },
      { id: 1, name: 'No IMDb', externals: { imdb: null } },
    ]),
    stub(wikidata, 'search', async () => [
      { imdb: 'tt0903747', qid: 'Q1079', name: 'שובר שורות', year: '2008' },
      { imdb: 'tt3032476', qid: 'Q1', name: 'סמוך על סול', year: '2015' },
    ]),
    stub(wikidata, 'labelsByImdb', async () => ({})),
  ];
  try {
    const metas = await addon.catalog('series', 'wikimaze-search', { search: 'x' }, 'he');
    assert.deepStrictEqual(metas.map((m) => m.id), ['tt0903747', 'tt3032476']);
    assert.strictEqual(metas[0].name, 'שובר שורות');
    assert.strictEqual(metas[0].poster, 'p.jpg');
  } finally {
    undo.forEach((u) => u());
  }
});

test('English keeps TVmaze names; one failing source still returns the other', async () => {
  const undo = [
    stub(tvmaze, 'search', async () => [{ id: 169, name: 'Breaking Bad', externals: { imdb: 'tt0903747' } }]),
    stub(wikidata, 'search', async () => {
      throw new Error('down');
    }),
  ];
  try {
    const metas = await addon.catalog('series', 'wikimaze-search', { search: 'x' }, 'en');
    assert.deepStrictEqual(metas.map((m) => [m.id, m.name]), [['tt0903747', 'Breaking Bad']]);
  } finally {
    undo.forEach((u) => u());
  }
});

test('series meta: TVmaze episodes keyed imdb:season:episode, specials skipped', async () => {
  const undo = [
    stub(wikidata, 'details', async () => ({
      qid: 'Q1079', name: 'שובר שורות', description: 'סדרה', genres: ['פשע'], cast: [], director: [], country: [],
    })),
    stub(tvmaze, 'showByImdb', async () => ({ id: 169 })),
    stub(tvmaze, 'showFull', async () => ({
      id: 169, name: 'Breaking Bad', url: 'https://www.tvmaze.com/shows/169', premiered: '2008-01-20', ended: '2013-09-29',
      status: 'Ended', summary: '<p>Walter <b>White</b></p>', genres: ['Drama'], runtime: 60,
      _embedded: {
        episodes: [
          { season: 1, number: 1, name: 'Pilot', airstamp: '2008-01-21T03:00:00+00:00' },
          { season: 1, number: null, name: 'Special' },
        ],
        cast: [{ person: { name: 'Bryan Cranston' } }],
        images: [],
      },
    })),
  ];
  try {
    const m = await addon.meta('series', 'tt0903747', 'he');
    assert.strictEqual(m.name, 'שובר שורות');
    assert.deepStrictEqual(m.genres, ['פשע']);
    assert.strictEqual(m.releaseInfo, '2008-2013');
    assert.strictEqual(m.description, 'סדרה\n\nWalter White');
    assert.deepStrictEqual(m.videos.map((v) => v.id), ['tt0903747:1:1']);
    assert.deepStrictEqual(m.cast, ['Bryan Cranston']);
  } finally {
    undo.forEach((u) => u());
  }
});

test('meta rejects non-IMDb ids without calling anything', async () => {
  assert.strictEqual(await addon.meta('movie', 'kitsu:1', 'en'), null);
});

test('server routes manifest, language prefix and extras', async () => {
  const undo = stub(wikidata, 'search', async (type, q, lang) => [{ imdb: 'tt1375666', name: `${q}/${lang}`, year: '2010' }]);
  const server = createServer().listen(0);
  const port = server.address().port;
  const get = (p) =>
    new Promise((resolve, reject) =>
      http.get({ port, path: p }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      }).on('error', reject)
    );
  try {
    const man = await get('/he/manifest.json');
    assert.strictEqual(man.status, 200);
    assert.strictEqual(JSON.parse(man.body).id, 'community.wikimaze.he');
    assert.strictEqual(man.headers['access-control-allow-origin'], '*');

    const cat = await get('/he/catalog/movie/wikimaze-search/search=%D7%94%D7%AA%D7%97%D7%9C%D7%94.json');
    assert.strictEqual(JSON.parse(cat.body).metas[0].name, 'התחלה/he');

    // Vercel's routing (vercel.json) adds ?path=; either form must resolve.
    for (const p of ['/he/manifest.json?path=%2Fhe%2Fmanifest.json', '/api/index.js?path=%2Fhe%2Fmanifest.json']) {
      assert.strictEqual(JSON.parse((await get(p)).body).id, 'community.wikimaze.he', p);
    }

    assert.strictEqual((await get('/nope.json')).status, 404);
    assert.match((await get('/')).body, /Install in Stremio/);
  } finally {
    undo();
    server.close();
  }
});

test('genre filters: option text in either language, on every list', async () => {
  addon.clearLists();
  const undo = [
    stub(wikidata, 'classics', async (type) => [
      { imdb: 'tt1', name: 'Funny', year: '2020', genres: [type === 'movie' ? 'Q157443' : 'Q9335576'] },
      { imdb: 'tt2', name: 'Sad', year: '2021', genres: ['Q130232'] },
    ]),
    stub(tvmaze, 'airingNow', async () => [
      { id: 1, name: 'A', genres: ['Drama'], externals: { imdb: 'tt10' } },
      { id: 2, name: 'B', genres: ['Comedy'], externals: { imdb: 'tt20' } },
    ]),
    stub(wikidata, 'labelsByImdb', async () => ({})),
  ];
  try {
    const movies = await addon.catalog('movie', 'wikimaze-popular', { genre: 'קומדיה' }, 'he');
    assert.deepStrictEqual(movies.map((m) => m.id), ['tt1']);
    assert.strictEqual(movies[0].g, undefined); // genre keys stay internal
    const series = await addon.catalog('series', 'wikimaze-classics', { genre: 'Comedy' }, 'he');
    assert.deepStrictEqual(series.map((m) => m.id), ['tt1']);
    assert.deepStrictEqual((await addon.catalog('series', 'wikimaze-classics', {}, 'he')).length, 2);
    assert.deepStrictEqual(await addon.catalog('movie', 'wikimaze-popular', { genre: 'Nope' }, 'en'), []);

    const drama = await addon.catalog('series', 'wikimaze-airing', { genre: 'Drama' }, 'en');
    assert.deepStrictEqual(drama.map((m) => m.id), ['tt10']);

    const man = addon.manifest('he');
    assert.ok(man.catalogs.every((c) => c.extra.some((e) => e.name === 'genre' && e.options.length > 5)));
    assert.ok(man.catalogs.every((c) => !c.extra.some((e) => e.isRequired)));
    assert.deepStrictEqual(
      man.catalogs.map((c) => `${c.type} ${c.name}`),
      [
        'movie Trending',
        'movie Surging',
        'movie Brand New',
        'movie Classics',
        'series Trending',
        'series Surging',
        'series Brand New',
        'series Classics',
        'series Airing now',
      ]
    );
  } finally {
    undo.forEach((u) => u());
  }
});

test('trending: two editions or the viewer\'s own come first; local edition weighs more', async () => {
  const lists = {
    en: [{ article: 'Main_Page', views: 9e9 }, { article: 'Big_Film', views: 600 }, { article: 'Show_(TV_series)', views: 300 }, { article: 'Solo_Film', views: 100 }],
    de: [{ article: 'Big_Film', views: 100 }],
    he: [{ article: 'הבריחה', views: 50 }, { article: 'סדרה', views: 50 }],
  };
  const items = {
    en: {
      'Big Film': { imdb: 'tt1', name: 'Big', type: 'movie', firstDate: '2020-01-02' },
      'Show (TV series)': { imdb: 'tt2', name: 'Show', type: 'series' },
      'Solo Film': { imdb: 'tt9', name: 'Solo', type: 'movie', firstDate: '2020-01-02' },
    },
    de: { 'Big Film': { imdb: 'tt1', name: 'Big', type: 'movie', firstDate: '2020-01-02' } },
    he: { 'הבריחה': { imdb: 'tt3', name: 'הבריחה', type: 'series' }, 'סדרה': { imdb: 'tt2', name: 'Show', type: 'series' } },
  };
  const undo = stub(wikidata, 'itemsForWikiTitles', async (titles, wiki) => items[wiki] || {});
  const http = require('../src/http');
  const realGet = http.getJson;
  http.getJson = async (url) => {
    const wiki = url.match(/top\/(\w+)\.wikipedia/)[1];
    return { items: [{ articles: lists[wiki] || [] }] };
  };
  try {
    // trending.js is reloaded so it picks up the stubbed getJson.
    delete require.cache[require.resolve('../src/trending')];
    const fresh = require('../src/trending');
    // tt2: en share + 3 x he share, two editions; tt3: Hebrew only, but local.
    assert.deepStrictEqual((await fresh.trending('series', 'he')).map((x) => x.imdb), ['tt2', 'tt3']);
    // tt9 trends only on English Wikipedia: after tt1 (en and de) although it
    // has more views there, and still listed so scrolling keeps loading.
    assert.deepStrictEqual((await fresh.trending('movie', 'en')).map((x) => x.imdb), ['tt1', 'tt9']);
  } finally {
    http.getJson = realGet;
    delete require.cache[require.resolve('../src/trending')];
    undo();
  }
});

test('getJson gives up at its time limit instead of hanging', async () => {
  const { getJson } = require('../src/http');
  const server = http.createServer(() => {}).listen(0); // never answers
  try {
    const started = Date.now();
    await assert.rejects(getJson(`http://127.0.0.1:${server.address().port}/slow`, { timeout: 300 }));
    assert.ok(Date.now() - started < 2000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('responses allow serving stale while refreshing; empty lists are kept briefly', async () => {
  const undo = [
    stub(wikidata, 'search', async (type, q) => (q === 'none' ? [] : [{ imdb: 'tt1375666', name: q, year: '2010' }])),
  ];
  const server = createServer().listen(0);
  const port = server.address().port;
  const head = (p) => new Promise((resolve) => http.get({ port, path: p }, (res) => { res.resume(); resolve(res.headers['cache-control']); }));
  try {
    assert.match(await head('/catalog/movie/wikimaze-live/search=x.json'), /stale-while-revalidate=86400/);
    assert.strictEqual(await head('/catalog/movie/wikimaze-live/search=none.json'), 'public, max-age=60, s-maxage=60');
  } finally {
    undo.forEach((u) => u());
    server.close();
  }
});

test('releasedBy: out, out within two weeks, or a past year', () => {
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  assert.ok(wikidata.releasedBy({ firstDate: day(-30) }));
  assert.ok(wikidata.releasedBy({ firstDate: day(10) }));
  assert.ok(!wikidata.releasedBy({ firstDate: day(30) }));
  const year = new Date().getUTCFullYear();
  assert.ok(wikidata.releasedBy({ year: String(year - 1) }));
  assert.ok(!wikidata.releasedBy({ year: String(year) }));
});

test('surge: steady climbers rank, big steady titles and one-day blips do not', () => {
  const { surge } = require('../src/trending');
  const day = (o) => new Map(Object.entries(o));
  const days = [
    day({ Small: 0.04, Big: 0.42, Blip: 0.3, Gone: 0.01 }),
    day({ Small: 0.03, Big: 0.40, Blip: 0.01 }),
    day({ Small: 0.01, Big: 0.40, Blip: 0.01, Gone: 0.2 }),
    day({ Small: 0.01, Big: 0.38, Blip: 0.01, Gone: 0.2 }),
  ];
  const s = surge(days);
  assert.deepStrictEqual([...s.keys()], ['Small']);
  assert.ok(s.get('Small') > 0);
});

test('recency: new titles weigh 1, a year-old one about 0.55, old ones the floor', () => {
  const { recency } = require('../src/trending');
  const ago = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
  assert.ok(recency(ago(-5)) === 1);
  assert.ok(Math.abs(recency(ago(365)) - 0.55) < 0.01);
  assert.ok(recency(ago(3650)) < 0.11);
  assert.strictEqual(recency(undefined), 0.1);
  assert.ok(Math.abs(recency(ago(730), 730, 0.5) - 0.75) < 0.01);
});

test('movie age weight: falls for recent years, rises again for old films', () => {
  const { movieAgeWeight } = require('../src/trending');
  const ago = (y) => new Date(Date.now() - y * 365 * 86400000).toISOString().slice(0, 10);
  assert.strictEqual(movieAgeWeight(ago(-0.01)), 1);
  assert.ok(Math.abs(movieAgeWeight(ago(2)) - 0.58) < 0.01);
  assert.ok(movieAgeWeight(ago(10)) < movieAgeWeight(ago(40)));
});

test('install link picks lists: "he.tc" keeps Trending and Classics only', () => {
  const m = addon.manifest('he', 'tc');
  assert.deepStrictEqual(
    [...new Set(m.catalogs.map((c) => c.id))].sort(),
    ['wikimaze-classics', 'wikimaze-popular', 'wikimaze-trending']
  );
  assert.notStrictEqual(m.id, addon.manifest('he').id);
  assert.strictEqual(addon.manifest('he').catalogs.length, 9);
  assert.ok(!addon.manifest('he', 'tl').catalogs.some((c) => c.id === 'wikimaze-live'));
});

test('regions: link prefix parses, manifest is named, unknown regions are ignored', async () => {
  const addon = require('../src/addon');
  const m = addon.manifest('he', null, 'il');
  assert.strictEqual(m.id, 'community.wikimaze.he-il');
  assert.ok(m.name.endsWith(' IL'));
  assert.strictEqual(addon.manifest('en', null, 'zz').id, 'community.wikimaze');
  const { REGIONS, REGION_WEIGHT } = require('../src/trending');
  assert.deepStrictEqual(REGIONS, ['us', 'gb', 'de', 'fr', 'es', 'it', 'pl', 'il', 'eg', 'jp', 'br', 'in']);
  assert.ok(REGION_WEIGHT > 0.5 && REGION_WEIGHT < 1);
});

test('store: one entry per title, history keeps lists long, search and filters', () => {
  const store = require('../src/store');
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const item = (id, name, year, g = [], type = 'movie') => ({ id, type, name, poster: 'p', releaseInfo: String(year), g });
  const first = store.merge(null, {
    'movie/wikimaze-trending': [item('tt1', 'The Odyssey', 2026, ['adventure']), item('tt2', 'Old News', 2010)],
    'movie/wikimaze-new': [item('tt1', 'The Odyssey', 2026, ['adventure'])],
  }, day(10));
  assert.strictEqual(Object.keys(first.titles).length, 2); // The Odyssey once
  assert.deepStrictEqual(Object.keys(first.titles.tt1.seen).sort(), ['movie/wikimaze-new', 'movie/wikimaze-trending']);

  const second = store.merge(first, { 'movie/wikimaze-trending': [item('tt3', 'Amélie', 2001, ['romance'])] }, day(0));
  // Today's ranking first, then recent history; nothing is dropped.
  assert.deepStrictEqual(second.lists['movie/wikimaze-trending'], ['tt3', 'tt1', 'tt2']);
  assert.strictEqual(Object.keys(second.titles).length, 3);

  const q = (o) => store.query(second.titles, o).map((e) => e.id);
  assert.deepStrictEqual(q({ q: 'amelie' }), ['tt3']); // accents ignored
  assert.deepStrictEqual(q({ q: 'odyss' }), ['tt1']);
  assert.deepStrictEqual(q({ genre: 'adventure' }), ['tt1']);
  assert.deepStrictEqual(q({ from: 2000, to: 2009 }), ['tt3']);
  assert.deepStrictEqual(store.yearRange('2010s'), [2010, 2019]);
  assert.deepStrictEqual(store.yearRange('Older'), [0, 1969]);
});

test('series genres: TVmaze wins over Wikidata tone tags (Breaking Bad is not a comedy)', () => {
  const store = require('../src/store');
  const genres = require('../src/genres');
  const wd = genres.keysFor({ ids: ['Q1366112', 'Q9335577', 'Q20652466', 'Q21010853'] });
  assert.ok(!wd.includes('comedy'));
  const e = store.entryOf({ id: 'tt0903747', type: 'series', name: 'Breaking Bad', g: ['comedy', 'drama'] }, { mz: ['Drama', 'Crime', 'Thriller'] });
  assert.deepStrictEqual(e.g.sort(), ['crime', 'drama', 'thriller']);
});

test('search: "!" forces a live query; category search stays inside the list', async () => {
  assert.deepStrictEqual(addon.parseQuery('breaking bad!'), { q: 'breaking bad', forced: true });
  assert.deepStrictEqual(addon.parseQuery('odyssey'), { q: 'odyssey', forced: false });
});

test('api: /api/genres and /he/api/genres answer JSON', async () => {
  const server = createServer().listen(0);
  const port = server.address().port;
  const get = (p) => new Promise((resolve) => http.get({ port, path: p }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve([res.statusCode, d])); }));
  try {
    const [s1, b1] = await get('/api/genres');
    assert.strictEqual(s1, 200);
    assert.ok(JSON.parse(b1).genres.some((g) => g.key === 'comedy' && g.label === 'Comedy'));
    const [, b2] = await get('/he/api/genres');
    assert.ok(JSON.parse(b2).genres.some((g) => g.label === 'קומדיה'));
  } finally {
    server.close();
  }
});

test('india: Indian titles are hidden unless the region is India', async () => {
  const tv = require('../src/tvmaze');
  assert.ok(tv.isIndian({ network: { country: { code: 'IN' } } }));
  assert.ok(tv.isIndian({ language: 'Hindi' }));
  assert.ok(!tv.isIndian({ language: 'English', network: { country: { code: 'US' } } }));
  const undo = [stub(wikidata, 'search', async () => [
    { imdb: 'tt1', name: 'Local Hit', year: '2026', indian: true },
    { imdb: 'tt2', name: 'Other', year: '2026' },
  ])];
  try {
    const world = await addon.catalog('movie', 'wikimaze-live', { search: 'x' }, 'en');
    assert.deepStrictEqual(world.map((m) => m.id), ['tt2']);
    const india = await addon.catalog('movie', 'wikimaze-live', { search: 'x' }, 'en', 'in');
    assert.deepStrictEqual(india.map((m) => m.id), ['tt1', 'tt2']);
  } finally {
    undo.forEach((u) => u());
  }
});

test('meta: Wikidata failing falls back to the stored title', async () => {
  const snapshot = require('../src/snapshot');
  const undo = [
    stub(wikidata, 'details', async () => {
      throw new Error('HTTP 503');
    }),
    stub(snapshot, 'titles', async () => ({
      tt38773219: { id: 'tt38773219', type: 'movie', name: 'Ebenezer', poster: 'p', releaseInfo: '2026', g: ['drama'] },
    })),
  ];
  try {
    const m = await addon.meta('movie', 'tt38773219', 'en');
    assert.strictEqual(m.name, 'Ebenezer');
    assert.deepStrictEqual(m.genres, ['Drama']);
    assert.ok(m.partial);
    await assert.rejects(addon.meta('movie', 'tt0000001', 'en'), /503/);
  } finally {
    undo.forEach((u) => u());
  }
});

test('genre filter: list titles, then the genre pool, then older years live', async () => {
  const snapshot = require('../src/snapshot');
  const e = (id, g, year, extra = {}) => ({ id, type: 'movie', name: id, poster: 'p', releaseInfo: String(year), year, g: [g], ...extra });
  const asked = [];
  const undo = [
    stub(snapshot, 'list', async () => [e('tt1', 'western', 2026), e('tt2', 'drama', 2026)]),
    stub(snapshot, 'pool', async () => ({
      built: '2026-11-25',
      deepest: 2017,
      years: { 2025: [e('tt3', 'western', 2025)], 2026: [e('tt1', 'western', 2026), e('tt4', 'western', 2026, { in: true })] },
    })),
    stub(wikidata, 'genreYear', async (type, lang, ids, year) => {
      asked.push(year);
      return [{ imdb: `tt9${year}`, name: `W${year}`, year: String(year), genres: ['Q172980'] }];
    }),
  ];
  try {
    const { rows } = await addon.find('movie', 'wikimaze-trending', { genre: 'Western' }, 'en');
    assert.deepStrictEqual(rows.slice(0, 2).map((x) => x.id), ['tt1', 'tt3']);
    assert.ok(!rows.some((x) => x.id === 'tt4'), 'Indian pool title hidden');
    assert.deepStrictEqual(asked.slice(0, 3), [2016, 2015, 2014]);
    assert.strictEqual(asked.length, 15);
    assert.strictEqual(rows[2].id, 'tt92016');
    const india = await addon.find('movie', 'wikimaze-trending', { genre: 'Western' }, 'en', 'in');
    assert.ok(india.rows.some((x) => x.id === 'tt4'));
  } finally {
    undo.forEach((u) => u());
  }
});

test('prebuilt details: title pages need no Wikidata query and one TVmaze call', async () => {
  const snapshot = require('../src/snapshot');
  const calls = [];
  const undo = [
    stub(snapshot, 'details', async (lang, imdb) =>
      imdb === 'tt0903747'
        ? { type: 'series', mazeId: 169, qid: 'Q1079', name: 'שובר שורות', genres: [], cast: [], director: [], country: [] }
        : imdb === 'tt1375666'
          ? { type: 'movie', qid: 'Q25188', name: 'Inception', year: '2010', genres: [], cast: [], director: [], writer: [], country: [] }
          : null
    ),
    stub(wikidata, 'details', async () => calls.push('wikidata')),
    stub(tvmaze, 'showByImdb', async () => calls.push('lookup')),
    stub(tvmaze, 'showFull', async (id) => (calls.push(`full ${id}`), { id, name: 'Breaking Bad', _embedded: { episodes: [] } })),
  ];
  try {
    assert.strictEqual((await addon.meta('series', 'tt0903747', 'he')).name, 'שובר שורות');
    assert.strictEqual((await addon.meta('movie', 'tt1375666', 'en')).name, 'Inception');
    assert.deepStrictEqual(calls, ['full 169']);
  } finally {
    undo.forEach((u) => u());
  }
});

test('details build order: never built (newest seen first), then a month old', () => {
  const { due } = require('../src/details');
  const titles = {
    a: { id: 'a', seen: { x: '2026-12-01' } },
    b: { id: 'b', seen: { x: '2026-12-10' } },
    c: { id: 'c' },
    d: { id: 'd' },
  };
  const ix = { c: '2026-10-01', d: '2026-12-01' };
  assert.deepStrictEqual(due(titles, [ix], '2026-12-15').map((e) => e.id), ['b', 'a', 'c']);
});

test('unknown title pages are cached; /warm needs the cron secret', async () => {
  const undo = [stub(wikidata, 'details', async () => null)];
  process.env.CRON_SECRET = 's3cret';
  const server = createServer().listen(0);
  const port = server.address().port;
  const get = (p, headers = {}) =>
    new Promise((resolve) => http.get({ port, path: p, headers }, (res) => { res.resume(); resolve(res); }));
  try {
    const missing = await get('/meta/movie/tt0000001.json');
    assert.strictEqual(missing.statusCode, 404);
    assert.match(missing.headers['cache-control'], /max-age=21600/);
    assert.strictEqual((await get('/meta/movie/nonsense.json')).statusCode, 404);
    assert.strictEqual((await get('/warm')).statusCode, 401);
    assert.strictEqual((await get('/warm', { authorization: 'Bearer wrong' })).statusCode, 401);
  } finally {
    delete process.env.CRON_SECRET;
    undo.forEach((u) => u());
    server.close();
  }
});

test('a host with too many waiting calls refuses new ones at once', async () => {
  const slow = http.createServer((req, res) => setTimeout(() => res.end('{}'), 300)).listen(0);
  const { getJson } = require('../src/http');
  const base = `http://127.0.0.1:${slow.address().port}`;
  try {
    const calls = Array.from({ length: 30 }, (_, i) => getJson(`${base}/${i}`, { timeout: 5000 }).then(() => 'ok', (e) => (e.busy ? 'busy' : e.message)));
    const out = await Promise.all(calls);
    assert.strictEqual(out.filter((x) => x === 'ok').length, 24); // 4 at once + 20 waiting
    assert.strictEqual(out.filter((x) => x === 'busy').length, 6);
  } finally {
    slow.close();
  }
});

test('a request that runs too long gets a 504 instead of hanging', async () => {
  process.env.REQUEST_DEADLINE_MS = '200';
  delete require.cache[require.resolve('../src/server')];
  const { createServer: fresh } = require('../src/server');
  const undo = [stub(wikidata, 'details', () => new Promise(() => {}))];
  const server = fresh().listen(0);
  const port = server.address().port;
  try {
    const res = await new Promise((resolve) => http.get({ port, path: '/meta/movie/tt0000002.json' }, (r) => { r.resume(); resolve(r); }));
    assert.strictEqual(res.statusCode, 504);
    assert.strictEqual(res.headers['cache-control'], 'no-store');
  } finally {
    delete process.env.REQUEST_DEADLINE_MS;
    undo.forEach((u) => u());
    server.close();
  }
});

test('manifest and install page are cached for a day', async () => {
  const server = createServer().listen(0);
  const port = server.address().port;
  const head = (p) => new Promise((resolve) => http.get({ port, path: p }, (res) => { res.resume(); resolve(res.headers['cache-control']); }));
  try {
    assert.match(await head('/manifest.json'), /max-age=86400/);
    assert.match(await head('/configure'), /max-age=86400/);
  } finally {
    server.close();
  }
});

// ---- Search index ----

const searchindex = require('../src/searchindex');
const RECORDS = [
  { t: 'tt0816692', fame: 120, en: 'Interstellar', he: 'בין כוכבים', y: 2014, g: ['scifi', 'drama'] },
  { t: 'tt0068646', fame: 150, en: 'The Godfather', he: 'הסנדק', y: 1972, g: ['crime'] },
  { t: 'tt0903747', series: true, fame: 110, en: 'Breaking Bad', he: 'שובר שורות', y: 2008, end: 2013, g: ['crime'], maze: 169, img: '1/2.jpg' },
  { t: 'tt1160419', fame: 90, en: 'Dune', al: ['Dune: Part One'], y: 2021, g: ['scifi'] },
  { t: 'tt0087182', fame: 60, en: 'Dune', y: 1984, g: ['scifi'] },
  { t: 'tt0245429', fame: 100, en: 'Spirited Away', al: ['Sen to Chihiro no Kamikakushi'], y: 2001, g: ['animation'] },
  { t: 'tt0108052', fame: 95, en: "Schindler's List", he: 'רשימת שינדלר', y: 1993, g: ['war'] },
  { t: 'tt5074352', fame: 40, en: 'Dangal', y: 2016, in: 1 },
  { t: 'tt9999999', fame: 0, en: 'Bad Breaks', y: 1990 },
  { t: 'tt0145487', fame: 100, en: 'Spider-Man', y: 2002 },
  { t: 'tt12345678', series: true, fame: 5, en: 'Still Going', y: 2024, running: true },
];

test('index: typos, both languages, other names, years; famous first', async () => {
  const ix = await searchindex.open(searchindex.encode(RECORDS));
  const ids = (q, o = {}) => ix.search(q, o).map((x) => x.id);
  assert.strictEqual(ids('intersteler')[0], 'tt0816692');
  assert.strictEqual(ids('brakin bad')[0], 'tt0903747');
  assert.strictEqual(ids('הסנדק')[0], 'tt0068646');
  assert.strictEqual(ids('סנדק', { lang: 'en' })[0], 'tt0068646');
  assert.strictEqual(ids('spiderman')[0], 'tt0145487');
  assert.strictEqual(ids('spider man')[0], 'tt0145487');
  assert.strictEqual(ids('godfather')[0], 'tt0068646');
  assert.strictEqual(ids('chihiro')[0], 'tt0245429');
  assert.strictEqual(ids('schindlers list')[0], 'tt0108052');
  assert.deepStrictEqual(ids('dune').slice(0, 2), ['tt1160419', 'tt0087182']);
  assert.strictEqual(ids('dune 1984')[0], 'tt0087182');
  assert.deepStrictEqual(ids('zzzzqqq'), []);
  assert.deepStrictEqual(ids('!!'), []);
  assert.deepStrictEqual(ids('bad', { type: 'series' }), ['tt0903747']);
  assert.deepStrictEqual(ids('dune', { to: 1999 }), ['tt0087182']);
  assert.deepStrictEqual(ids('dune', { genre: 'crime' }), []);
  assert.deepStrictEqual(ids('dangal', { india: false }), []);
});

test('index: entries have the store shape, in the asked language', async () => {
  const ix = await searchindex.open(searchindex.encode(RECORDS));
  assert.deepStrictEqual(ix.get('tt0903747', 'he'), {
    id: 'tt0903747', type: 'series', name: 'שובר שורות', en: 'Breaking Bad', year: 2008, releaseInfo: '2008-2013', g: ['crime'], maze: 169,
    poster: 'https://static.tvmaze.com/uploads/images/medium_portrait/1/2.jpg',
  });
  assert.strictEqual(ix.get('tt12345678', 'en').releaseInfo, '2024-');
  assert.strictEqual(ix.get('tt1160419', 'he').name, 'Dune');
  assert.strictEqual(ix.get('tt0000001', 'en'), null);
  assert.strictEqual(ix.get('tt816692', 'en'), null);
});

test('index: the previous version of the file still opens, from its old name', async () => {
  const zlib = require('node:zlib');
  const now = await searchindex.open(searchindex.encode(RECORDS));
  // Version 1: gzip, and whole positions instead of gaps.
  const c = now.col;
  const lists = now.words.map((w, v) => {
    const out = [];
    for (let p = c.postAt[v], i = 0; p < c.postAt[v + 1]; p++) out.push((i += c.post[p])); // all under 128 here
    return out;
  });
  const old = { ...c, post: Uint32Array.from(lists.flat()), postAt: Uint32Array.from([0, ...lists.map((_, i) => lists.slice(0, i + 1).flat().length)]) };
  const head = { version: 1, count: now.count, genres: now.genreKeys, sections: {} };
  const parts = [];
  let at = 0;
  for (const [name, d] of Object.entries(old)) {
    const pad = (4 - (d.byteLength % 4)) % 4;
    head.sections[name] = [d.constructor.name, at, d.length];
    parts.push(Buffer.from(d.buffer, d.byteOffset, d.byteLength), Buffer.alloc(pad));
    at += d.byteLength + pad;
  }
  const json = JSON.stringify(head).padEnd(4000);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(4000);
  const file = zlib.gzipSync(Buffer.concat([size, Buffer.from(json), ...parts]));

  const asked = [];
  const undo = stub(globalThis, 'fetch', async (url) => {
    asked.push(url.split('/').pop());
    return url.endsWith('.gz') ? new Response(file) : new Response('', { status: 404 });
  });
  const path = require.resolve('../src/snapshot');
  const loaded = require.cache[path];
  delete require.cache[path];
  process.env.SNAPSHOT_URL = 'http://snapshot.test';
  try {
    const ix = await require('../src/snapshot').searchIndex('en');
    assert.deepStrictEqual(asked, ['index.bin.zst', 'index.bin.gz']);
    for (const q of ['intersteler', 'dune', 'brakin bad', 'הסנדק']) assert.deepStrictEqual(ix.search(q), now.search(q));
    assert.strictEqual(ix.search('intersteler')[0].id, 'tt0816692');
  } finally {
    undo();
    process.env.SNAPSHOT_URL = 'off';
    require.cache[path] = loaded;
  }
});

test('typos: counted up to a limit, neighbours swapped are one', () => {
  assert.strictEqual(searchindex.typos('batmna', 'batman', 2), 1);
  assert.strictEqual(searchindex.typos('brakin', 'breaking', 2), 2);
  assert.strictEqual(searchindex.typos('abcdef', 'uvwxyz', 2), 3);
});

test('search answers from the index; only "!" asks live', async () => {
  const snapshot = require('../src/snapshot');
  const ix = await searchindex.open(searchindex.encode(RECORDS));
  let live = 0;
  const undo = [
    stub(snapshot, 'searchIndex', async () => ix),
    stub(snapshot, 'titles', async () => assert.fail('a search needs no list file')),
    stub(wikidata, 'search', async () => (live++, [{ imdb: 'tt5', name: 'Found live', year: '2020' }])),
  ];
  try {
    const rows = await addon.catalog('movie', 'wikimaze-trending', { search: 'dune' }, 'en');
    assert.deepStrictEqual(rows.map((x) => x.id), ['tt1160419', 'tt0087182']);
    assert.deepStrictEqual(await addon.catalog('movie', 'wikimaze-trending', { search: 'dangal' }, 'en', 'in').then((r) => r.map((x) => x.id)), ['tt5074352']);
    assert.strictEqual(live, 0);
    const none = await addon.find('movie', 'wikimaze-library', { search: 'qqqqzzz' }, 'en');
    assert.deepStrictEqual(none.rows, []);
    assert.strictEqual(live, 0);
    const forced = await addon.find('movie', 'wikimaze-library', { search: 'qqqqzzz!' }, 'en');
    assert.deepStrictEqual(forced.rows.map((x) => x.id), ['tt5']);
    assert.strictEqual(live, 1);
  } finally {
    undo.forEach((u) => u());
  }
});

test('only one film list and one series list are searchable, whatever is installed', () => {
  const searchable = (m) => m.catalogs.filter((c) => c.extra.some((e) => e.name === 'search')).map((c) => `${c.type}/${c.id}`);
  assert.deepStrictEqual(searchable(addon.manifest('en')), ['movie/wikimaze-trending', 'series/wikimaze-trending']);
  assert.deepStrictEqual(searchable(addon.manifest('he', 'ca')), ['movie/wikimaze-popular', 'series/wikimaze-classics']);
});

test('harvest: new titles first, a share of the rest each day; TVmaze joined by IMDb id', () => {
  const harvest = require('../src/harvest');
  const day = 14 * 100 + 3;
  const ids = [
    { q: 'Q3', t: 'tt0000003', s: 1 }, // its turn (3 % 14)
    { q: 'Q4', t: 'tt0000004', s: 9 }, // not its turn
    { q: 'Q5', t: 'tt0000005', s: 9 }, // overdue
    { q: 'Q6', t: 'tt0000006', s: 2 }, // new
    { q: 'Q7', t: 'tt0000007', s: 5 }, // new, better known
  ];
  const known = new Map([['Q3', { t: 'tt0000003', u: day - 14 }], ['Q4', { t: 'tt0000004', u: day - 1 }], ['Q5', { t: 'tt0000005', u: day - 99 }]]);
  assert.deepStrictEqual(harvest.due(ids, known, day).map((x) => x.q), ['Q7', 'Q6', 'Q5', 'Q3']);

  const stored = new Map([['Q1079', harvest.record({ q: 'Q1079', t: 'tt0903747' }, { en: 'Breaking Bad', he: 'שובר שורות', other: ['breaking bad', 'BrBa'], genres: [], year: 2008 }, day)]]);
  assert.deepStrictEqual(stored.get('Q1079').al, ['BrBa']);
  const shows = [
    { id: 169, name: 'Breaking Bad', externals: { imdb: 'tt0903747' }, weight: 99, premiered: '2008-01-20', ended: '2013-09-29', status: 'Ended', genres: ['Crime'], image: { medium: 'https://static.tvmaze.com/uploads/images/medium_portrait/1/2.jpg' } },
    { id: 5, name: 'Only TVmaze', externals: { imdb: 'tt7654321' }, weight: 55, premiered: '2025-01-01', status: 'Running', genres: [] },
    { id: 6, name: 'No id', externals: {} },
  ];
  const rows = harvest.rows([{ q: 'Q1079', t: 'tt0903747', s: 100, series: true }], stored, shows);
  assert.deepStrictEqual(rows.map((r) => [r.t, r.series, r.fame, r.img, r.maze]), [['tt0903747', true, 100, '1/2.jpg', 169], ['tt7654321', true, 10, undefined, 5]]);
});

test('harvest: titles only the lists have are searchable too', () => {
  const { storeOnly } = require('../src/harvest');
  const e = (o) => ({ type: 'series', poster: 'p', g: ['crime'], in: false, ...o });
  const rows = storeOnly([{ t: 'tt0903747' }], {
    en: { tt0903747: e({ id: 'tt0903747', name: 'Known' }), tt0214341: e({ id: 'tt0214341', name: 'Dragon Ball Z', releaseInfo: '1989-1996', year: 1989 }) },
    he: { tt0214341: e({ id: 'tt0214341', name: 'דרגון בול זי', en: 'Dragon Ball Z', releaseInfo: '1989-1996' }), tt5: e({ id: 'tt5', name: 'רצה', en: 'Running', releaseInfo: '2024-', in: true }) },
  });
  assert.deepStrictEqual(rows.map((r) => [r.t, r.en, r.he, r.y, r.end, r.running, r.in]), [
    ['tt0214341', 'Dragon Ball Z', 'דרגון בול זי', 1989, 1996, undefined, undefined],
    ['tt5', 'Running', 'רצה', 2024, undefined, true, 1],
  ]);
});

test('list pages: rows without filters come from their own small file', async () => {
  const store = require('../src/store');
  const snapshot = require('../src/snapshot');
  const e = (id, o = {}) => ({ id, type: 'movie', name: id, poster: 'p', releaseInfo: '2020', year: 2020, g: ['drama'], seen: {}, ...o });
  const all = [e('tt1'), e('tt2', { in: true }), e('tt3'), e('tt4')];
  // A film list may hold a title that is a series elsewhere: it is left out.
  const titles = Object.fromEntries([...all, e('tt6', { type: 'series' })].map((x) => [x.id, x]));
  const ids = ['tt1', 'tt6', 'tt2', 'tt3', 'tt4'];
  const snap = { titles, lists: { 'movie/x': ids, 'movie/x@in': ids } };
  assert.deepStrictEqual(store.pages(snap, 'movie/x', 2).map((p) => p.map((x) => x.id)), [['tt1', 'tt3'], ['tt4'], []]);
  assert.deepStrictEqual(store.pages(snap, 'movie/x@in', 2).map((p) => p.length), [2, 2, 0]);
  assert.strictEqual(snapshot.pageFile('he', 'movie/x@in', 1), 'pages/he/movie-x@in-1.json');
  assert.deepStrictEqual(Object.keys(store.pages(snap, 'movie/x', 2)[0][0]), ['id', 'type', 'name', 'poster', 'releaseInfo']);

  const asked = [];
  let whole = 0;
  const undo = [
    stub(snapshot, 'page', async (...a) => (asked.push(a.join(' ')), a[4] < 3 ? [{ id: `page${a[4]}` }] : null)),
    stub(snapshot, 'list', async () => (whole++, all)),
    stub(snapshot, 'pool', async () => null),
  ];
  try {
    const ids = async (...a) => (await addon.catalog('movie', ...a)).map((x) => x.id);
    assert.deepStrictEqual(await ids('wikimaze-trending', {}, 'en'), ['page0']);
    assert.deepStrictEqual(await ids('wikimaze-trending', { skip: '200' }, 'he', 'il'), ['page2']);
    assert.deepStrictEqual(await ids('wikimaze-popular', {}, 'en', 'il'), ['page0']);
    assert.deepStrictEqual(await ids('wikimaze-trending', {}, 'en', 'in'), ['page0']);
    assert.strictEqual(whole, 0);
    // No file, a filter, an odd skip, or India's view of a shared list.
    assert.deepStrictEqual(await ids('wikimaze-trending', { skip: '300' }, 'en'), []);
    assert.deepStrictEqual(await ids('wikimaze-trending', { genre: 'Drama' }, 'en'), ['tt1', 'tt3', 'tt4']);
    assert.deepStrictEqual(await ids('wikimaze-trending', { skip: '1' }, 'en'), ['tt3', 'tt4']);
    assert.deepStrictEqual(await ids('wikimaze-popular', {}, 'en', 'in'), ['tt1', 'tt2', 'tt3', 'tt4']);
    assert.strictEqual(whole, 4);
    assert.deepStrictEqual(asked, [
      'movie wikimaze-trending en  0',
      'movie wikimaze-trending he il 2',
      'movie wikimaze-popular en  0',
      'movie wikimaze-trending en in 0',
      'movie wikimaze-trending en  3',
    ]);
  } finally {
    undo.forEach((u) => u());
  }
});

test('cache times: film pages a week, series pages 12 hours, lists under a day', async () => {
  const snapshot = require('../src/snapshot');
  const base = { genres: [], cast: [], director: [], writer: [], country: [], qid: 'Q1', name: 'X' };
  const undo = [
    stub(snapshot, 'details', async (lang, id) => (id === 'tt1' ? { type: 'movie', ...base } : { type: 'series', mazeId: null, ...base })),
    stub(snapshot, 'page', async () => [{ id: 'tt1' }]),
  ];
  const server = createServer().listen(0);
  const port = server.address().port;
  const age = (p) => new Promise((resolve) => http.get({ port, path: p }, (res) => { res.resume(); resolve(Number(/max-age=(\d+)/.exec(res.headers['cache-control'])[1]) / 3600); }));
  try {
    assert.strictEqual(await age('/meta/movie/tt1.json'), 168);
    assert.strictEqual(await age('/meta/series/tt2.json'), 12);
    assert.strictEqual(await age('/catalog/movie/wikimaze-trending.json'), 20);
  } finally {
    undo.forEach((u) => u());
    server.close();
  }
});

test('harvest: a broken answer keeps the previous index', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const harvest = require('../src/harvest');
  const prev = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-prev-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-out-'));
  fs.writeFileSync(path.join(prev, harvest.INDEX), 'yesterday');
  const undo = [stub(wikidata, 'allTitles', async () => { throw new Error('HTTP 502'); })];
  try {
    assert.strictEqual(await harvest.build(prev, out, 1000), null);
    assert.strictEqual(fs.readFileSync(path.join(out, harvest.INDEX), 'utf8'), 'yesterday');
  } finally {
    undo.forEach((u) => u());
    fs.rmSync(prev, { recursive: true });
    fs.rmSync(out, { recursive: true });
  }
});
