// Analyses staging proxy evidence (Phase 5F) with the backend's OWN trust code: the real parseTrustProxy / toFastifyTrustProxy, a real Fastify instance and the
// real clientKey (the rate-limit identity). It answers, for each candidate TRUST_PROXY setting and each network path: what client address would the rate limits
// see, and could a caller choose it?  It SELECTS NOTHING: a setting is only ever reported as "safe on the measured paths", and every report ends by saying that
// choosing a value needs the operator's approval and a topology that will not silently change.
//
//   npx tsx docs/deployment/staging-proxy/analyze-evidence.ts evidence.json
//
// Runs offline. Reads only the evidence file (connection metadata produced by collect-evidence.mjs). No database, no .env, no network.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { parseTrustProxy, toFastifyTrustProxy } from '../../../src/config/security.js';
import { clientKey } from '../../../src/middleware/rate-limit.middleware.js';

export interface Observation {
  path: 'portal' | 'school' | 'direct';
  scenario: string;
  sent: Record<string, string>;
  sample: number;
  status: number | null;
  error: string | null;
  observed: { socket: { remoteAddress: string | null }; headers: Record<string, string>; xffEntryCount: number } | null;
}
export interface Evidence { schemaVersion: 1; trueClientIp: string; rows: Observation[] }

export type PathName = 'portal' | 'school' | 'direct';
export type Forwarding = 'NO_FORWARDING_HEADER' | 'CLIENT_VALUE_PRESERVED_AND_APPENDED' | 'CLIENT_VALUE_PRESERVED_UNCHANGED' | 'CLIENT_VALUE_REPLACED_OR_DROPPED' | 'UNKNOWN';
/** ACCURATE: the key is the true client. SHARED_ADDRESS: one non-client address for everybody (a proxy or platform address: one shared bucket). UNEXPECTED: anything else. */
export type Accuracy = 'ACCURATE' | 'SHARED_ADDRESS' | 'UNEXPECTED';
export type ConfigVerdict = 'UNSAFE_SPOOFABLE' | 'SAFE_ACCURATE' | 'SAFE_COLLAPSED' | 'SAFE_MIXED' | 'REFUSED' | 'NO_DATA';

const FORGED = /^(203\.0\.113\.\d+|198\.51\.100\.\d+)$/; // RFC 5737 documentation ranges used by collect-evidence.mjs
const PATHS: PathName[] = ['portal', 'school', 'direct'];

export interface PathFacts {
  path: PathName;
  measured: boolean;
  reachable: boolean;
  samples: number;
  socketPeers: string[];
  /** What the hop did with a client-supplied X-Forwarded-For (scenario spoof-xff-1). */
  forwarding: Forwarding;
  xffSeenForHonest: string[];
  forgedValueReachedBackend: boolean;
}

export interface ConfigResult {
  setting: string;
  parsed: string;
  perPath: Partial<Record<PathName, { accuracy: Accuracy; spoofable: boolean; honestKeys: string[]; spoofKeys: string[] }>>;
  verdict: ConfigVerdict;
}

function xffOf(o: Observation): string | null {
  return o.observed?.headers['x-forwarded-for'] ?? null;
}

