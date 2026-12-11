// STAGING-ONLY connection probe (Phase 5F). A tiny STANDALONE server: it is NOT part of the backend, imports nothing from it, and is never built into dist/.
// It answers with connection metadata only, so an operator can see what a request looks like AFTER Vercel and Render have handled it.
//
// Deploy it as its OWN throwaway staging service (never in the production service, never in a service that has database credentials), point a STAGING Vercel
// deployment's backend URL at it for the duration of the test, then delete the service. docs/deployment/staging-proxy/RUNBOOK.md explains the whole procedure.
//
// Built-in limits (all of them must hold, or it does nothing):
//   - refuses to start unless PROXY_PROBE_ENABLED is exactly "yes-this-is-a-staging-environment";
//   - refuses to start without PROXY_PROBE_TOKEN (24-64 letters/digits: a path segment the portal proxy also accepts) and a PROXY_PROBE_LABEL starting with "staging";
//   - answers ONLY a request whose last path segment is the token (comparison in constant time); every other path is a bare 404 that reveals nothing;
//   - expires by itself: after PROXY_PROBE_TTL_MINUTES (default 60, max 240) or 600 answered probes it answers 404 to everything (it does not exit: a platform
//     would restart an exited service and silently re-arm it) - delete the service when you are done;
//   - returns: the TCP peer and local address, the HTTP version and method, and the VALUES of an explicit allow-list of forwarding headers; every other header is
//     reported by NAME only (never a value). Cookie, Authorization and the like are therefore never echoed, even if some client sent them;
//   - holds no secret besides the token, reads no file and no database, makes no outgoing connection, and stores nothing.
//
//   PROXY_PROBE_ENABLED=yes-this-is-a-staging-environment PROXY_PROBE_TOKEN=<random> PROXY_PROBE_LABEL=staging-1 PORT=4999 node probe-server.mjs
import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';

export const ENABLE_VALUE = 'yes-this-is-a-staging-environment';
export const MAX_ANSWERS = 600;
const TOKEN_PATTERN = /^[A-Za-z0-9]{24,64}$/;
const LABEL_PATTERN = /^staging[A-Za-z0-9._-]{0,40}$/;

/** Forwarding headers whose VALUES are reported. Everything else: the name only. */
export const VALUE_ALLOW_LIST = [
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port', 'x-real-ip', 'forwarded', 'via', 'x-client-ip',
  'cf-connecting-ip', 'true-client-ip', 'fly-client-ip', 'x-vercel-forwarded-for', 'x-vercel-id', 'rndr-id', 'x-request-start',
  'host', 'origin', 'user-agent', 'accept',
];
/** Never given a value, even if one were ever added to the allow-list by mistake. */
const FORBIDDEN_VALUES = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

export function resolveProbeConfig(source) {
  if (source.PROXY_PROBE_ENABLED !== ENABLE_VALUE) return { ok: false, reason: `PROXY_PROBE_ENABLED must be exactly "${ENABLE_VALUE}"` };
  const token = source.PROXY_PROBE_TOKEN ?? '';
  if (!TOKEN_PATTERN.test(token)) return { ok: false, reason: 'PROXY_PROBE_TOKEN must be 24-64 letters or digits' };
  const label = source.PROXY_PROBE_LABEL ?? '';
  if (!LABEL_PATTERN.test(label)) return { ok: false, reason: 'PROXY_PROBE_LABEL must start with "staging"' };
  const raw = source.PROXY_PROBE_TTL_MINUTES;
  const ttl = raw === undefined || raw === '' ? 60 : Number(raw);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 240) return { ok: false, reason: 'PROXY_PROBE_TTL_MINUTES must be a whole number from 1 to 240' };
  return { ok: true, token, label, ttlMinutes: ttl };
}

const same = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function describeRequest(req, label) {
  const headers = {};
  const otherHeaderNames = [];
  for (const [name, value] of Object.entries(req.headers)) {
    if (VALUE_ALLOW_LIST.includes(name) && !FORBIDDEN_VALUES.has(name)) headers[name] = Array.isArray(value) ? value.join(' | ') : String(value).slice(0, 500);
    else otherHeaderNames.push(name);
  }
  return {
    probe: 'proxy-probe/1', label, probeId: randomUUID(), time: new Date().toISOString(),
    socket: { remoteAddress: req.socket.remoteAddress ?? null, remotePort: req.socket.remotePort ?? null, localAddress: req.socket.localAddress ?? null, localPort: req.socket.localPort ?? null },
    httpVersion: req.httpVersion, method: req.method,
    headers, otherHeaderNames: otherHeaderNames.sort(),
    // how many entries X-Forwarded-For arrived with: an appending hop shows more than one
    xffEntryCount: typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',').length : 0,
  };
}

export function createProbeServer(config, now = () => Date.now()) {
  const expiresAt = now() + config.ttlMinutes * 60_000;
  let answered = 0;
  return createServer((req, res) => {
    const finish = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    req.resume(); // a request body is never read
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (path === '/health') return finish(200, { ok: true }); // so the hosting platform's own health check can pass; no metadata
    const last = path.split('/').filter(Boolean).pop() ?? '';
    const live = now() < expiresAt && answered < MAX_ANSWERS;
    if (!live || !['GET', 'POST', 'HEAD'].includes(req.method ?? '') || !same(last, config.token)) return finish(404, undefined);
    answered += 1;
    const body = describeRequest(req, config.label);
    console.log(JSON.stringify({ ...body, path: path.replace(config.token, '<token>'), answered })); // the same metadata in the platform log (no token, no body, no cookie)
    return finish(200, body);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = resolveProbeConfig(process.env);
  if (!config.ok) {
    console.error(`proxy-probe: not started: ${config.reason}`);
    process.exit(2);
  }
  const port = Number(process.env.PORT ?? 4999);
  createProbeServer(config).listen(port, process.env.HOST ?? '0.0.0.0', () => {
    console.log(`proxy-probe: listening on ${port}, label ${config.label}, expires in ${config.ttlMinutes} minutes, at most ${MAX_ANSWERS} answers. DELETE THIS SERVICE WHEN THE TEST IS DONE.`);
  });
}
