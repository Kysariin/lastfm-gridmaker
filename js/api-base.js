/**
 * Where the page sends its API requests.
 *
 * Run locally with `npm start`, server.js serves both the page and /api, so
 * requests stay on the same origin. Published on GitHub Pages there is no
 * server, so they go to the Cloudflare worker (worker/index.js) instead.
 */

/** The deployed worker's address, printed by `npm run worker:deploy`. */
export const WORKER_URL = 'https://lastfm-gridmaker.WORKERS_SUBDOMAIN.workers.dev';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Prefix for /api/... paths: empty locally, the worker's address when published. */
export const API_BASE = LOCAL_HOSTS.has(location.hostname) ? '' : WORKER_URL;