export function pathFacts(evidence: Evidence, path: PathName): PathFacts {
  const rows = evidence.rows.filter((r) => r.path === path);
  const ok = rows.filter((r) => r.status === 200 && r.observed);
  const peers = [...new Set(ok.map((r) => r.observed!.socket.remoteAddress ?? 'unknown'))].sort();
  const spoof = ok.filter((r) => r.scenario === 'spoof-xff-1');
  const honest = ok.filter((r) => r.scenario === 'honest');
  let forwarding: Forwarding = 'UNKNOWN';
  if (spoof.length > 0) {
    const values = spoof.map(xffOf);
    if (values.every((v) => v === null)) forwarding = 'NO_FORWARDING_HEADER';
    else if (values.every((v) => v !== null && v.split(',')[0]!.trim() === '203.0.113.9' && v.split(',').length > 1)) forwarding = 'CLIENT_VALUE_PRESERVED_AND_APPENDED';
    else if (values.every((v) => v === '203.0.113.9')) forwarding = 'CLIENT_VALUE_PRESERVED_UNCHANGED';
    else if (values.every((v) => v === null || !v.includes('203.0.113.9'))) forwarding = 'CLIENT_VALUE_REPLACED_OR_DROPPED';
  }
  return {
    path,
    measured: rows.length > 0,
    reachable: ok.length > 0,
    samples: ok.length,
    socketPeers: peers,
    forwarding,
    xffSeenForHonest: [...new Set(honest.map((r) => xffOf(r) ?? '(none)'))].sort(),
    forgedValueReachedBackend: ok.some((r) => (xffOf(r) ?? '').split(',').some((e) => FORGED.test(e.trim()))),
  };
}

async function clientAddress(setting: ReturnType<typeof parseTrustProxy>, peer: string, xff: string | null): Promise<string> {
  const app = Fastify({ trustProxy: toFastifyTrustProxy(setting) });
  app.get('/', async (request) => ({ ip: request.ip }));
  try {
    const res = await app.inject({ method: 'GET', url: '/', remoteAddress: peer, headers: xff === null ? {} : { 'x-forwarded-for': xff } });
    return clientKey((res.json() as { ip: string }).ip);
  } finally {
    await app.close();
  }
}

export async function evaluateSetting(evidence: Evidence, label: string, raw: string | undefined): Promise<ConfigResult> {
  let parsed;
  try {
    parsed = parseTrustProxy(raw);
  } catch (error) {
    return { setting: label, parsed: `refused at startup: ${(error as Error).message}`, perPath: {}, verdict: 'REFUSED' };
  }
  const perPath: ConfigResult['perPath'] = {};
  const trueKey = clientKey(evidence.trueClientIp);
  const cache = new Map<string, string>();
  const resolve = async (peer: string, xff: string | null): Promise<string> => {
    const k = `${peer}|${xff ?? ''}`;
    if (!cache.has(k)) cache.set(k, await clientAddress(parsed, peer, xff));
    return cache.get(k)!;
  };
  for (const path of PATHS) {
    const ok = evidence.rows.filter((r) => r.path === path && r.status === 200 && r.observed);
    if (ok.length === 0) continue;
    const keysFor = async (scenarios: (s: string) => boolean): Promise<string[]> => {
      const keys = new Set<string>();
      for (const row of ok.filter((r) => scenarios(r.scenario))) keys.add(await resolve(row.observed!.socket.remoteAddress ?? '', xffOf(row)));
      return [...keys].sort();
    };
    const honestKeys = await keysFor((s) => s === 'honest');
    const spoofKeys = await keysFor((s) => s !== 'honest');
    const spoofable = spoofKeys.some((k) => FORGED.test(k));
    let accuracy: Accuracy = 'UNEXPECTED';
    if (honestKeys.length === 1 && honestKeys[0] === trueKey) accuracy = 'ACCURATE';
    else if (honestKeys.length === 1 && !FORGED.test(honestKeys[0]!)) accuracy = 'SHARED_ADDRESS';
    perPath[path] = { accuracy, spoofable, honestKeys, spoofKeys };
  }
  const entries = Object.values(perPath);
  let verdict: ConfigVerdict;
  if (entries.length === 0) verdict = 'NO_DATA';
  else if (entries.some((e) => e!.spoofable)) verdict = 'UNSAFE_SPOOFABLE';
  else if (entries.every((e) => e!.accuracy === 'ACCURATE')) verdict = 'SAFE_ACCURATE';
  else if (entries.every((e) => e!.accuracy === 'SHARED_ADDRESS')) verdict = 'SAFE_COLLAPSED';
  else verdict = 'SAFE_MIXED';
  return { setting: label, parsed: JSON.stringify(parsed), perPath, verdict };
}

export interface Analysis {
  facts: PathFacts[];
  configs: ConfigResult[];
  unverified: string[];
  conclusion: string;
}

