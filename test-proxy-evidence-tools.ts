// Tests for the Phase 5F staging proxy toolkit (docs/deployment/staging-proxy). NO database, NO .env, NO remote service: a local probe on a loopback port, a local
// emulated appending proxy, and SYNTHETIC evidence. The synthetic topologies are HYPOTHESES used to check the analyzer's logic; they say nothing about what Vercel or
// Render really do (that is exactly what the staging procedure measures).
//
//   npx tsx test-proxy-evidence-tools.ts
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createProbeServer, describeRequest, ENABLE_VALUE, MAX_ANSWERS, resolveProbeConfig } from './docs/deployment/staging-proxy/probe-server.mjs';
import { collect } from './docs/deployment/staging-proxy/collect-evidence.mjs';
import { analyze, evaluateSetting, pathFacts, renderReport, type Evidence, type Observation, type PathName } from './docs/deployment/staging-proxy/analyze-evidence.js';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.log(`  ✗ ${name}${detail === undefined ? '' : ` -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); }
};

const TOKEN = 'Zk3pQ9vL2mX8cT5nB7wY1aHd4'; // 25 characters: a test value, not a real secret
const GOOD_ENV = { PROXY_PROBE_ENABLED: ENABLE_VALUE, PROXY_PROBE_TOKEN: TOKEN, PROXY_PROBE_LABEL: 'staging-test' };

const listen = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: Server): Promise<void> => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
const get = (port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });

async function probeTests(): Promise<void> {
  console.log('\n[probe] start-up guards');
  check('refuses without the explicit staging switch', !resolveProbeConfig({ ...GOOD_ENV, PROXY_PROBE_ENABLED: 'true' }).ok);
  check('refuses when the switch is missing', !resolveProbeConfig({ PROXY_PROBE_TOKEN: TOKEN, PROXY_PROBE_LABEL: 'staging-x' }).ok);
  check('refuses a short token', !resolveProbeConfig({ ...GOOD_ENV, PROXY_PROBE_TOKEN: 'short' }).ok);
  check('refuses a token with characters a path segment should not hold', !resolveProbeConfig({ ...GOOD_ENV, PROXY_PROBE_TOKEN: `${TOKEN}/../x` }).ok);
  check('refuses a label that does not say staging', !resolveProbeConfig({ ...GOOD_ENV, PROXY_PROBE_LABEL: 'production' }).ok);
  check('refuses a TTL over 240 minutes and a TTL of 0', !resolveProbeConfig({ ...GOOD_ENV, PROXY_PROBE_TTL_MINUTES: '241' }).ok && !resolveProbeConfig({ ...GOOD_ENV, PROXY_PROBE_TTL_MINUTES: '0' }).ok);
  const good = resolveProbeConfig(GOOD_ENV);
  check('accepts the complete configuration, TTL defaults to 60', good.ok && good.ttlMinutes === 60);
  if (!good.ok) return;

  console.log('\n[probe] behaviour');
  const logs: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]): void => { logs.push(a.join(' ')); };
  let clock = 1_000_000;
  const server = createProbeServer(good, () => clock);
  const port = await listen(server);
  try {
    const ok = await get(port, `/api/platform/${TOKEN}`, { 'x-forwarded-for': '203.0.113.9, 192.0.2.5', cookie: 'owner_session=SECRET-COOKIE', authorization: 'Bearer SECRET-BEARER', 'x-custom-secret': 'SECRET-CUSTOM' });
    console.log = realLog;
    const body = JSON.parse(ok.body) as ReturnType<typeof describeRequest>;
    check('answers 200 to the token path', ok.status === 200);
    check('reports the TCP peer (loopback here)', ['127.0.0.1', '::ffff:127.0.0.1'].includes(body.socket.remoteAddress ?? ''), body.socket);
    check('reports the complete X-Forwarded-For and its entry count', body.headers['x-forwarded-for'] === '203.0.113.9, 192.0.2.5' && body.xffEntryCount === 2);
    const everything = ok.body + logs.join('\n');
    check('NEVER echoes a cookie, an authorization header or any other unlisted header value (response and log)', !/SECRET-COOKIE|SECRET-BEARER|SECRET-CUSTOM/.test(everything));
    check('lists unlisted headers by NAME only', body.otherHeaderNames.includes('cookie') && body.otherHeaderNames.includes('authorization') && body.otherHeaderNames.includes('x-custom-secret'));
    check('does not put the token in the body or in the log', !everything.includes(TOKEN) && logs.every((l) => l.includes('<token>')));
    check('a wrong token, no token and a prefix of the token are bare 404s', (await Promise.all([get(port, '/api/platform/wrong'), get(port, '/'), get(port, `/x/${TOKEN.slice(0, -1)}`), get(port, `/x/${TOKEN}x`)])).every((r) => r.status === 404 && r.body === ''));
    const health = await get(port, '/health');
    check('/health answers 200 with no connection metadata', health.status === 200 && !health.body.includes('socket'));
    clock += 61 * 60_000;
    check('after the TTL every path, the token path included, is a 404 (the process stays up)', (await get(port, `/x/${TOKEN}`)).status === 404 && (await get(port, '/health')).status === 200);
  } finally { console.log = realLog; await close(server); }

  const capped = createProbeServer(good);
  const cappedPort = await listen(capped);
  const realLog2 = console.log;
  console.log = (): void => undefined;
  try {
    let last = 0;
    for (let i = 0; i < MAX_ANSWERS + 1; i += 1) last = (await get(cappedPort, `/p/${TOKEN}`)).status;
    check(`the ${MAX_ANSWERS + 1}th answer is refused (bounded use)`, last === 404);
  } finally { console.log = realLog2; await close(capped); }
}

