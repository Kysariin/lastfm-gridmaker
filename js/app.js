/**
 * Page controller.
 *
 * Reads the form, fetches and ranks a month of scrobbles, draws the grid and
 * fills in the ranked lists. Ranked data is cached per user and month, so
 * layout and caption changes redraw immediately without another fetch.
 */

import {
  fetchScrobbles,
  rankAlbums,
  rankSongs,
  fillMissingCovers,
  monthRange,
  LastfmError,
} from './lastfm.js';
import { renderGrid, addTitleBand } from './grid.js';

/** How many songs the songs list shows. */
const SONG_LIMIT = 100;

const $ = (id) => document.getElementById(id);
const els = {
  form: $('form'),
  user: $('user'),
  month: $('month'),
  cols: $('cols'),
  rows: $('rows'),
  names: $('names'),
  showPlays: $('showPlays'),
  showRank: $('showRank'),
  skipNoCover: $('skipNoCover'),
  go: $('go'),
  status: $('status'),
  empty: $('empty'),
  result: $('result'),
  resultTitle: $('resultTitle'),
  resultMeta: $('resultMeta'),
  canvas: $('canvas'),
  download: $('download'),
  downloadTitled: $('downloadTitled'),
  albumList: $('albumList'),
  albumCount: $('albumCount'),
  songList: $('songList'),
  songCount: $('songCount'),
};

/** Form values remembered between visits, saved to localStorage under STORAGE_KEY. */
const STORAGE_KEY = 'lastfm-10x10';
const FIELDS = ['user', 'cols', 'rows', 'names'];
const CHECKS = ['showPlays', 'showRank', 'skipNoCover'];

// ---- Saved settings ----
// Storage can be unavailable (private windows, blocked site data), so every
// access is guarded and the page works the same without it.

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    for (const f of FIELDS) if (s[f] != null) els[f].value = s[f];
    for (const c of CHECKS) if (s[c] != null) els[c].checked = s[c];
    // Earlier versions stored the API key in the browser. Remove it if present.
    if ('apiKey' in s) {
      delete s.apiKey;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    }
  } catch {
    /* storage unavailable */
  }
}

