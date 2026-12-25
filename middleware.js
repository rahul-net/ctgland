// ctgland failover front (https://ctgland.vercel.app) (Vercel Edge Middleware) — same pattern as
// ctgnid, simpler: Land standby serves all reads, so any healthy node can
// answer; prefer the writer so writes/bookmarks/QR tokens land there.
// Env (Vercel project settings, not in repo):
//   PRIMARY_ORIGIN=https://8084-<primary>.instabox.tech
//   BACKUP_ORIGIN=https://8084-<backup>.instabox.tech
// A node is healthy only when /health is exactly 200 (409 machine_cooldown
// is NOT healthy and its raw body must never reach visitors).
const PRIMARY_ORIGIN = (process.env.PRIMARY_ORIGIN ||
  'https://8084-agrh7cwwvdonpm3sa3stmau55q.instabox.tech').replace(/\/$/, '');
const BACKUP_ORIGIN = (process.env.BACKUP_ORIGIN ||
  'https://8084-agrjzhib5zrfhwkvti2ekbtbde.instabox.tech').replace(/\/$/, '');

let cache = { at: 0, primary: null, backup: null };

async function probe(origin) {
  const state = { healthy: false, writer: false, epoch: 0 };
  if (!origin) return state;
  try {
    const r = await fetch(origin + '/health', {
      signal: AbortSignal.timeout(4000),
      headers: { 'x-land-probe': '1' },
    });
    if (r.status !== 200) return state;
    state.healthy = true;
    state.writer = r.headers.get('x-land-role') === 'writer';
    state.epoch = parseInt(r.headers.get('x-land-epoch') || '0', 10) || 0;
  } catch (_) { /* unreachable / cooldown */ }
  return state;
}

async function nodes() {
  const now = Date.now();
  if (now - cache.at < 5000 && cache.primary) return cache;
  const [primary, backup] = await Promise.all([probe(PRIMARY_ORIGIN), probe(BACKUP_ORIGIN)]);
  cache = { at: now, primary, backup };
  return cache;
}

function pick({ primary, backup }) {
  const cand = [
    { origin: PRIMARY_ORIGIN, ...primary },
    { origin: BACKUP_ORIGIN, ...backup },
  ].filter((n) => n.healthy && n.origin);
  if (!cand.length) return null;
  cand.sort((a, b) =>
    (b.writer - a.writer) || (b.epoch - a.epoch));
  return cand[0].origin;
}

function switchingPage() {
  const html = '<!doctype html><html lang="bn"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="refresh" content="8"><title>জমি তথ্য</title></head>' +
    '<body style="font-family:\'Noto Sans Bengali\',\'Hind Siliguri\',sans-serif;' +
    'text-align:center;padding:48px 16px;background:#eef3ec;color:#17301f">' +
    '<h2>সার্ভার বদল হচ্ছে</h2><p>একটু অপেক্ষা করুন, পেজটি নিজে থেকে আবার খুলবে।</p>' +
    '</body></html>';
  return new Response(html, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '8' },
  });
}

async function proxy(origin, request, url) {
  const target = origin + url.pathname + url.search;
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', 'https');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }
  const res = await fetch(target, init);
  if (res.status === 409) return null; // Instabox cooldown: never serve raw
  const out = new Headers(res.headers);
  out.delete('content-encoding');
  out.delete('content-length');
  out.delete('transfer-encoding');
  const loc = out.get('location');
  if (loc) {
    try {
      const l = new URL(loc, origin);
      if (l.origin === new URL(origin).origin) {
        out.set('location', url.origin + l.pathname + l.search);
      }
    } catch (_) { /* keep as-is */ }
  }
  return new Response(res.body, { status: res.status, headers: out });
}

export default async function middleware(request) {
  const url = new URL(request.url);
  const state = await nodes();
  const first = pick(state);
  if (!first) return switchingPage();
  try {
    const res = await proxy(first, request, url);
    if (res) return res;
  } catch (_) { /* fall through to the other node */ }
  const other = first === PRIMARY_ORIGIN ? BACKUP_ORIGIN : PRIMARY_ORIGIN;
  const otherState = other === PRIMARY_ORIGIN ? state.primary : state.backup;
  if (other && otherState && otherState.healthy) {
    try {
      const res = await proxy(other, request, url);
      if (res) return res;
    } catch (_) { /* switching page below */ }
  }
  cache.at = 0; // force re-probe next request
  return switchingPage();
}

export const config = { matcher: '/:path*' };