async function collectorTests(): Promise<void> {
  console.log('\n[collector] against a local probe behind a local EMULATED appending proxy (loopback only)');
  const cfg = resolveProbeConfig(GOOD_ENV);
  if (!cfg.ok) return;
  const realLog = console.log;
  console.log = (): void => undefined;
  const probe = createProbeServer(cfg);
  const probePort = await listen(probe);
  // an emulated hop that APPENDS the connecting address to X-Forwarded-For, as nginx's $proxy_add_x_forwarded_for does
  const hop = createServer((req, res) => {
    const prior = typeof req.headers['x-forwarded-for'] === 'string' ? `${req.headers['x-forwarded-for']}, ` : '';
    const up = httpRequest({ host: '127.0.0.1', port: probePort, path: req.url, method: 'GET', headers: { ...req.headers, 'x-forwarded-for': `${prior}${req.socket.remoteAddress?.replace('::ffff:', '')}` } }, (r) => { res.writeHead(r.statusCode ?? 502); r.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end(); });
    up.end();
  });
  const hopPort = await listen(hop);
  try {
    const evidence = await collect({ trueIp: '127.0.0.1', targets: { direct: `http://127.0.0.1:${hopPort}/probe/${TOKEN}`, portal: undefined, school: undefined }, samples: 2 });
    console.log = realLog;
    check('collects 4 scenarios x 2 samples, every answer 200', evidence.rows.length === 8 && evidence.rows.every((r: Observation) => r.status === 200));
    check('the token appears nowhere in the evidence file', !JSON.stringify(evidence).includes(TOKEN));
    // belt and braces: even if some hop reflected the token (a Referer, a URL), the evidence file never keeps it
    const reflecting = await collect({
      trueIp: '127.0.0.1', targets: { direct: `http://127.0.0.1:1/probe/${TOKEN}` }, samples: 1,
      fetchImpl: (async (url: string) => new Response(JSON.stringify({ socket: { remoteAddress: '10.0.0.1' }, headers: { referer: url }, xffEntryCount: 0 }), { status: 200 })) as unknown as typeof fetch,
    });
    check('a token reflected by a hop is removed from the evidence file', reflecting.rows.length === 4 && !JSON.stringify(reflecting).includes(TOKEN) && JSON.stringify(reflecting).includes('<token>'));
    const spoof = evidence.rows.find((r: Observation) => r.scenario === 'spoof-xff-1');
    check('the emulated appending hop shows the forged value first and the real peer last', spoof?.observed?.headers['x-forwarded-for'] === '203.0.113.9, 127.0.0.1', spoof?.observed?.headers);
    const analysis = await analyze(evidence as Evidence);
    check('the analyzer calls one hop SAFE and ACCURATE and two hops UNSAFE on this emulated topology', analysis.configs.find((c) => c.setting === '1')?.verdict === 'SAFE_ACCURATE' && analysis.configs.find((c) => c.setting === '2')?.verdict === 'UNSAFE_SPOOFABLE', analysis.configs.map((c) => `${c.setting}:${c.verdict}`));
  } finally { console.log = realLog; await close(hop); await close(probe); }
}