export async function analyze(evidence: Evidence): Promise<Analysis> {
  const facts = PATHS.map((p) => pathFacts(evidence, p));
  const unverified: string[] = [];
  for (const f of facts) {
    if (!f.measured) unverified.push(`${f.path}: not measured`);
    else if (!f.reachable) unverified.push(`${f.path}: measured but no probe answered (a 404 or error means this path does not reach the probe)`);
    else if (f.socketPeers.length > 3) unverified.push(`${f.path}: ${f.socketPeers.length} distinct socket peers in ${f.samples} samples: the peer is not stable enough to name in an address list`);
  }
  const allPeers = [...new Set(facts.flatMap((f) => f.socketPeers))].filter((p) => p !== 'unknown');
  const settings: Array<[string, string | undefined]> = [['unset', undefined], ['1', '1'], ['2', '2'], ['3', '3']];
  if (allPeers.length > 0 && allPeers.length <= 8) settings.push([`addresses:${allPeers.join(',')}`, allPeers.join(',')]);
  const configs: ConfigResult[] = [];
  for (const [label, raw] of settings) configs.push(await evaluateSetting(evidence, label, raw));

  let conclusion: string;
  if (unverified.some((u) => u.endsWith('not measured') || u.includes('no probe answered'))) {
    conclusion = 'UNVERIFIED: not every path reached the backend probe. No TRUST_PROXY recommendation can be made from this evidence; keep it unset.';
  } else {
    const safe = configs.filter((c) => c.verdict === 'SAFE_ACCURATE' && c.setting !== 'unset');
    conclusion = safe.length === 0
      ? 'No candidate other than "unset" is both safe and accurate on every measured path. Keep TRUST_PROXY unset.'
      : `CANDIDATE(S), not selected: ${safe.map((c) => c.setting).join(' | ')}. Safe and accurate on every measured path today; that stays true only while the topology and the provider's behaviour do not change. Choosing one needs the operator's approval (see RUNBOOK.md, step 6).`;
  }
  return { facts, configs, unverified, conclusion };
}

export function renderReport(a: Analysis): string {
  const lines: string[] = ['# Proxy evidence analysis', '', '## What each path showed'];
  for (const f of a.facts) {
    lines.push(`- ${f.path}: ${f.measured ? (f.reachable ? `reachable, ${f.samples} answers` : 'NOT reachable') : 'not measured'}; socket peers: ${f.socketPeers.join(', ') || '-'}; forged X-Forwarded-For: ${f.forwarding}; X-Forwarded-For on an honest request: ${f.xffSeenForHonest.join(' ; ')}; a forged value reached the backend: ${f.forgedValueReachedBackend ? 'YES' : 'no'}`);
  }
  lines.push('', '## Candidate TRUST_PROXY settings (client key seen by the rate limits)');
  for (const c of a.configs) {
    lines.push(`- ${c.setting}: ${c.verdict}`);
    for (const [path, r] of Object.entries(c.perPath)) lines.push(`    ${path}: honest -> ${r!.honestKeys.join(', ')} (${r!.accuracy}); forged -> ${r!.spoofKeys.join(', ')}${r!.spoofable ? '  <== A CALLER CAN CHOOSE ITS ADDRESS' : ''}`);
    if (c.verdict === 'REFUSED') lines.push(`    ${c.parsed}`);
  }
  if (a.unverified.length > 0) lines.push('', '## UNVERIFIED', ...a.unverified.map((u) => `- ${u}`));
  lines.push('', '## Conclusion', a.conclusion, '', 'This tool selects no value. SAFE_COLLAPSED means one shared bucket for an address that is not the visitor; an address list is only meaningful if the provider documents that range as stable.');
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: npx tsx docs/deployment/staging-proxy/analyze-evidence.ts evidence.json');
    process.exit(2);
  }
  const evidence = JSON.parse(readFileSync(file, 'utf8')) as Evidence;
  console.log(renderReport(await analyze(evidence)));
}
