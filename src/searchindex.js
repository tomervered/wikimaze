// The search index: every film and series worth finding (about 300,000), in
// one compressed file on the `data` branch (snapshot/index.bin.zst).
// src/harvest.js collects the titles, encode() writes the file during the
// daily build, and the add-on opens it on the first search (see
// snapshot.searchIndex) and answers from memory, without asking anyone.
//
// The file is number columns plus text, not JSON, so opening it costs
// little: columns are used as they lie in memory and a title's names are
// read only when that title is shown.
//
//   titles  sorted best known first, so a lower position means more famous
//   words   every distinct word of every name, sorted, each with the
//           positions of the titles that have it, as gaps of 1 to 5 bytes
//
// Everything here is pure (no network), so it is tested directly.

const zlib = require('node:zlib');
const { promisify } = require('node:util');
const genres = require('./genres');
const { norm } = require('./store');

const VERSION = 2;
const GENRE_KEYS = genres.all('en').map((g) => g.key); // at most 32: one bit each
const LANGS = ['en', 'he'];
const SERIES = 1;
const INDIAN = 2;
const RUNNING = 4;
const MAX_ROWS = 1000;
const MAX_WORDS = 10;

const metahub = (imdb) => `https://images.metahub.space/poster/medium/${imdb}/img`;
const MAZE_IMAGES = 'https://static.tvmaze.com/uploads/images/medium_portrait/';

const clean = (s) => String(s || '').replace(/[\t\n\r]+/g, ' ').trim();
const wordsOf = (s) => norm(s).split(' ').filter(Boolean);
// The words a name is found by: its own, and hyphenated ones also written
// together, so "spiderman" finds "Spider-Man".
const indexWords = (s) => [...wordsOf(s), ...(s.match(/[\p{L}\p{N}]+(?:[-־‑–][\p{L}\p{N}]+)+/gu) || []).map((w) => norm(w).replace(/ /g, ''))];

// Which letters a word has, as 32 bits: two words whose masks differ in
// more than 2k bits can't be within k typos, which skips nearly every word.
function letters(w) {
  let m = 0;
  for (let i = 0; i < w.length; i++) m |= 1 << (w.charCodeAt(i) & 31);
  return m >>> 0;
}

function bits(x) {
  let n = 0;
  for (; x; x &= x - 1) n++;
  return n;
}

// Typing mistakes between two words (a letter added, dropped, changed or
// swapped with its neighbour), or max + 1 when there are more than `max`.
function typos(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let least = i;
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      row.push(v);
      if (v < least) least = v;
    }
    if (least > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}

// ---- Writing ----

// `records`: [{ t: 'tt..', series, fame, en, he, al: [names], y, end,
// running, g: [genre keys], in, img, maze }] (see harvest.js).
function encode(records, built = new Date().toISOString()) {
  const rows = [...records].sort((a, b) => b.fame - a.fame || (a.t < b.t ? -1 : 1));
  const n = rows.length;
  const col = {
    tt: new Uint32Array(n),
    fame: new Uint16Array(n),
    year: new Uint16Array(n),
    end: new Uint16Array(n),
    genres: new Uint32Array(n),
    flags: new Uint8Array(n),
    // Leading zeros matter in an IMDb id: its length is kept.
    digits: new Uint8Array(n),
  };
  const text = [];
  const postings = new Map();
  rows.forEach((r, i) => {
    col.tt[i] = Number(r.t.slice(2));
    col.digits[i] = r.t.length - 2;
    col.fame[i] = Math.min(65535, r.fame || 0);
    col.year[i] = r.y || 0;
    col.end[i] = r.end || 0;
    col.flags[i] = (r.series ? SERIES : 0) | (r.in ? INDIAN : 0) | (r.running ? RUNNING : 0);
    let mask = 0;
    for (const k of r.g || []) if (GENRE_KEYS.includes(k)) mask |= 1 << GENRE_KEYS.indexOf(k);
    col.genres[i] = mask >>> 0;
    const names = [r.en, r.he, ...(r.al || [])].map(clean);
    text.push([names[0], names[1], clean(r.img), r.maze || '', ...names.slice(2)].join('\t'));
    for (const w of new Set(names.flatMap(indexWords))) {
      if (!postings.has(w)) postings.set(w, []);
      postings.get(w).push(i);
    }
  });
  const words = [...postings.keys()].sort((a, b) => (a < b ? -1 : 1));
  const { blob: names, offsets: nameAt } = joinText(text);
  const { blob: post, offsets: postAt } = joinBytes(words.map((w) => gaps(postings.get(w))));

  const sections = {
    ...col,
    nameAt,
    letters: Uint32Array.from(words, letters),
    postAt,
    post,
    names,
    words: Buffer.from(words.join('\n')),
  };
  const head = { version: VERSION, built, count: n, genres: GENRE_KEYS, sections: {} };
  const parts = [];
  let at = 0;
  for (const [name, data] of Object.entries(sections)) {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    head.sections[name] = [data.constructor.name === 'Buffer' ? 'Uint8Array' : data.constructor.name, at, data.length];
    const pad = (4 - (bytes.length % 4)) % 4; // columns must start on a multiple of 4
    parts.push(bytes, Buffer.alloc(pad));
    at += bytes.length + pad;
  }
  let json = JSON.stringify(head);
  json += ' '.repeat((4 - ((Buffer.byteLength(json) + 4) % 4)) % 4);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(Buffer.byteLength(json));
  // Slow to write, once a day; quick to read. The window spans the whole file.
  const { ZSTD_c_compressionLevel, ZSTD_c_windowLog } = zlib.constants;
  return zlib.zstdCompressSync(Buffer.concat([size, Buffer.from(json), ...parts]), {
    params: { [ZSTD_c_compressionLevel]: 19, [ZSTD_c_windowLog]: 25 },
  });
}

