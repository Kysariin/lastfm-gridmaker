/**
 * Page controller.
 *
 * Reads the form, fetches and ranks the scrobbles in a month or date range,
 * draws the grid and fills in the ranked lists. Ranked data is cached per user
 * and period, so layout and caption changes redraw immediately without another fetch.
 */

import {
  fetchScrobbles,
  rankAlbums,
  rankSongs,
  fillMissingCovers,
  LastfmError,
} from './lastfm.js';
import { renderGrid, addTitleBand } from './grid.js';
import { monthPeriod, rangePeriod, isoDate, isoMonth } from './period.js';
import { API_BASE } from './api-base.js';

/** How many songs the songs list shows. */
const SONG_LIMIT = 100;

const $ = (id) => document.getElementById(id);
const els = {
  form: $('form'),
  user: $('user'),
  month: $('month'),
  monthField: $('monthField'),
  rangeFields: $('rangeFields'),
  rangeStart: $('rangeStart'),
  rangeEnd: $('rangeEnd'),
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
const STORAGE_KEY = 'lastfm-gridmaker';
/** The key used before the project was renamed; read once and then removed. */
const LEGACY_STORAGE_KEY = 'lastfm-10x10';
const FIELDS = ['user', 'cols', 'rows', 'names', 'rangeStart', 'rangeEnd'];
const CHECKS = ['showPlays', 'showRank', 'skipNoCover'];

// ---- Saved settings ----
// Storage can be unavailable (private windows, blocked site data), so every
// access is guarded and the page works the same without it.

function loadSettings() {
  try {
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || legacy || '{}');
    for (const f of FIELDS) if (s[f] != null) els[f].value = s[f];
    for (const c of CHECKS) if (s[c] != null) els[c].checked = s[c];
    if (s.period) setPeriodKind(s.period);
    // Earlier versions stored the API key in the browser. Never carry it forward.
    delete s.apiKey;
    if (legacy !== null) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
      localStorage.removeItem(LEGACY_STORAGE_KEY);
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
    s.period = periodKind();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

// ---- Period ----

/** Which kind of period is selected: "month" or "range". */
const periodKind = () => els.form.elements.period.value;

/** Show the inputs for one kind of period. Hidden inputs are disabled so they skip validation. */
function setPeriodKind(kind) {
  els.form.elements.period.value = kind;
  const isRange = kind === 'range';
  els.monthField.hidden = isRange;
  els.month.disabled = isRange;
  els.rangeFields.hidden = !isRange;
  els.rangeStart.disabled = !isRange;
  els.rangeEnd.disabled = !isRange;
}

/** Defaults: last month (the most recent complete one), and the last 7 days for a range. */
function setPeriodDefaults() {
  const today = new Date();
  const lastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const weekAgo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  els.month.value = isoMonth(lastMonth);
  els.month.max = isoMonth(today);
  els.rangeStart.value = isoDate(weekAgo);
  els.rangeEnd.value = isoDate(today);
  els.rangeStart.max = els.rangeEnd.max = isoDate(today);
}

/** The period chosen in the form, or an error message if the range is backwards. */
function selectedPeriod() {
  if (periodKind() === 'month') return { period: monthPeriod(els.month.value) };
  const start = els.rangeStart.value;
  const end = els.rangeEnd.value;
  if (start > end) return { error: 'the start date is after the end date' };
  return { period: rangePeriod(start, end) };
}

function setStatus(msg, isError = false) {
  els.status.textContent = msg;
  els.status.classList.toggle('error', isError);
}

function clampInt(input, min, max) {
  const n = Math.min(max, Math.max(min, parseInt(input.value, 10) || min));
  input.value = n;
  return n;
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

// ---- Data ----

/** "user|from|to" -> { albums, songs, scrobbles } */
const cache = new Map();
/** The period currently on screen: { user, period, albums, songs, scrobbles }. */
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

  els.resultTitle.textContent = `${current.period.label} · ${current.user}`;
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

/** Form submit: fetch (or reuse) the chosen period, then draw it. */
async function make(event) {
  event.preventDefault();
  saveSettings();

  const user = els.user.value.trim();
  if (!user) return;
  const { period, error } = selectedPeriod();
  if (error) {
    setStatus(error, true);
    return;
  }

  const key = `${user.toLowerCase()}|${period.from}|${period.to}`;
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;

  // A period that hasn't ended is still gaining scrobbles, so always refetch it.
  if (cache.has(key) && !period.live) {
    current = { user, period, ...cache.get(key) };
    await draw();
    return;
  }

  els.go.disabled = true;
  setStatus('fetching scrobbles');
  try {
    const tracks = await fetchScrobbles({
      user,
      from: period.from,
      to: period.to,
      signal,
      onProgress: (done, total) => setStatus(`fetching scrobbles · page ${done} of ${total}`),
    });
    if (!tracks.length) {
      setStatus(`no scrobbles for ${user} in ${period.label}`, true);
      return;
    }
    const data = { albums: rankAlbums(tracks), songs: rankSongs(tracks), scrobbles: tracks.length };
    cache.set(key, data);
    current = { user, period, ...data };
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
 * Save the grid as a PNG named after the period, user and grid size.
 * With `titled`, a band above the grid carries the period and username;
 * without it, the image is just the covers.
 */
async function download(titled) {
  if (!current) return;
  const { cols, rows } = options();
  const image = titled
    ? await addTitleBand(els.canvas, current.period.label, current.user)
    : els.canvas;
  const name = `${current.period.slug}-${current.user}-${cols}x${rows}${titled ? '-titled' : ''}.png`;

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

// The local server supplies the default username from .env; the public worker leaves it blank.
try {
  const config = await fetch(`${API_BASE}/api/config`).then((r) => r.json());
  if (config.defaultUser) els.user.value = config.defaultUser;
} catch {
  /* no default user */
}

setPeriodDefaults();
setPeriodKind('month');
loadSettings();
els.form.addEventListener('submit', make);
for (const radio of els.form.elements.period) {
  radio.addEventListener('change', () => {
    setPeriodKind(periodKind());
    saveSettings();
  });
}
// Keep the end date from being picked before the start date.
els.rangeStart.addEventListener('change', () => (els.rangeEnd.min = els.rangeStart.value));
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