// ---- synthetic evidence ------------------------------------------------------------------------------------------------
const TRUE_IP = '192.0.2.50'; // the "operator" (TEST-NET-1)
const EGRESS = '192.0.2.77'; // a hypothetical platform egress address
const LB = '10.1.1.1'; // a hypothetical load-balancer socket peer
const FORGED_ONE = '203.0.113.9';
const SENT: Record<string, Record<string, string>> = {
  honest: {}, 'spoof-xff-1': { 'x-forwarded-for': FORGED_ONE }, 'spoof-xff-2': { 'x-forwarded-for': `${FORGED_ONE}, 198.51.100.7` },
  'spoof-other-headers': { 'x-real-ip': '203.0.113.10' },
};
function rows(path: PathName, peer: string, xffFor: (scenario: string) => string | null, status = 200): Observation[] {
  return Object.keys(SENT).flatMap((scenario) => [1, 2, 3].map((sample): Observation => {
    const xff = xffFor(scenario);
    return { path, scenario, sent: SENT[scenario]!, sample, status, error: null, observed: status === 200 ? { socket: { remoteAddress: peer }, headers: xff === null ? {} : { 'x-forwarded-for': xff }, xffEntryCount: xff === null ? 0 : xff.split(',').length } : null };
  }));
}
// what a hop that appends the connecting address does with a client-supplied value
const appends = (client: string) => (scenario: string): string => (SENT[scenario]!['x-forwarded-for'] ? `${SENT[scenario]!['x-forwarded-for']}, ${client}` : client);
const evidenceOf = (...parts: Observation[][]): Evidence => ({ schemaVersion: 1, trueClientIp: TRUE_IP, rows: parts.flat() });

