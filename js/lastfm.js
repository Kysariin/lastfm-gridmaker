/**
 * Last.fm data layer.
 *
 * Fetches every scrobble in a time range and ranks the albums and songs in it
 * by play count. Requests go to this project's own server (server.js), which
 * adds the API key and forwards them to Last.fm, so the key never reaches the
 * browser.
 *
 * API reference: https://www.last.fm/api
 */

import { findItunesCover } from './itunes.js';

/** The server's proxy endpoint. It accepts the same query parameters as Last.fm, minus the key. */
const API_ROOT = '/api/lastfm';

/** Largest page size user.getRecentTracks accepts. */
const PAGE_SIZE = 200;

/** Requests in flight at once. Last.fm asks clients to stay under ~5 per second. */
const CONCURRENCY = 4;

/** Retries for transient failures, with exponential backoff starting at this delay. */
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = 800;

/**
 * Last.fm error codes that describe a temporary condition and are worth retrying:
 * 8 operation failed, 11 service offline, 16 temporary error, 29 rate limit exceeded.
 */
const RETRYABLE_CODES = new Set([8, 11, 16, 29]);

/**
 * Last.fm serves this grey star image when an album has no artwork. Its URL looks
 * like any other cover, so it is recognised by its file hash and treated as missing.
 */
const PLACEHOLDER_HASH = '2a96cbd8b46e442fc41c2b86b821562f';

/** Image sizes in the API's `image` arrays, largest first. */
const IMAGE_SIZES = ['mega', 'extralarge', 'large', 'medium', 'small'];

/** An error reported by the Last.fm API itself, carrying its numeric error code. */
export class LastfmError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LastfmError';
    this.code = code;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `task` over `items` with at most `limit` running at a time.
 * Each worker pulls the next index until none are left; results keep input order.
 */
async function pool(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await task(items[i], i);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

/**
 * Call one API method and return its parsed JSON.
 * Network errors, 5xx/429 responses and retryable API errors are retried with backoff;
 * anything else (bad key, unknown user, private profile) is thrown immediately.
 */
async function call(params, signal) {
  const url = new URL(API_ROOT, location.origin);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  let lastError;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS * 2 ** (attempt - 1));

    let response;
    try {
      response = await fetch(url, { signal });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      lastError = error;
      continue;
    }

    // Last.fm reports most failures as a JSON body with an `error` code, sometimes with HTTP 200.
    const data = await response.json().catch(() => null);
    if (data?.error) {
      lastError = new LastfmError(data.message, data.error);
      if (RETRYABLE_CODES.has(data.error)) continue;
      throw lastError;
    }
    if (!response.ok) {
      lastError = new Error(`Last.fm returned HTTP ${response.status}`);
      if (response.status >= 500 || response.status === 429) continue;
      throw lastError;
    }
    return data;
  }
  throw lastError ?? new Error('Last.fm request failed');
}

/** The largest real cover URL in a Last.fm `image` array, or null if there is none. */
export function pickImage(images) {
  if (!Array.isArray(images)) return null;
  for (const size of IMAGE_SIZES) {
    const url = images.find((image) => image.size === size)?.['#text'];
    if (url && !url.includes(PLACEHOLDER_HASH)) return url;
  }
  return null;
}

/**
 * Every scrobble by `user` between `from` and `to` (inclusive, unix seconds).
 *
 * The first page reports how many pages exist; the rest are then fetched in
 * parallel. `onProgress(pagesDone, totalPages)` is called as each page arrives.
 */
export async function fetchScrobbles({ user, from, to, onProgress, signal }) {
  const params = { method: 'user.getrecenttracks', user, from, to, limit: PAGE_SIZE };

  const first = await call({ ...params, page: 1 }, signal);
  const totalPages = Number(first.recenttracks?.['@attr']?.totalPages) || 1;
  let done = 1;
  onProgress?.(done, totalPages);

  const remaining = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
  const rest = await pool(remaining, CONCURRENCY, async (page) => {
    const data = await call({ ...params, page }, signal);
    onProgress?.(++done, totalPages);
    return data;
  });

  const scrobbles = [];
  for (const page of [first, ...rest]) {
    // A page holding a single track returns it as an object rather than an array.
    for (const track of [].concat(page.recenttracks?.track ?? [])) {
      // The currently playing track is included at the top of page 1 but has not been scrobbled.
      if (track['@attr']?.nowplaying) continue;
      scrobbles.push(track);
    }
  }
  return scrobbles;
}

