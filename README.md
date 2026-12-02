# lastfm-gridmaker

A browser tool that turns a month of Last.fm scrobbles into a grid of album
covers, ranked by how many times each album was played. It also works for any
date range, like a single week or a four-month stretch, and any grid size from
1×1 to 20×20, with 10×10 as the default. The most-played album sits top-left
and the ranking reads left to right, top to bottom. Below the grid are the
ranked album list and the period's top 100 songs.

For over two years I've made a "Spotify 10×10" at the end of every month: a
grid of my most-played albums, built from my Last.fm data and labeled Spotify
because more people recognize it. I made them with Spotlistr and tapmusic.net,
but this month neither of them were working for me, so I wrote my own.

Doing it myself also let me fix something I'd worked around for years.
Some collage generators use Last.fm's rolling periods (7 days, 1 month,
3 months), which don't line up with calendar months. This tool counts
every play inside the month itself.

It also lists my most-played songs, which the grid tools I used before didn't.
When I post the 10×10 to my story, I try to pair it with one of my most-played
songs of the month, and having the ranked list right under the grid makes
that easy to pick.

The page is plain HTML, CSS and JavaScript with no build step. It's published
on GitHub Pages, and anyone can use it without a Last.fm account or API key:
requests go through a small Cloudflare Worker that holds the key. Locally, a
Node server with no dependencies does the same job.

## features

- Exact play counts for any calendar month or any range of days, in your local time zone
- Grid sizes from 1×1 to 20×20, exported as a PNG at 300px per cover (3000×3000 for 10×10)
- Two downloads: the plain grid, or the grid with a band above it showing the period and username
- Optional captions on each tile: artist, album, both, plus play counts and rank numbers
- Cover lookup through Last.fm and then iTunes for albums whose scrobbles carry no artwork, with text tiles as a last resort
- Ranked album and song lists that can be copied as plain text
- Layout and caption changes redraw instantly from cached data
- Settings (username, grid size, captions, period) are remembered in the browser

## running it locally

Requires Node 21.7 or later.

1. Get a free Last.fm API key at <https://www.last.fm/api/account/create>.
   Only the application name is required. The callback URL can be left blank,
   because this tool only reads public data and never signs in.
2. Copy `.env.example` to `.env` and fill it in:

   ```
   LASTFM_API_KEY=your key
   LASTFM_DEFAULT_USER=your username
   ```

3. Start the server:

   ```bash
   npm start
   ```

4. Open <http://localhost:8790>.

`.env` is gitignored, and the server is the only thing that reads it.

## publishing it

The published site is two pieces: the static page on GitHub Pages, and a
Cloudflare Worker that stands in for `server.js`. Both are free.

**The worker** (one-time setup, needs a free Cloudflare account):

```bash
npx wrangler login                         # opens the browser to sign in
npx wrangler secret put LASTFM_API_KEY   --config worker/wrangler.toml            # paste the key when prompted
npm run worker:deploy                      # prints the worker's address
```

Put the printed address into `WORKER_URL` in `js/api-base.js`, and make sure
`ALLOWED_ORIGINS` in `worker/wrangler.toml` matches the Pages site's origin
(for `https://<user>.github.io/lastfm-gridmaker/`, that's
`https://<user>.github.io`). After changing either file, deploy the worker again.

**The page:** in the repository's settings on GitHub, under Pages, publish
from the `main` branch, root folder. The page detects that it isn't on
localhost and sends its requests to the worker.

To try the worker locally before deploying, put the key in
`worker/.dev.vars` (gitignored, same `LASTFM_API_KEY=` format as `.env`, plus
an `ALLOWED_ORIGINS=` line listing the local origin) and run
`npm run worker:dev`.

## how it works

This section walks through the problems the tool has to solve, in the order
the data flows through it.

### 1. getting exact counts

Last.fm offers two ways to ask what someone listened to.

**Chart endpoints** such as `user.getTopAlbums` return precomputed rankings,
but only for fixed periods (`7day`, `1month`, `3month`, `12month`, `overall`).
`1month` means the last 30 days from right now, so on 3 December it covers
3 November to 3 December. There is no way to ask for "November".

**`user.getRecentTracks`** returns the raw scrobble history, one row per play,
and accepts `from` and `to` timestamps. That is the one this tool uses: it
downloads every scrobble in the chosen month or date range and counts them
itself. More requests,
but the numbers are exact and any date range works.