function saveSettings() {
  try {
    const s = {};
    for (const f of FIELDS) s[f] = els[f].value;
    for (const c of CHECKS) s[c] = els[c].checked;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

const ym = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

// Default to last month: that's the one with a complete chart.
function defaultMonth() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return ym(d);
}

const currentMonth = () => ym(new Date());

function setStatus(msg, isError = false) {
  els.status.textContent = msg;
  els.status.classList.toggle('error', isError);
}

function clampInt(input, min, max) {
  const n = Math.min(max, Math.max(min, parseInt(input.value, 10) || min));
  input.value = n;
  return n;
}

function monthLabel(yyyyMm) {
  const [y, m] = yyyyMm.split('-').map(Number);
  return new Date(y, m - 1, 1)
    .toLocaleDateString('en', { month: 'long', year: 'numeric' })
    .toLowerCase();
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

// ---- Data ----

/** "user|yyyy-mm" -> { albums, songs, scrobbles } */
const cache = new Map();
/** The month currently on screen: { user, month, albums, songs, scrobbles }. */
let current = null;
/** Albums placed on the grid by the last draw, in rank order. */
let shownAlbums = [];
/** Aborts in-flight requests when a new grid is requested before the last one finishes. */
let controller = null;

/**
 * Look up missing covers for the albums the grid will show. With skipNoCover on,
 * albums without art drop out, so the window widens until the grid can be filled.
 */
async function ensureCovers(albums, count, skipNoCover, signal) {
  let end = count;
  for (;;) {
    const batch = albums.slice(0, end).filter((a) => !a.coverChecked);
    if (batch.length) {
      setStatus('looking up missing covers');
      await fillMissingCovers(batch, signal);
      for (const a of batch) a.coverChecked = true;
    }
    if (!skipNoCover || end >= albums.length) return;
    const withCovers = albums.slice(0, end).filter((a) => a.image).length;
    if (withCovers >= count) return;
    end += count - withCovers;
  }
}

function options() {
  return {
    cols: clampInt(els.cols, 1, 20),
    rows: clampInt(els.rows, 1, 20),
    names: els.names.value,
    showPlays: els.showPlays.checked,
    showRank: els.showRank.checked,
    skipNoCover: els.skipNoCover.checked,
  };
}

/** One ranked row: rank · title over artist · plays. */
function row(rank, title, artist, plays) {
  const li = document.createElement('li');
  const r = document.createElement('span');
  r.className = 'rank';
  r.textContent = String(rank).padStart(2, '0');
  const what = document.createElement('span');
  what.className = 'what';
  const t = document.createElement('span');
  t.className = 'title';
  t.textContent = title;
  const a = document.createElement('span');
  a.className = 'artist';
  a.textContent = artist;
  what.append(t, a);
  const p = document.createElement('span');
  p.className = 'plays';
  p.textContent = plays;
  li.append(r, what, p);
  return li;
}

function renderLists() {
  els.albumCount.textContent = `${shownAlbums.length} of ${current.albums.length.toLocaleString()}`;
  els.albumList.replaceChildren(
    ...shownAlbums.map((a, i) => row(i + 1, a.album, a.artist, a.plays)),
  );
  const songs = current.songs.slice(0, SONG_LIMIT);
  els.songCount.textContent = `${songs.length} of ${current.songs.length.toLocaleString()}`;
  els.songList.replaceChildren(...songs.map((s, i) => row(i + 1, s.title, s.artist, s.plays)));
}

/**
 * Each draw takes a sequence number. Cover lookups and image loads are async, so
 * a draw that finishes after a newer one started is discarded rather than painted.
 */
let drawSeq = 0;

/** Redraw the grid and lists for `current` using the form's display options. */
async function draw() {
  if (!current) return;
  const seq = ++drawSeq;
  const opts = options();
  try {
    await ensureCovers(
      current.albums,
      opts.cols * opts.rows,
      opts.skipNoCover,
      controller?.signal,
    );
  } catch (e) {
    if (e.name === 'AbortError') return;
    // Cover lookup is best effort; draw with what we have.
  }
  if (seq !== drawSeq) return; // a newer redraw superseded this one
  const shown = await renderGrid(els.canvas, current.albums, opts, () => seq !== drawSeq);
  if (!shown) return;
  shownAlbums = shown;

  els.resultTitle.textContent = `${monthLabel(current.month)} · ${current.user}`;
  els.resultMeta.textContent = [
    plural(current.scrobbles, 'scrobble'),
    plural(current.albums.length, 'album'),
    plural(current.songs.length, 'song'),
  ].join(' · ');
  renderLists();
  els.empty.hidden = true;
  els.result.hidden = false;

  const missing = opts.cols * opts.rows - shown.length;
  setStatus(missing > 0 ? `not enough albums to fill ${plural(missing, 'slot')}` : '');
}

/** Form submit: fetch (or reuse) the chosen month, then draw it. */
async function make(event) {
  event.preventDefault();
  saveSettings();

  const user = els.user.value.trim();
  const month = els.month.value;
  if (!user || !month) return;

  const key = `${user.toLowerCase()}|${month}`;
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;

  // The current month is still changing, so always refetch it.
  if (cache.has(key) && month !== currentMonth()) {
    current = { user, month, ...cache.get(key) };
    await draw();
    return;
  }

  els.go.disabled = true;
  setStatus('fetching scrobbles');
  try {
    const [from, to] = monthRange(month);
    const tracks = await fetchScrobbles({
      user,
      from,
      to,
      signal,
      onProgress: (done, total) => setStatus(`fetching scrobbles · page ${done} of ${total}`),
    });
    if (!tracks.length) {
      setStatus(`no scrobbles for ${user} in ${monthLabel(month)}`, true);
      return;
    }
    const data = { albums: rankAlbums(tracks), songs: rankSongs(tracks), scrobbles: tracks.length };
    cache.set(key, data);
    current = { user, month, ...data };
    await draw();
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (e instanceof LastfmError) {
      const hint =
        e.code === 10
          ? ' Check LASTFM_API_KEY in .env.'
          : e.code === 6
            ? ' Check the username.'
            : e.code === 17
              ? ' This profile hides its listening history.'
              : '';
      setStatus(`Last.fm: ${e.message}.${hint}`, true);
    } else {
      setStatus(`Something went wrong: ${e.message}`, true);
    }
  } finally {
    els.go.disabled = false;
  }
}

// ---- Output ----

/**
 * Save the grid as a PNG named after the month, user and grid size.
 * With `titled`, a band above the grid carries the month and username;
 * without it, the image is just the covers.
 */
async function download(titled) {
  if (!current) return;
  const { cols, rows } = options();
  const image = titled
    ? await addTitleBand(els.canvas, monthLabel(current.month), current.user)
    : els.canvas;
  const name = `${current.month}-${current.user}-${cols}x${rows}${titled ? '-titled' : ''}.png`;

  image.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }, 'image/png');
}

/** Copy `lines` to the clipboard and briefly confirm on the button. */
async function copy(button, lines) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    button.textContent = 'copied';
  } catch {
    button.textContent = 'copy failed';
  }
  setTimeout(() => (button.textContent = label), 1500);
}

// ---- Startup ----

// The server supplies the default username from .env. The API key stays on the server.
try {
  const config = await fetch('/api/config').then((r) => r.json());
  if (config.defaultUser) els.user.value = config.defaultUser;
} catch {
  /* no default user */
}

loadSettings();
els.month.value = defaultMonth();
els.month.max = currentMonth();
els.form.addEventListener('submit', make);
els.download.addEventListener('click', () => download(false));
els.downloadTitled.addEventListener('click', () => download(true));
$('copyAlbums').addEventListener('click', (e) =>
  copy(e.currentTarget, shownAlbums.map((a, i) => `${i + 1}. ${a.artist} - ${a.album} (${a.plays})`)),
);
$('copySongs').addEventListener('click', (e) =>
  copy(
    e.currentTarget,
    current.songs.slice(0, SONG_LIMIT).map((s, i) => `${i + 1}. ${s.artist} - ${s.title} (${s.plays})`),
  ),
);

// Layout/caption changes redraw instantly from cached data.
for (const id of ['cols', 'rows', 'names', ...CHECKS]) {
  els[id].addEventListener('change', () => {
    saveSettings();
    draw();
  });
}
