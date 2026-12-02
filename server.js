/**
 * Local server for lastfm-gridmaker.
 *
 * Serves the static site and proxies Last.fm API calls so the API key stays on
 * the server. The browser calls /api/lastfm?method=...; this server adds the key
 * from the environment and forwards the request. The key never appears in the
 * page, its source, or its network traffic.
 *
 * No dependencies. Requires Node 21.7+ for process.loadEnvFile().
 *
 *   LASTFM_API_KEY        required, from https://www.last.fm/api/account/create
 *   LASTFM_DEFAULT_USER   optional, prefills the username field
 *   PORT                  optional, defaults to 8790
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/';
const UPSTREAM_TIMEOUT_MS = 15_000;

/**
 * The only Last.fm methods the proxy will call. Without a list, anyone who can
 * reach the server could spend this key's rate limit on arbitrary requests.
 */
const ALLOWED_METHODS = new Set(['user.getrecenttracks', 'album.getinfo']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Read settings from .env if present. Real environment variables take precedence.
try {
  process.loadEnvFile(join(ROOT, '.env'));
} catch {
  /* no .env file */
}

const API_KEY = process.env.LASTFM_API_KEY?.trim();
const DEFAULT_USER = process.env.LASTFM_DEFAULT_USER?.trim() ?? '';
const PORT = Number(process.env.PORT) || 8790;

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME_TYPES['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Forward an allowed Last.fm call with the server's key added.
 * Errors use Last.fm's own `{ error, message }` shape so the client handles both alike.
 */
async function proxyLastfm(query, res) {
  if (!API_KEY) {
    return sendJson(res, 500, { error: 0, message: 'The server has no LASTFM_API_KEY set' });
  }
  const method = query.get('method')?.toLowerCase();
  if (!ALLOWED_METHODS.has(method)) {
    return sendJson(res, 400, { error: 3, message: 'Method not available through this proxy' });
  }

  const upstream = new URL(LASTFM_API);
  for (const [key, value] of query) {
    if (key !== 'api_key' && key !== 'format') upstream.searchParams.set(key, value);
  }
  upstream.searchParams.set('api_key', API_KEY);
  upstream.searchParams.set('format', 'json');

  try {
    const response = await fetch(upstream, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    res.writeHead(response.status, { 'Content-Type': MIME_TYPES['.json'], 'Cache-Control': 'no-store' });
    res.end(await response.text());
  } catch {
    // Code 16 is Last.fm's "temporary error", which the client retries.
    sendJson(res, 502, { error: 16, message: 'Could not reach Last.fm' });
  }
}

/** Serve a file from the project folder, refusing anything outside it or hidden. */
async function serveStatic(pathname, res) {
  const relative = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, '');
  const segments = relative.split(/[/\\]/);
  // Dotfiles and dot-folders (.env, .git) must never be served; neither may anything above ROOT.
  if (segments.some((s) => s.startsWith('.')) || relative.startsWith('..')) {
    res.writeHead(404).end('Not found');
    return;
  }

  const filePath = join(ROOT, relative || 'index.html');
  if (!filePath.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) {
    res.writeHead(404).end('Not found');
    return;
  }

  try {
    const body = await readFile(filePath);
    const type = MIME_TYPES[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type }).end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end('Method not allowed');
  } else if (url.pathname === '/api/lastfm') {
    await proxyLastfm(url.searchParams, res);
  } else if (url.pathname === '/api/config') {
    sendJson(res, 200, { defaultUser: DEFAULT_USER });
  } else {
    await serveStatic(url.pathname, res);
  }
}

const server = createServer((req, res) => {
  // A malformed request (e.g. a broken %-escape in the path) must fail that request, not the server.
  handle(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(400);
    res.end('Bad request');
  });
});

// Bound to localhost only: this is a personal tool, not a public service.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`lastfm-gridmaker running at http://localhost:${PORT}`);
  if (!API_KEY) console.warn('Warning: LASTFM_API_KEY is not set. Copy .env.example to .env and add your key.');
});