async function analyzerTests(): Promise<void> {
  console.log('\n[analyzer] hypothetical topology H-A: every path appends the real client; the platform address is the socket peer');
  const hA = evidenceOf(rows('portal', LB, appends(TRUE_IP)), rows('school', LB, appends(TRUE_IP)), rows('direct', LB, appends(TRUE_IP)));
  const unset = await evaluateSetting(hA, 'unset', undefined);
  const one = await evaluateSetting(hA, '1', '1');
  const two = await evaluateSetting(hA, '2', '2');
  check('unset: one shared bucket (the proxy address), not spoofable', unset.verdict === 'SAFE_COLLAPSED' && Object.values(unset.perPath).every((p) => p!.honestKeys.join() === LB && !p!.spoofable), unset);
  check('1 hop: accurate on every path and not spoofable', one.verdict === 'SAFE_ACCURATE', one);
  check('2 hops: UNSAFE, a caller chooses its own address', two.verdict === 'UNSAFE_SPOOFABLE' && Object.values(two.perPath).every((p) => p!.spoofable), two);
  const list = await evaluateSetting(hA, `addresses:${LB}`, LB);
  check('an explicit list naming only the socket peer behaves like one hop here', list.verdict === 'SAFE_ACCURATE', list);
  const wide = await evaluateSetting(hA, 'wide', '0.0.0.0/0');
  check('a wide range is REFUSED by the real parser, never evaluated', wide.verdict === 'REFUSED');

  console.log('\n[analyzer] hypothetical topology H-B: one path (the school rewrite) passes a client X-Forwarded-For through UNCHANGED, the others append');
  const hB = evidenceOf(rows('portal', LB, appends(EGRESS)), rows('school', LB, (s) => SENT[s]!['x-forwarded-for'] ?? TRUE_IP), rows('direct', LB, appends(TRUE_IP)));
  const hbOne = await evaluateSetting(hB, '1', '1');
  check('1 hop is UNSAFE as soon as ANY path lets a client choose the last entry', hbOne.verdict === 'UNSAFE_SPOOFABLE' && hbOne.perPath.school!.spoofable && !hbOne.perPath.direct!.spoofable, hbOne);
  const factsB = pathFacts(hB, 'school');
  check('the facts name what the hop did to a forged value', factsB.forwarding === 'CLIENT_VALUE_PRESERVED_UNCHANGED' && pathFacts(hB, 'direct').forwarding === 'CLIENT_VALUE_PRESERVED_AND_APPENDED', [factsB.forwarding, pathFacts(hB, 'direct').forwarding]);
  const aB = await analyze(hB);
  check('with an unsafe path the conclusion is "keep it unset", never a candidate', /keep TRUST_PROXY unset/i.test(aB.conclusion) && !/CANDIDATE/.test(aB.conclusion), aB.conclusion);

  console.log('\n[analyzer] hypothetical topology H-C: the portal drops forged values and sees only the platform egress; the direct path is not reachable');
  const hC = evidenceOf(rows('portal', LB, () => EGRESS), rows('school', LB, appends(TRUE_IP)), rows('direct', LB, () => null, 404));
  const aC = await analyze(hC);
  check('an unreachable path means UNVERIFIED, no recommendation', /^UNVERIFIED/.test(aC.conclusion) && aC.unverified.some((u) => u.startsWith('direct')), aC);
  check('the portal path forwards no client value', pathFacts(hC, 'portal').forwarding === 'CLIENT_VALUE_REPLACED_OR_DROPPED');
  const aD = await analyze(evidenceOf(rows('school', LB, appends(TRUE_IP))));
  check('paths that were not measured are listed as UNVERIFIED', aD.unverified.includes('portal: not measured') && aD.unverified.includes('direct: not measured') && /^UNVERIFIED/.test(aD.conclusion));

  console.log('\n[analyzer] H-A again, all three paths measured and safe at one hop');
  const aA = await analyze(hA);
  check('a candidate is reported as a candidate, not selected, and the report says the tool selects no value', /CANDIDATE/.test(aA.conclusion) && /approval/.test(aA.conclusion) && /selects no value/.test(renderReport(aA)), aA.conclusion);
  check('the report is free of the forged-address "chosen" marker only where no setting is spoofable', renderReport(aA).includes('A CALLER CAN CHOOSE ITS ADDRESS') === aA.configs.some((c) => c.verdict === 'UNSAFE_SPOOFABLE'));
  const flappy = evidenceOf(...['10.1.1.1', '10.1.1.2', '10.1.1.3', '10.1.1.4'].map((peer) => rows('direct', peer, appends(TRUE_IP)).slice(0, 4)), rows('portal', LB, appends(TRUE_IP)), rows('school', LB, appends(TRUE_IP)));
  check('many different socket peers are flagged as not stable enough for an address list', (await analyze(flappy)).unverified.some((u) => u.includes('not stable enough')));
}

await probeTests();
await collectorTests();
await analyzerTests();
console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