// Rising positions as the gaps between them, 7 bits a byte, low bits first;
// the top bit says that more follows.
function gaps(positions) {
  const out = [];
  let last = 0;
  for (const p of positions) {
    let d = p - last;
    last = p;
    for (; d > 127; d >>>= 7) out.push((d & 127) | 128);
    out.push(d);
  }
  return Buffer.from(out);
}

const joinText = (list) => joinBytes(list.map((s) => Buffer.from(s)));

function joinBytes(buffers) {
  const offsets = new Uint32Array(buffers.length + 1);
  buffers.forEach((b, i) => (offsets[i + 1] = offsets[i] + b.length));
  return { blob: Buffer.concat(buffers), offsets };
}

// ---- Reading ----

const TYPES = { Uint8Array, Uint16Array, Uint32Array };

async function open(file) {
  const gzip = file[0] === 0x1f; // version 1
  const raw = await promisify(gzip ? zlib.gunzip : zlib.zstdDecompress)(file);
  // Own, aligned memory: number columns can't start at an odd address.
  const bytes = raw.byteOffset % 4 ? new Uint8Array(raw) : raw;
  const jsonSize = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  const head = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset + 4, jsonSize).toString());
  if (head.version !== VERSION && head.version !== 1) throw new Error(`index version ${head.version}`);
  const start = bytes.byteOffset + 4 + jsonSize;
  const col = {};
  for (const [name, [type, at, length]] of Object.entries(head.sections)) {
    col[name] = new TYPES[type](bytes.buffer, start + at, length);
  }
  if (head.version === 1) packPositions(col);
  return new SearchIndex(head, col);
}

// Version 1 (WikiMaze 0.3.0) kept whole positions. Read so that search goes on
// between a deploy and the first build that writes the current version.
function packPositions(col) {
  const lists = Array.from({ length: col.postAt.length - 1 }, (_, w) => gaps(col.post.subarray(col.postAt[w], col.postAt[w + 1])));
  const { blob, offsets } = joinBytes(lists);
  col.post = blob;
  col.postAt = offsets;
}

class SearchIndex {
  constructor(head, col) {
    this.built = head.built;
    this.count = head.count;
    this.genreKeys = head.genres;
    this.col = col;
    const buffer = (c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength);
    this.names = buffer(col.names);
    this.words = buffer(col.words).toString().split('\n');
  }

  fields(i) {
    return this.names.toString('utf8', this.col.nameAt[i], this.col.nameAt[i + 1]).split('\t');
  }

  // A title in the title store's shape (store.js), named in `lang`.
  entry(i, lang) {
    const { tt, digits, flags, year, end, genres: mask } = this.col;
    const [en, he, img, maze] = this.fields(i);
    const id = 'tt' + String(tt[i]).padStart(digits[i], '0');
    const name = (lang === 'he' && he) || en || he;
    const y = year[i] || undefined;
    const series = Boolean(flags[i] & SERIES);
    const until = flags[i] & RUNNING ? '-' : end[i] && end[i] !== y ? `-${end[i]}` : '';
    const e = {
      id,
      type: series ? 'series' : 'movie',
      name,
      poster: img ? MAZE_IMAGES + img : metahub(id),
      releaseInfo: y ? (series ? `${y}${until}` : String(y)) : undefined,
      year: y,
      g: this.genreKeys.filter((_, b) => mask[i] & (1 << b)),
    };
    if (en && en !== name) e.en = en;
    if (flags[i] & INDIAN) e.in = true;
    if (maze) e.maze = Number(maze);
    return e;
  }

  // One title by IMDb id, or null.
  get(id, lang) {
    const i = this.col.tt.indexOf(Number(String(id).slice(2)));
    if (i < 0) return null;
    const e = this.entry(i, lang);
    return e.id === id ? e : null;
  }

