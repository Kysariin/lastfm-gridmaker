/**
 * Last.fm proxy core, shared by the local server (server.js) and the Cloudflare
 * worker (worker/index.js) so both forward requests exactly the same way.
 *
 * It takes the browser's query parameters, checks the method against an
 * allowlist, swaps in the real API key and calls Last.fm. It uses only the
 * standard fetch API, so it runs unchanged in Node and in Workers.
 */

const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/';
const UPSTREAM_TIMEOUT_MS = 15_000;

/**
 * The only Last.fm methods the proxy will call. Without a list, anyone who can
 * reach the proxy could spend this key's rate limit on arbitrary requests.
 */
const ALLOWED_METHODS = new Set(['user.getrecenttracks', 'album.getinfo']);

/**
 * Forward one Last.fm call with `apiKey` added, returning `{ status, body }`
 * where body is a JSON string. Errors use Last.fm's own `{ error, message }`
 * shape so the browser handles proxy failures and API failures the same way.
 *
 * @param {URLSearchParams} query  the browser's parameters (any api_key is ignored)
 * @param {string} apiKey
 */
export async function proxyLastfm(query, apiKey) {
  const fail = (status, error, message) => ({ status, body: JSON.stringify({ error, message }) });

  if (!apiKey) return fail(500, 0, 'The proxy has no LASTFM_API_KEY set');

  const method = query.get('method')?.toLowerCase();
  if (!ALLOWED_METHODS.has(method)) return fail(400, 3, 'Method not available through this proxy');

  const upstream = new URL(LASTFM_API);
  for (const [key, value] of query) {
    if (key !== 'api_key' && key !== 'format') upstream.searchParams.set(key, value);
  }
  upstream.searchParams.set('api_key', apiKey);
  upstream.searchParams.set('format', 'json');

  try {
    const response = await fetch(upstream, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    return { status: response.status, body: await response.text() };
  } catch {
    // Code 16 is Last.fm's "temporary error", which the browser retries.
    return fail(502, 16, 'Could not reach Last.fm');
  }
}