### 2. defining "a month" (and any other period)

A month boundary is a moment in time, and which moment depends on where you
are: midnight on 1 November in New York is 04:00 UTC. The API takes UTC unix
timestamps, so `monthPeriod()` in `js/period.js` builds the boundaries with the
local-time `Date` constructor and converts them:

```js
const start = new Date(year, month - 1, 1);  // local midnight on the 1st
const nextStart = new Date(year, month, 1);  // local midnight on the 1st of next month
return [Math.floor(start / 1000), Math.floor(nextStart / 1000) - 1]; // inclusive, unix seconds
```

Deriving the end from the start of the next month also gets daylight saving
right for free. November in the US starts in EDT and ends in EST, and the
range comes out one hour longer than 30 × 24 hours, as it should.

Date ranges (`rangePeriod()`) work the same way at the scale of days. Both ends
are included, so the range runs from midnight at the start of the first day to
midnight after the last, minus one second. The day after is computed with
`setDate(date + 1)` rather than by adding 24 hours, because the day the clocks
change is 23 or 25 hours long.

Every period also records whether it has ended yet. Finished periods are
cached, so going back to one is instant, but a period that includes today is
always refetched, since it's still gaining scrobbles.

### 3. paging, politely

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
  each page is normalized with `[].concat(track)`.
- If something is playing right now, it appears at the top of page 1 marked
  `nowplaying`. It has not been scrobbled yet, so it is skipped.

### 4. ranking

Albums and songs share one ranking function. Each scrobble is reduced to a key
of lowercased artist plus name, and plays are counted in a `Map`. Lowercasing
merges spellings like "Music for the Masses" and "Music For The Masses" that
are the same release under different tags.

Play counts tie often, especially further down a 100-album grid, so ties need
a rule that gives the same answer every time. The tie-breaks are, in order:

1. The album first played earlier in the period ranks higher
2. Artist name, alphabetically
3. Album or song title, alphabetically

### 5. covers

Each scrobble carries the album's artwork URLs, but sometimes they are empty
or point to Last.fm's gray star placeholder. The placeholder has an ordinary
looking URL, so it is recognized by its file hash. Albums on the grid that
still have no cover go through two more lookups:

1. **Last.fm `album.getInfo`.** Scrobbles occasionally leave out artwork that
   the album's own page has.
2. **iTunes Search.** Last.fm simply has no artwork for a lot of small
   releases, especially self-released singles and EPs, and `album.getInfo`
   returns an empty image for them too. Apple's catalog usually has them.
   The search API needs no key and, like its image CDN, sends CORS headers,
   so it is called straight from the browser.

The iTunes step is mostly a matching problem. The same release is often
titled differently on each service: Last.fm has "BUTTER" where iTunes has
"BUTTER - Single", and "Sweet Pine Dream Navigator" is
"Sweet Pine Dream Navigator - EP". Both names are normalized before comparing
(lowercase, accents removed, "- Single" and "- EP" suffixes and bracketed
notes like "(Deluxe Edition)" dropped, punctuation removed), and a result only
counts if the album matches exactly after that and the artist names overlap.
A wrong cover is worse than a text tile, so anything less certain is skipped.

iTunes allows roughly 20 searches a minute, so these lookups run two at a time.
Albums neither source can match become text tiles with the album and artist
names.

### 6. drawing and exporting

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
image CDN does send that header, so covers load straight from Last.fm into the
browser. Without it, every image would also need to go through the server.

Caption text is drawn with a dark outline (`strokeText`, then `fillText` on
top) rather than over a shaded band, so it stays readable on any cover without
darkening the artwork. Canvas text also does not wait for webfonts to load,
so the renderer calls `document.fonts.load()` before drawing.

The titled download is built separately from what's on screen: a new canvas a
little taller than the grid, with the grid copied in below a band holding the
period and username. The band's height is a fixed share of the grid's width, so
it looks the same at any grid size, and both texts shrink together until they
fit side by side, which matters for a long range label on a narrow grid.

### 7. keeping the api key private

Anything the browser uses, the person using the browser can read. If the page
itself sent the key to Last.fm, it would sit in the JavaScript, in the request
URLs in the network tab, and anywhere the page was deployed. Hiding it in a
config file only keeps it out of git; it is still sent to every visitor.

The only way to keep a key secret from the browser is to never give it to the
browser. So the page doesn't talk to Last.fm directly. It calls this project's
own server, which adds the key and forwards the request:

```
browser                         server.js                          Last.fm
GET /api/lastfm?method=...  ->  adds api_key from .env       ->  ws.audioscrobbler.com
                            <-  passes the JSON back         <-
```

Some details that matter for a proxy like this:

- **An allowlist of methods.** The server only forwards `user.getRecentTracks`
  and `album.getInfo`. A proxy that forwards anything is a free way for anyone
  who can reach it to spend your key's rate limit.
- **Client keys are dropped.** Any `api_key` the browser sends is ignored, so
  the server's key is always the one used.
- **No hidden files are served.** The same server serves the static site, and
  it refuses any path with a segment starting with `.`, which keeps `.env` and
  `.git` out of reach. It also refuses paths that resolve outside the project.
- **Errors keep Last.fm's shape.** Proxy failures are returned as
  `{ error, message }` like Last.fm's own errors, so the client's retry logic
  treats both the same way.
- **Localhost only.** The server listens on `127.0.0.1`, so it can't be
  reached from other machines on the network.

Album art doesn't need this: image URLs carry no key, so they still load
directly from Last.fm's CDN.

### 8. publishing without a server

GitHub Pages only serves files. It can't run `server.js`, so on its own the
published page would have to send the key from the browser, which is exactly
what section 7 rules out. The fix is to run the proxy somewhere else and keep
the page on Pages:

```
browser (github pages)  ->  cloudflare worker (key stored as a secret)  ->  Last.fm
```

A Cloudflare Worker is a small function that runs on Cloudflare's servers in
response to HTTP requests. The free tier allows 100,000 requests a day, and one
monthly grid takes roughly 10 to 20, so it covers thousands of grids a day.

The forwarding code is the same in both places. `lib/lastfm-proxy.js` uses
only the standard `fetch` API, which Node and Workers both provide, so
`server.js` and `worker/index.js` are thin wrappers around it. A fix to the
proxy fixes both.

The worker is reachable by anyone on the internet, which the local server
isn't, so it adds two protections:

- **An origin check.** Browsers attach an `Origin` header to cross-site
  requests, naming the site that made them. The worker only answers requests
  from the published page's origin and only grants that origin CORS access, so
  other websites can't use it from their visitors' browsers. A script can fake
  the header, so this stops casual reuse, not a determined person.
- **A rate limit per visitor.** Cloudflare's rate limiting binding counts
  requests per IP address, and after 300 in a minute the worker answers with
  HTTP 429 and Last.fm's own rate limit error code (29). The page already
  retries that code with backoff, so a heavy but legitimate user just slows
  down. This is what limits someone who gets past the origin check.

Even if both were bypassed, all anyone could do is make the same two read-only
Last.fm requests the site makes. The API key can't change anything on a
Last.fm account; that needs the separate shared secret, which isn't used here.

The page picks its API address at runtime in `js/api-base.js`: on localhost it
uses relative `/api/...` paths, served by `server.js`, and anywhere else it
uses the worker's address. The same files work in both places without a build
step.

## project layout

```
server.js             local static file server and Last.fm proxy (reads .env)
lib/lastfm-proxy.js   the proxy itself, shared by server.js and the worker
worker/
  index.js            Cloudflare Worker: origin check, rate limit, proxy
  wrangler.toml       worker name, allowed origins, rate limit settings
package.json          npm scripts: start, worker:dev, worker:deploy
.env.example          template for .env (API key, default user, port)
index.html            page structure: settings rail, grid, ranked lists
css/style.css         styling and design tokens
js/
  app.js              form handling, caching, redraws, download and copy
  api-base.js         where API requests go: local server or the worker
  lastfm.js           API requests, paging, retries, ranking, cover lookup
  itunes.js           cover art fallback via the iTunes Search API
  period.js           months and date ranges: boundaries, labels, file names
  grid.js             canvas rendering, captions and the titled export band
```

## limitations

- Albums are grouped by name, so "Album" and "Album (Deluxe Edition)" count
  separately, as they do on Last.fm itself.
- Scrobbles with no album name are left out of the album ranking but still
  count toward songs.
- Long ranges take a while to fetch, since every page of scrobbles has to be
  downloaded. Four months of my listening (about 5,500 scrobbles) takes around
  15 seconds; a year of heavy listening could take a few minutes.
- Everyone using the published site shares one API key and its rate limit.
  That's fine at personal or small-community scale; heavy traffic could get
  the key throttled by Last.fm.