  // Positions in `words` of the words starting with `w`: [from, to).
  prefixRange(w) {
    const first = (test) => {
      let lo = 0;
      let hi = this.words.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (test(this.words[mid])) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    return [first((x) => x >= w), first((x) => x > w && !x.startsWith(w))];
  }

  // Stored words a typed word may stand for: [[position, weight]], the
  // surest first.
  variants(w, fuzzy) {
    const out = [];
    const [from, to] = this.prefixRange(w);
    for (let i = from; i < to; i++) {
      const same = this.words[i].length === w.length;
      if (same || w.length > 1) out.push([i, same ? 1 : 0.8]);
    }
    const max = !fuzzy || w.length < 3 || /^\d+$/.test(w) ? 0 : w.length < 6 ? 1 : 2;
    if (max) {
      const mask = letters(w);
      for (let i = 0; i < this.words.length; i++) {
        if (i >= from && i < to) continue;
        const x = this.words[i];
        if (Math.abs(x.length - w.length) > max || bits(this.col.letters[i] ^ mask) > 2 * max) continue;
        const d = typos(w, x, max);
        if (d <= max) out.push([i, (d === 1 ? 0.7 : 0.5) - (x[0] === w[0] ? 0 : 0.15)]);
      }
    }
    return out.sort((a, b) => b[1] - a[1]);
  }

  // Titles having every word of the query: [[position, score]]. When looking
  // for typos in three words or more, short ones ("of", "the") may be missing.
  matches(words, want, fuzzy) {
    const { flags, year, postAt, post } = this.col;
    const score = new Float32Array(this.count);
    const hits = new Uint16Array(this.count); // one bit per word of the query
    const last = new Uint8Array(this.count);
    words.forEach((w, n) => {
      for (const [v, weight] of this.variants(w, fuzzy)) {
        let i = 0;
        for (let p = postAt[v]; p < postAt[v + 1]; p++) {
          let gap = post[p] & 127;
          for (let shift = 7; post[p] > 127; shift += 7) gap |= (post[++p] & 127) << shift;
          i += gap;
          if (last[i] === n + 1) continue; // a surer variant matched already
          last[i] = n + 1;
          hits[i] |= 1 << n;
          score[i] += weight;
        }
      }
      // "dune 2021": the year picks a title that lacks it in its name.
      if (words.length > 1 && /^(19|20)\d\d$/.test(w)) {
        for (let i = 0; i < this.count; i++) {
          if (year[i] !== Number(w) || last[i] === n + 1) continue;
          last[i] = n + 1;
          hits[i] |= 1 << n;
          score[i] += 1;
        }
      }
    });
    const bitsOf = (list) => words.reduce((m, w, n) => (list.includes(w) ? m | (1 << n) : m), 0);
    const need = (fuzzy && words.length > 2 && bitsOf(words.filter((w) => w.length > 3))) || bitsOf(words);
    const out = [];
    for (let i = 0; i < this.count; i++) {
      if ((hits[i] & need) === need && want(i, flags[i])) out.push([i, score[i] / words.length]);
    }
    return out;
  }

  // Search: titles of `type` whose names (any language, other titles
  // included) match `q`, best first, as store entries named in `lang`.
  // Typos are looked for only when few titles fit as typed; a word typed
  // right still counts more.
  search(q, { type, lang = 'en', genre, from, to, india = true } = {}) {
    const words = [...new Set(wordsOf(q))].slice(0, MAX_WORDS);
    if (!words.length) return [];
    const bit = genre ? 1 << this.genreKeys.indexOf(genre) : 0;
    if (genre && !this.genreKeys.includes(genre)) return [];
    const { year, genres: mask } = this.col;
    const want = (i, f) =>
      (!type || Boolean(f & SERIES) === (type === 'series')) &&
      (india || !(f & INDIAN)) &&
      (!bit || (mask[i] & bit) !== 0) &&
      (!from || year[i] >= from) &&
      (!to || (year[i] > 0 && year[i] <= to));
    let rows = this.rank(this.matches(words, want, false), words);
    if (rows.length < 5) rows = this.rank(this.matches(words, want, true), words);
    return rows.slice(0, MAX_ROWS).map((i) => this.entry(i, lang));
  }

  // Order: how well the words fit, how much of a name they cover, fame.
  rank(found, words) {
    const { fame } = this.col;
    const rough = found
      .map(([i, s]) => [i, 2 * s + Math.log2(1 + fame[i]) * 0.25])
      .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const whole = words.join(' ');
    const top = rough.slice(0, MAX_ROWS).map(([i, s]) => {
      const [en, he, , , ...other] = this.fields(i);
      let best = 0;
      for (const name of [en, he, ...other]) {
        const n = norm(name);
        if (!n) continue;
        const bare = n.replace(/^(the|a|an) /, '');
        let v = Math.min(1, words.length / n.split(' ').length) * 0.6;
        if (n === whole) v += 1.6;
        else if (bare === whole) v += 1.5;
        else if (n.startsWith(whole) || bare.startsWith(whole)) v += 0.5;
        // Other titles count a little less than the name shown.
        if (name !== en && name !== he) v *= 0.7;
        if (v > best) best = v;
      }
      return [i, s + best];
    });
    return top.sort((a, b) => b[1] - a[1] || a[0] - b[0]).map((x) => x[0]);
  }
}

module.exports = { encode, open, typos, LANGS };