const text = (value) => (value ?? '').trim();
const artistOf = (track) => text(track.artist?.['#text'] ?? track.artist?.name);

/**
 * Count scrobbles per group and sort by plays, most first.
 *
 * `describe(track)` returns the group's display fields, or null to skip the track.
 * Groups are matched case-insensitively on artist plus `name` (album or song title).
 * Ties go to whichever was first played earlier in the range, then alphabetical.
 * `onPlay(entry, track)` lets callers collect extra data from each scrobble.
 */
function rank(scrobbles, describe, onPlay) {
  const groups = new Map();
  for (const track of scrobbles) {
    const fields = describe(track);
    if (!fields) continue;

    const key = `${fields.artist.toLowerCase()}\u0000${fields.name.toLowerCase()}`;
    const playedAt = Number(track.date?.uts) || 0;
    let entry = groups.get(key);
    if (!entry) {
      entry = { ...fields, plays: 0, firstPlayed: playedAt };
      groups.set(key, entry);
    }
    entry.plays++;
    if (playedAt && playedAt < entry.firstPlayed) entry.firstPlayed = playedAt;
    onPlay?.(entry, track);
  }

  return [...groups.values()].sort(
    (a, b) =>
      b.plays - a.plays ||
      a.firstPlayed - b.firstPlayed ||
      a.artist.localeCompare(b.artist) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * Albums ranked by play count: `{ artist, album, plays, image, firstPlayed }`.
 * Scrobbles without an album name are skipped, since they have no cover to show.
 */
export function rankAlbums(scrobbles) {
  return rank(
    scrobbles,
    (track) => {
      const artist = artistOf(track);
      const album = text(track.album?.['#text']);
      return artist && album ? { artist, name: album, album, image: null } : null;
    },
    // Any scrobble of the album may carry the artwork, so keep the first one that does.
    (entry, track) => {
      if (!entry.image) entry.image = pickImage(track.image);
    },
  );
}

/** Songs ranked by play count: `{ artist, title, album, plays, firstPlayed }`. */
export function rankSongs(scrobbles) {
  return rank(scrobbles, (track) => {
    const artist = artistOf(track);
    const title = text(track.name);
    return artist && title ? { artist, name: title, title, album: text(track.album?.['#text']) } : null;
  });
}

/** iTunes allows roughly 20 searches a minute, so its lookups run two at a time. */
const ITUNES_CONCURRENCY = 2;

/**
 * Look up covers for albums that have none, in two passes.
 *
 * 1. Last.fm album.getInfo. Scrobbles sometimes omit artwork that the album page has.
 * 2. iTunes Search, for albums Last.fm has no artwork for at all, which is common
 *    for self-released singles and EPs.
 *
 * Albums neither source can match are left without an image and drawn as text tiles.
 */
export async function fillMissingCovers(albums, signal) {
  await pool(albums.filter((album) => !album.image), CONCURRENCY, async (album) => {
    try {
      const params = { method: 'album.getinfo', artist: album.artist, album: album.album, autocorrect: 1 };
      const data = await call(params, signal);
      album.image = pickImage(data.album?.image);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
    }
  });

  await pool(albums.filter((album) => !album.image), ITUNES_CONCURRENCY, async (album) => {
    album.image = await findItunesCover(album.artist, album.album, signal);
  });
}

/**
 * The first and last second of a calendar month ("2026-11") as unix timestamps,
 * in the viewer's local time zone so the month matches what they consider "November".
 */
export function monthRange(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  const start = new Date(year, month - 1, 1);
  const nextStart = new Date(year, month, 1);
  return [Math.floor(start / 1000), Math.floor(nextStart / 1000) - 1];
}
