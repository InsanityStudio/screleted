// Cloudflare Worker: CORS proxy + edge cache for api.scratch.mit.edu
// plus /__exists/USERNAME (does the website profile still exist?),
// /__featured/USERNAME (featured project + label from the old site API)
// and /__following/USERNAME?page=N (studios the user follows, from the old 2.0 list page).

const ALLOWED = [
  'https://insanitystudio.github.io',
  'https://screleted.github.io',
  'https://screleted.pages.dev',
  // 'http://localhost:8000',   // local testing
];
// Cloudflare Pages preview deployments, e.g. https://abc123.screleted.pages.dev
const isAllowed = origin =>
  ALLOWED.includes(origin) || /^https:\/\/[a-z0-9-]+\.screleted\.pages\.dev$/.test(origin);

const UA = 'Mozilla/5.0 (compatible; ProfileViewer)';
const API_PREFIXES = ['/users/', '/projects/', '/studios/'];   // not an open proxy
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_PAGE = 1000;
const TTL = 300;          // seconds, successful responses
const TTL_MISS = 60;      // seconds, 404s
const TIMEOUT_MS = 8000;

const cacheControl = status =>
  status >= 200 && status < 300 ? `public, max-age=${TTL}, stale-while-revalidate=600`
  : status === 404 ? `public, max-age=${TTL_MISS}`
  : 'no-store';

const reply = (body, status, type) =>
  new Response(body, { status, headers: { 'Content-Type': type, 'Cache-Control': cacheControl(status) } });

async function fromScratchAPI(url) {
  const r = await fetch('https://api.scratch.mit.edu' + url.pathname + url.search, {
    headers: { 'User-Agent': UA, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return reply(r.body, r.status, r.headers.get('Content-Type') || 'application/json');
}

// Deleted accounts: scratch.mit.edu/users/NAME/ answers 404 even though the API still has data.
async function fromExists(name) {
  let status = 0;
  try {
    const r = await fetch('https://scratch.mit.edu/users/' + encodeURIComponent(name) + '/', {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = r.status;
    if (r.body) r.body.cancel();
  } catch (e) { /* status 0 = unknown */ }
  const exists = status === 200 ? true : status === 404 ? false : null;
  // Only cache definite answers
  return reply(JSON.stringify({ exists, status }), exists === null ? 503 : 200, 'application/json');
}

// Featured project + its label ("Work In Progress", ...) from the old site API.
async function fromFeatured(name) {
  try {
    const r = await fetch('https://scratch.mit.edu/site-api/users/all/' + encodeURIComponent(name) + '/', {
      headers: { 'User-Agent': UA, 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return reply(r.body, r.status, 'application/json');
  } catch (e) {
    return reply('{}', 502, 'application/json');
  }
}

// ---------- Studios a user follows ----------
// The API has no endpoint for this, but the old 2.0 page still answers, even for deleted accounts:
// scratch.mit.edu/users/NAME/studios_following/?page=N  ->  "Studios I Follow (N)" + a list of studios.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const textOf = html => decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function parseFollowing(html, page) {
  // Every /studios/ID/ link, in page order. Each studio has an image link and a title link;
  // the first one with text gives the title.
  const byId = new Map();
  const linkRe = /<a\b[^>]*\bhref="(?:https?:\/\/scratch\.mit\.edu)?\/studios\/(\d+)\/?"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html))) {
    const id = Number(m[1]);
    const title = textOf(m[2]);
    if (!byId.has(id)) byId.set(id, { id, title });
    else if (!byId.get(id).title && title) byId.get(id).title = title;
  }
  const studios = [...byId.values()];

  const head = /Studios I Follow\s*\(\s*([\d,]+)\s*\)/i.exec(html);
  const total = head ? parseInt(head[1].replace(/,/g, ''), 10) : null;

  // Pagination links: highest page number listed, and whether there is a next page.
  let pages = page;
  const pageRe = /href="[^"]*[?&]page=(\d+)[^"]*"/gi;
  while ((m = pageRe.exec(html))) pages = Math.max(pages, parseInt(m[1], 10));
  const hasNext = pages > page;

  return { total, page, pages, hasNext, studios };
}

async function fromFollowing(name, page) {
  try {
    const r = await fetch('https://scratch.mit.edu/users/' + encodeURIComponent(name) + '/studios_following/?page=' + page, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) {
      if (r.body) r.body.cancel();
      return reply(JSON.stringify({ error: r.status }), r.status === 404 ? 404 : 502, 'application/json');
    }
    const html = await r.text();
    return reply(JSON.stringify(parseFollowing(html, page)), 200, 'application/json');
  } catch (e) {
    return reply('{}', 502, 'application/json');
  }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': isAllowed(origin) ? origin : ALLOWED[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Max-Age': '86400',   // browsers skip repeat preflights for a day
      'Vary': 'Origin',
    };
    const withCors = res => {
      const h = new Headers(res.headers);
      for (const [k, v] of Object.entries(cors)) h.set(k, v);
      return new Response(res.body, { status: res.status, headers: h });
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });
    if (origin && !isAllowed(origin)) return new Response('Forbidden', { status: 403, headers: cors });

    const url = new URL(request.url);
    const path = url.pathname;
    let produce;
    let cacheUrl = url.toString();

    const special = /^\/__(exists|featured|following)\/(.*)$/.exec(path);
    if (special) {
      const kind = special[1];
      let name = '';
      try { name = decodeURIComponent(special[2]); } catch (e) { /* invalid */ }
      if (!NAME_RE.test(name)) return new Response('Bad username', { status: 400, headers: cors });
      if (kind === 'following') {
        const raw = url.searchParams.get('page') || '1';
        if (!/^\d{1,4}$/.test(raw) || +raw < 1 || +raw > MAX_PAGE) {
          return new Response('Bad page', { status: 400, headers: cors });
        }
        const page = +raw;
        // Canonical cache key: case-insensitive name, page only, so extra query strings can't bust the cache.
        cacheUrl = url.origin + '/__following/' + name.toLowerCase() + '?page=' + page;
        produce = () => fromFollowing(name, page);
      } else {
        produce = () => kind === 'exists' ? fromExists(name) : fromFeatured(name);
      }
    } else if (API_PREFIXES.some(p => path.startsWith(p))) {
      produce = () => fromScratchAPI(url);
    } else {
      return new Response('Not found', { status: 404, headers: cors });
    }

    // Edge cache shared by every visitor. Keyed by URL only; CORS headers are added afterwards,
    // so one cached copy serves all allowed origins.
    const cache = caches.default;
    const key = new Request(cacheUrl, { method: 'GET' });
    const hit = await cache.match(key);
    if (hit) return withCors(hit);

    let res;
    try { res = await produce(); }
    catch (e) { return new Response('Upstream error', { status: 502, headers: cors }); }

    if (cacheControl(res.status) !== 'no-store') ctx.waitUntil(cache.put(key, res.clone()));
    return withCors(res);
  },
};
