/**
 * Public Last.fm proxy, deployed as a Cloudflare Worker.
 *
 * GitHub Pages can only serve files, so the published page can't run server.js.
 * This worker takes its place: the page on Pages calls it, and it adds the API
 * key (stored as an encrypted Cloudflare secret) before forwarding to Last.fm.
 * The forwarding logic is shared with the local server in lib/lastfm-proxy.js.
 *
 * On top of that, a public endpoint needs:
 *   - an origin check, so only the published page gets CORS access
 *   - a per-visitor rate limit, so no one client can exhaust the key's quota
 *
 * Configuration (worker/wrangler.toml and secrets):
 *   LASTFM_API_KEY    secret, set with `npx wrangler secret put LASTFM_API_KEY`
 *   ALLOWED_ORIGINS   comma-separated origins allowed to call the worker
 *   LIMITER           rate limit binding (optional; skipped if absent)
 */

import { proxyLastfm } from '../lib/lastfm-proxy.js';

const JSON_TYPE = 'application/json; charset=utf-8';

function respond(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': JSON_TYPE, 'Cache-Control': 'no-store', ...headers },
  });
}

/** CORS headers for an allowed origin, or null if the origin isn't on the list. */
function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (!origin || !allowed.includes(origin)) return null;
  return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get('Origin'), env);

    // Browsers only send Origin on cross-site requests, so a missing or unknown
    // origin means the caller isn't the published page. This stops casual reuse
    // from other sites; scripts can fake the header, which the rate limit covers.
    if (!cors) return respond(403, { error: 0, message: 'Origin not allowed' });

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' },
      });
    }
    if (request.method !== 'GET') return respond(405, { error: 0, message: 'Method not allowed' }, cors);

    if (env.LIMITER) {
      const visitor = request.headers.get('CF-Connecting-IP') ?? 'unknown';
      const { success } = await env.LIMITER.limit({ key: visitor });
      // 29 is Last.fm's own rate limit code, which the page already retries with backoff.
      if (!success) return respond(429, { error: 29, message: 'Rate limit exceeded' }, cors);
    }

    if (url.pathname === '/api/lastfm') {
      const { status, body } = await proxyLastfm(url.searchParams, env.LASTFM_API_KEY);
      return respond(status, body, cors);
    }
    if (url.pathname === '/api/config') {
      // The public site has no default user; visitors type their own.
      return respond(200, { defaultUser: '' }, cors);
    }
    return respond(404, { error: 0, message: 'Not found' }, cors);
  },
};
