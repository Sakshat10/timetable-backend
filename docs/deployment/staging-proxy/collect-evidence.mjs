// Collects proxy evidence from the staging probe (Phase 5F). Run from an operator machine. It sends plain GET requests (no cookies, no credentials) to the
// probe through each path under test, with and without forged forwarding headers, and writes ONE evidence file for analyze-evidence.ts.
//
//   node collect-evidence.mjs --out evidence.json --true-ip <the public address of THIS machine> \
//        --portal  https://<staging portal>/api/platform/<token>   \
//        --school  https://<staging school frontend>/api/<token>   \
//        --direct  https://<staging probe service>/probe/<token>   [--samples 5]
//
// --true-ip is given by the operator (look it up yourself; this script contacts nothing but the URLs above). The token is removed from everything written.
import { writeFileSync } from 'node:fs';

// Documentation addresses (RFC 5737): never a real client. If one of them comes back as the client, a header was believed that should not have been.
export const SCENARIOS = {
  honest: {},
  'spoof-xff-1': { 'x-forwarded-for': '203.0.113.9' },
  'spoof-xff-2': { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' },
  'spoof-other-headers': {
    'x-real-ip': '203.0.113.10', forwarded: 'for=203.0.113.11', 'cf-connecting-ip': '203.0.113.12', 'true-client-ip': '203.0.113.13', 'x-vercel-forwarded-for': '203.0.113.14',
  },
};

export async function collect({ trueIp, targets, samples, fetchImpl = fetch }) {
  const redact = (text, secret) => text.split(secret).join('<token>');
  const rows = [];
  for (const [pathName, url] of Object.entries(targets)) {
    if (!url) continue;
    const parsed = new URL(url);
    const token = parsed.pathname.split('/').filter(Boolean).pop();
    for (const [scenario, headers] of Object.entries(SCENARIOS)) {
      for (let i = 0; i < samples; i += 1) {
        let status = null;
        let observed = null;
        let error = null;
        try {
          const res = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
          status = res.status;
          if (res.status === 200) observed = JSON.parse(redact(await res.text(), token));
        } catch (e) {
          error = String(e?.name ?? 'Error');
        }
        rows.push({ path: pathName, host: parsed.host, scenario, sent: headers, sample: i + 1, status, error, observed });
      }
    }
  }
  return { schemaVersion: 1, collectedAt: new Date().toISOString(), trueClientIp: trueIp, rows };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const trueIp = opt('true-ip');
  const samples = Number(opt('samples', '5'));
  const targets = { portal: opt('portal'), school: opt('school'), direct: opt('direct') };
  if (!trueIp || !/^[0-9a-fA-F:.]+$/.test(trueIp) || !Object.values(targets).some(Boolean) || !(samples >= 1 && samples <= 20)) {
    console.error('usage: node collect-evidence.mjs --out evidence.json --true-ip <ip> [--portal URL] [--school URL] [--direct URL] [--samples 1-20]');
    process.exit(2);
  }
  const evidence = await collect({ trueIp, targets, samples });
  writeFileSync(opt('out', 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(`wrote ${evidence.rows.length} observations to ${opt('out', 'evidence.json')}`);
}
