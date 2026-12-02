# lastfm-10x10

A browser tool that turns one month of Last.fm scrobbles into a 10×10 grid of
album covers, ranked by how many times each album was played. The most-played
album sits top-left and the ranking reads left to right, top to bottom. Below
the grid are the ranked album list and the month's top 100 songs.

For over two years I've made a "Spotify 10×10" at the end of every month: a
grid of my most-played albums, built from my Last.fm data and labelled Spotify
because more people recognise it. I made them with Spotlistr and tapmusic.net,
and this month neither of them was working, so I wrote my own.

Writing it myself also let me fix something I'd worked around for years.
Collage generators like tapmusic use Last.fm's rolling periods (7 days,
1 month, 3 months), which don't line up with calendar months. This tool counts
every play inside the month itself.

It is plain HTML, CSS and JavaScript with no dependencies and no build step.

## Features

- Exact play counts for any calendar month, in your local time zone
- Grid sizes from 1×1 to 20×20, exported as a PNG at 300px per cover (3000×3000 for 10×10)
- Optional captions on each tile: artist, album, both, plus play counts and rank numbers
- Cover lookup for albums whose scrobbles carry no artwork, with text tiles as a fallback
- Ranked album and song lists that can be copied as plain text
- Layout and caption changes redraw instantly from cached data

## Running it

The scripts are ES modules, which browsers will not load from a `file://`
page, so the folder has to be served over HTTP. Any static server works:

```bash
python -m http.server 8790
```

Then open <http://localhost:8790>.

### API key

Last.fm requires an API key for every request. Keys are free from
<https://www.last.fm/api/account/create>; only the application name is
required, and the callback URL can be left blank because this tool only reads
public data and never signs in.

To keep the key out of the page, copy `js/config.example.js` to `js/config.js`
and fill it in:

```js
export const API_KEY = 'your key';
export const DEFAULT_USER = 'your username';
```

`js/config.js` is gitignored. Without it, the page shows a field for the key
and remembers it in `localStorage`.

## How it works

This section walks through the problems the tool has to solve, in the order
the data flows through it.

### 1. Getting exact monthly counts

Last.fm offers two ways to ask what someone listened to.

**Chart endpoints** such as `user.getTopAlbums` return precomputed rankings,
but only for fixed periods (`7day`, `1month`, `3month`, `12month`, `overall`).
`1month` means the last 30 days from right now, so on 3 December it covers
3 November to 3 December. There is no way to ask for "November".

**`user.getRecentTracks`** returns the raw scrobble history, one row per play,
and accepts `from` and `to` timestamps. That is the one this tool uses: it
downloads every scrobble in the month and counts them itself. More requests,
but the numbers are exact and any date range works.

### 2. Defining "a month"

A month boundary is a moment in time, and which moment depends on where you
are: midnight on 1 November in New York is 04:00 UTC. The API takes UTC unix
timestamps, so `monthRange()` builds the boundaries with the local-time `Date`
constructor and converts them:

```js
const start = new Date(year, month - 1, 1);  // local midnight on the 1st
const nextStart = new Date(year, month, 1);  // local midnight on the 1st of next month
return [Math.floor(start / 1000), Math.floor(nextStart / 1000) - 1]; // inclusive, unix seconds
```

Deriving the end from the start of the next month also gets daylight saving
right for free. November in the US starts in EDT and ends in EST, and the
range comes out one hour longer than 30 × 24 hours, as it should.

### 3. Paging, politely

`getRecentTracks` returns at most 200 scrobbles per page, so a month of
listening is usually several pages. The first request reports how many pages
there are; the rest are fetched in parallel through a small worker pool:

```js
async function pool(items, limit, task) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await task(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
}
```

Each worker takes the next index as soon as it is free. JavaScript runs on a
single thread, so `next++` can never be claimed twice. With `limit` set to 4,
at most four requests are in flight. That keeps the request rate close to
Last.fm's guideline of about five per second, and is still several times faster
than fetching pages one by one. (The snippet is trimmed; the full version in
`js/lastfm.js` also collects results in input order.)

Failures are sorted into two kinds. Network errors, HTTP 5xx and 429, and
Last.fm's own "temporary" error codes (8, 11, 16, 29) are retried with
exponential backoff: 0.8s, 1.6s, 3.2s, 6.4s. Errors that will not fix
themselves, like an invalid key (10), an unknown user (6) or a private
profile (17), are shown immediately.

Two quirks of the response format are handled while flattening pages:

- A page holding exactly one track returns it as an object, not an array, so
  each page is normalised with `[].concat(track)`.
- If something is playing right now, it appears at the top of page 1 marked
  `nowplaying`. It has not been scrobbled yet, so it is skipped.

### 4. Ranking

Albums and songs share one ranking function. Each scrobble is reduced to a key
of lowercased artist plus name, and plays are counted in a `Map`. Lowercasing
merges spellings like "Music for the Masses" and "Music For The Masses" that
are the same release under different tags.

Play counts tie often, especially further down a 100-album grid, so ties need
a rule that gives the same answer every time. The tie-breaks are, in order:

1. The album first played earlier in the month ranks higher
2. Artist name, alphabetically
3. Album or song title, alphabetically

### 5. Covers

Each scrobble carries the album's artwork URLs, but sometimes they are empty
or point to Last.fm's grey star placeholder. The placeholder has an ordinary
looking URL, so it is recognised by its file hash. Albums on the grid that
still have no cover get one `album.getInfo` lookup; any that Last.fm doesn't
know become a text tile with the album and artist names.

### 6. Drawing and exporting

The grid is drawn on a `<canvas>` at full export size and scaled down with CSS
for display, so the PNG you download is exactly what is on screen.

The catch is that canvases are protected against leaking images across
origins. Drawing an image from another site **taints** the canvas, after which
`toBlob()` throws a security error and nothing can be exported. The way around
it is CORS: the image is requested with

```js
image.crossOrigin = 'anonymous';
```

and the image server answers with `Access-Control-Allow-Origin: *`. Last.fm's
image CDN does send that header, which is what makes a purely client-side
version of this tool possible. Without it, every cover would need to go
through a proxy server.

Caption text is drawn with a dark outline (`strokeText`, then `fillText` on
top) rather than over a shaded band, so it stays readable on any cover without
darkening the artwork. Canvas text also does not wait for webfonts to load,
so the renderer calls `document.fonts.load()` before drawing.

## Project layout

```
index.html            page structure: settings rail, grid, ranked lists
css/style.css         styling and design tokens
js/
  app.js              form handling, caching, redraws, download and copy
  lastfm.js           API requests, paging, retries, ranking, cover lookup
  grid.js             canvas rendering and captions
  config.example.js   template for js/config.js (API key, default user)
```

## Limitations

- Albums are grouped by name, so "Album" and "Album (Deluxe Edition)" count
  separately, as they do on Last.fm itself.
- Scrobbles with no album name are left out of the album ranking but still
  count toward songs.
- A very heavy month (tens of thousands of scrobbles) takes a while to fetch,
  since every page has to be downloaded.
- The API key is visible to anyone who opens the page's source. That is
  normal for a client-side Last.fm app, because every call made here is a
  public read, but it is why the key lives in a gitignored file.
