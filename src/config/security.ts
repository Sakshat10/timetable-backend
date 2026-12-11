import { isIP } from 'node:net';

// ---------------------------------------------------------------------------
// Startup security configuration: the cookie secret and the trusted-proxy setting. PURE (they take the environment as an argument),
// so they are testable without starting a server. A bad value is a startup ERROR, never a silent fallback in production.
//
// Error messages never contain the value that was rejected.
// ---------------------------------------------------------------------------

/** Environments where convenient defaults are allowed. Anything else (including an unset NODE_ENV) is treated as production: fail closed. */
const RELAXED_ENVIRONMENTS = new Set(['development', 'test']);
export const isRelaxedEnvironment = (nodeEnv: string | undefined): boolean => RELAXED_ENVIRONMENTS.has((nodeEnv ?? '').trim());

export const MIN_COOKIE_SECRET_LENGTH = 32;
const MIN_COOKIE_SECRET_DISTINCT_CHARS = 10;
/** The value the application used to fall back to, and other obvious placeholders. */
const PLACEHOLDER_SECRET = /change[-_ ]?(this|me)|replace[-_ ]?me|your[-_ ]?(secret|key)|placeholder|example|default|insecure|development[-_ ]?only|not[-_ ]?for[-_ ]?production|^(secret|password|cookie[-_ ]?secret)$/i;
/** Used only outside production, when COOKIE_SECRET is not set. Public in the source on purpose: it protects nothing. */
const DEVELOPMENT_ONLY_SECRET = 'development-only-cookie-secret-not-for-production-use';

/**
 * The attributes of the session cookie, shared by login (sets it) and logout (clears it) so they can never drift apart.
 * Outside development and test (including an unset NODE_ENV: fail closed) the cookie is Secure and SameSite=Strict, so production and
 * staging must be served over HTTPS. There is deliberately no environment variable to switch Secure off.
 */
export interface SessionCookieAttributes {
  httpOnly: true;
  secure: boolean;
  sameSite: 'strict' | 'lax';
  path: '/';
}

export function sessionCookieAttributes(nodeEnv: string | undefined): SessionCookieAttributes {
  const relaxed = isRelaxedEnvironment(nodeEnv);
  return { httpOnly: true, secure: !relaxed, sameSite: relaxed ? 'lax' : 'strict', path: '/' };
}

/**
 * The platform OWNER session cookie. A different name from the school cookie ("session_token") so the two identities can never be mixed up, and the
 * "__Host-" prefix outside development and test: the browser then refuses it unless it is Secure, has Path=/ and carries no Domain attribute, so a
 * sibling subdomain cannot plant or overwrite it. Browsers do not accept "__Host-" cookies over plain http, so development and test use "owner_session".
 * The attributes are the school cookie's (HttpOnly; Secure and SameSite=Strict outside development and test), shared by login (sets) and logout (clears).
 */
export const OWNER_COOKIE_NAME = 'owner_session';
export const OWNER_COOKIE_NAME_SECURE = '__Host-owner_session';
export const ownerCookieName = (nodeEnv: string | undefined): string => (isRelaxedEnvironment(nodeEnv) ? OWNER_COOKIE_NAME : OWNER_COOKIE_NAME_SECURE);
export const ownerCookieAttributes = (nodeEnv: string | undefined): SessionCookieAttributes => sessionCookieAttributes(nodeEnv);

export interface CookieSecret {
  secret: string;
  /** A development-only notice for the caller to log. Never contains the secret. */
  warning?: string;
}

export function resolveCookieSecret(env: Record<string, string | undefined>): CookieSecret {
  const raw = env.COOKIE_SECRET?.trim() ?? '';
  const relaxed = isRelaxedEnvironment(env.NODE_ENV);

  if (relaxed) {
    if (raw === '') return { secret: DEVELOPMENT_ONLY_SECRET, warning: 'COOKIE_SECRET is not set: using the development-only default. Set a random value of at least 32 characters before any real deployment.' };
    return { secret: raw };
  }

  if (raw === '') throw new Error(`COOKIE_SECRET must be set to a random value of at least ${MIN_COOKIE_SECRET_LENGTH} characters (NODE_ENV is not development or test)`);
  if (raw.length < MIN_COOKIE_SECRET_LENGTH) throw new Error(`COOKIE_SECRET is too short: it must be at least ${MIN_COOKIE_SECRET_LENGTH} characters`);
  if (PLACEHOLDER_SECRET.test(raw)) throw new Error('COOKIE_SECRET looks like a placeholder or example value: generate a random one (for example with: openssl rand -base64 48)');
  if (new Set(raw).size < MIN_COOKIE_SECRET_DISTINCT_CHARS) throw new Error('COOKIE_SECRET is not random enough (too few distinct characters): generate one with: openssl rand -base64 48');
  return { secret: raw };
}

// ---------------------------------------------------------------------------
// TRUST_PROXY: which proxies may tell us the client's address (X-Forwarded-For).
//
//   unset, empty, false, 0, off, no   -> false: trust NOBODY. request.ip is the socket address and forwarding headers are ignored.
//   a whole number 1..10              -> trust that many proxy hops in front of the app (the client is the entry that many hops from the right)
//   comma-separated IPs / CIDRs / the proxy-addr keywords loopback, linklocal, uniquelocal
//                                     -> trust forwarding headers ONLY from those addresses
//
// "Trust everything" (true, *, 0.0.0.0/0, ::/0) is refused: it lets any client choose its own address and defeats every IP-based limit.
// ---------------------------------------------------------------------------
export type TrustProxySetting = false | number | string[];

const OFF_VALUES = new Set(['', 'false', '0', 'off', 'no']);
const KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const MAX_HOPS = 10;

function isCidr(value: string): boolean {
  const [address, prefix, ...rest] = value.split('/');
  if (address === undefined || prefix === undefined || rest.length > 0 || !/^\d{1,3}$/.test(prefix)) return false;
  const version = isIP(address);
  if (version === 0) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}

/** The narrowest IPv4 prefix and IPv6 prefix a trusted RANGE may have. Anything wider trusts a large part of the address space (and so lets a client choose its own address). */
const MIN_IPV4_RANGE_PREFIX = 8; // 10.0.0.0/8 is the widest private range in use
const MIN_IPV6_RANGE_PREFIX = 7; // fc00::/7 is the unique-local range
/** The prefix length that makes an IPv4-mapped IPv6 range (::ffff:a.b.c.d/n) as wide as an IPv4 /8: 96 bits of mapping prefix + 8. */
const MIN_IPV4_MAPPED_PREFIX = 96 + MIN_IPV4_RANGE_PREFIX;

/** True for a CIDR range that trusts too much of the address space to be a list of proxies (for example 0.0.0.0/1 + 128.0.0.0/1, ::/3, ::ffff:0:0/96). */
function isRangeTooBroad(value: string): boolean {
  const [address = '', prefix = ''] = value.split('/');
  const bits = Number(prefix);
  if (isIP(address) === 4) return bits < MIN_IPV4_RANGE_PREFIX;
  if (/^(::|0:0:0:0:0:)ffff:/i.test(address)) return bits < MIN_IPV4_MAPPED_PREFIX;
  return bits < MIN_IPV6_RANGE_PREFIX;
}

/** The unspecified addresses name no proxy: they are a mistake (or an attempt at "any"), never a valid trusted address. */
const isUnspecifiedAddress = (value: string): boolean => value === '0.0.0.0' || /^(0{1,4}:){7}0{1,4}$|^::$/.test(value);

export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
  const text = (raw ?? '').trim();
  if (OFF_VALUES.has(text.toLowerCase())) return false;

  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops < 1 || hops > MAX_HOPS) throw new Error(`TRUST_PROXY as a hop count must be between 1 and ${MAX_HOPS}`);
    return hops;
  }

  const entries = text.split(',').map((e) => e.trim());
  const allowed: string[] = [];
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (lower === 'true' || entry === '*') throw new Error('TRUST_PROXY must not trust every client (true or *): list the proxy addresses or give a hop count');
    if (/\/0+$/.test(entry)) throw new Error('TRUST_PROXY must not contain a /0 range (that trusts every address)');
    if (isUnspecifiedAddress(entry)) throw new Error('TRUST_PROXY must not contain the unspecified address (0.0.0.0 or ::): list the real proxy addresses');
    if (isCidr(entry) && isRangeTooBroad(entry)) throw new Error(`TRUST_PROXY must not contain a range wider than /${MIN_IPV4_RANGE_PREFIX} (IPv4) or /${MIN_IPV6_RANGE_PREFIX} (IPv6): it would trust a large part of the internet. List the proxy addresses or narrower ranges`);
    if (KEYWORDS.has(lower)) allowed.push(lower);
    else if (isIP(entry) !== 0 || isCidr(entry)) allowed.push(entry);
    else throw new Error('TRUST_PROXY must be false, a hop count (1-10), or a comma-separated list of proxy IP addresses, CIDR ranges, loopback, linklocal or uniquelocal');
  }
  if (allowed.length === 0) throw new Error('TRUST_PROXY is empty');
  return allowed;
}

/**
 * What the operator should know about the effective setting, for the startup log. NEVER contains an address from the setting.
 * `warning` is set only outside development/test (a developer's machine is not a deployment), and only for settings that are valid but easy to get wrong.
 */
export function describeTrustProxy(setting: TrustProxySetting, nodeEnv: string | undefined): { mode: 'none' | 'hops' | 'addresses'; summary: string; warning?: string | undefined } {
  const relaxed = isRelaxedEnvironment(nodeEnv);
  if (setting === false) {
    return {
      mode: 'none',
      summary: 'TRUST_PROXY: nobody trusted; request.ip is the TCP peer and forwarding headers are ignored',
      warning: relaxed ? undefined : 'TRUST_PROXY is not set: request.ip is the TCP peer. That is correct only when the API is reached directly by its clients. Behind a reverse proxy, load balancer or platform router every client appears as the proxy and shares ONE rate-limit allowance (an attacker can then use it up for everyone, including the platform owner login). Verify the real network path before setting it; see docs/rate-limiting-and-proxy-trust.md.',
    };
  }
  if (typeof setting === 'number') {
    return {
      mode: 'hops',
      summary: `TRUST_PROXY: ${setting} proxy hop(s) trusted; the client address is the entry ${setting} hop(s) from the right of X-Forwarded-For`,
      warning: relaxed ? undefined : `TRUST_PROXY is a hop count (${setting}): it is correct only if EVERY request path to this API crosses exactly ${setting} trusted proxy hop(s) and the API cannot be reached any other way. A request that reaches it with fewer hops (a direct connection, or a second path such as a server-side portal proxy in addition to browsers) can choose its own client address. Prefer the explicit proxy addresses when they are stable; see docs/rate-limiting-and-proxy-trust.md.`,
    };
  }
  return { mode: 'addresses', summary: `TRUST_PROXY: forwarding headers trusted only from ${setting.length} configured proxy address entr${setting.length === 1 ? 'y' : 'ies'}` };
}

/** The value handed to Fastify. A hop count becomes an explicit function: trust the nearest N proxies (hop 0 is the socket peer, the client is the entry N hops from the right). */
export function toFastifyTrustProxy(setting: TrustProxySetting): boolean | string[] | ((address: string, hop: number) => boolean) {
  return typeof setting === 'number' ? (_address: string, hop: number): boolean => hop < setting : setting;
}

// ---------------------------------------------------------------------------
// SETUP_TOKEN_TTL_HOURS: how long a school's setup token (the credential for the first admin) stays valid. Whole hours, 1..168 (one week).
// Unset or empty: 24. Anything else that is not a whole number in range is a startup error.
// ---------------------------------------------------------------------------
export const DEFAULT_SETUP_TOKEN_TTL_HOURS = 24;
export const MAX_SETUP_TOKEN_TTL_HOURS = 168;

export function resolveSetupTokenTtlHours(env: Record<string, string | undefined>): number {
  const raw = env.SETUP_TOKEN_TTL_HOURS?.trim() ?? '';
  if (raw === '') return DEFAULT_SETUP_TOKEN_TTL_HOURS;
  if (!/^\d+$/.test(raw)) throw new Error('SETUP_TOKEN_TTL_HOURS must be a whole number of hours');
  const hours = Number(raw);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > MAX_SETUP_TOKEN_TTL_HOURS) throw new Error(`SETUP_TOKEN_TTL_HOURS must be between 1 and ${MAX_SETUP_TOKEN_TTL_HOURS}`);
  return hours;
}

// ---------------------------------------------------------------------------
// FRONTEND_URL: the ONE browser origin allowed to call the API with credentials (CORS). It must be a plain origin (scheme + host [+ port], no path, no
// wildcard): "*" with credentials would let any website act as the signed-in user. Unset outside development/test is allowed (a same-origin deployment needs
// no CORS) but warned about, because the default is a local development address.
// ---------------------------------------------------------------------------
export const DEFAULT_FRONTEND_ORIGIN = 'http://localhost:3000';

export function resolveCorsOrigin(source: Record<string, string | undefined>): { origin: string; warning?: string } {
  const raw = source.FRONTEND_URL?.trim() ?? '';
  if (raw === '') {
    return isRelaxedEnvironment(source.NODE_ENV)
      ? { origin: DEFAULT_FRONTEND_ORIGIN }
      : { origin: DEFAULT_FRONTEND_ORIGIN, warning: `FRONTEND_URL is not set: CORS allows only ${DEFAULT_FRONTEND_ORIGIN}. Set it to the exact origin of the frontend.` };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('FRONTEND_URL must be an origin such as https://app.example.com');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.hostname === '' || raw.includes('*')) throw new Error('FRONTEND_URL must be one http(s) origin without wildcards');
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') throw new Error('FRONTEND_URL must be an origin only (no path, query or credentials)');
  return { origin: url.origin };
}

// ---------------------------------------------------------------------------
// PLATFORM_ADMIN_URL: the ONE browser origin of the platform-owner console (the separate timetable-admin app). It is used twice, for /api/platform/* only:
//   * CORS: this origin (and no other) may call the owner API with credentials; the school frontend's origin may not, and this origin may not call the
//     school API (see app.ts);
//   * CSRF: every state-changing owner request (POST, PUT, PATCH, DELETE) must carry an Origin header equal to it (platform-owner-auth.middleware.ts).
// A plain origin, no wildcard. Unset in development/test: http://localhost:3001. Unset elsewhere: NO origin is allowed, so every owner mutation (including
// login) is refused until it is set (fail closed, warned about at startup); the rest of the API is unaffected.
// ---------------------------------------------------------------------------
export const DEFAULT_PLATFORM_ADMIN_ORIGIN = 'http://localhost:3001';

export function resolvePlatformAdminOrigin(source: Record<string, string | undefined>): { origin: string | null; warning?: string } {
  const raw = source.PLATFORM_ADMIN_URL?.trim() ?? '';
  if (raw === '') {
    return isRelaxedEnvironment(source.NODE_ENV)
      ? { origin: DEFAULT_PLATFORM_ADMIN_ORIGIN }
      : { origin: null, warning: 'PLATFORM_ADMIN_URL is not set: platform-owner requests that change state (including login) are refused until it is set to the exact origin of the owner console.' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PLATFORM_ADMIN_URL must be an origin such as https://admin.example.com');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.hostname === '' || raw.includes('*')) throw new Error('PLATFORM_ADMIN_URL must be one http(s) origin without wildcards');
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') throw new Error('PLATFORM_ADMIN_URL must be an origin only (no path, query or credentials)');
  return { origin: url.origin };
}

// ---------------------------------------------------------------------------
// PUBLIC_SCHOOL_REGISTRATION: whether the DEPRECATED public POST /api/schools is served. Schools are created by the platform owner now (POST /api/platform/schools).
// FAIL CLOSED: when the variable is UNSET (or blank) the route is DISABLED everywhere except development/test, where it stays enabled so local work and the
// school frontend's sign-up page keep working. In production it is served only by an explicit "enabled" (also true/1/yes), which logs a startup warning.
// "disabled" (also false/0/no) answers it with 410 and creates nothing. Any other value is a startup error. Removal sequence: src/modules/school/README.md.
// ---------------------------------------------------------------------------
export function resolvePublicSchoolRegistration(settings: Record<string, string | undefined>): { enabled: boolean; warning?: string } {
  const raw = settings.PUBLIC_SCHOOL_REGISTRATION?.trim().toLowerCase() ?? '';
  const relaxed = isRelaxedEnvironment(settings.NODE_ENV);
  if (raw === '') return { enabled: relaxed }; // unset: open only in development/test; closed everywhere else (including an unset NODE_ENV)
  if (['enabled', 'true', '1', 'yes'].includes(raw)) {
    return relaxed
      ? { enabled: true }
      : { enabled: true, warning: 'PUBLIC_SCHOOL_REGISTRATION is explicitly enabled: the deprecated public POST /api/schools still lets anyone create a school. Set PUBLIC_SCHOOL_REGISTRATION=disabled (or remove it) once the platform owner console creates schools.' };
  }
  if (['disabled', 'false', '0', 'no'].includes(raw)) return { enabled: false };
  throw new Error('PUBLIC_SCHOOL_REGISTRATION must be enabled or disabled');
}

// ---------------------------------------------------------------------------
// DEPLOYMENT POSTURE: the startup checks that are about the deployment as a whole rather than one setting. PURE (the environment is an argument).
//
//   ERRORS (the process refuses to start; never echo the rejected value, a connection URL can carry a password):
//     * DATABASE_URL (only when `requireDatabaseUrl`, i.e. in the real server start, which needs a database) missing, or not a PostgreSQL connection URL.
//   WARNINGS (logged once at startup; the process still starts):
//     * NODE_ENV is unset or unrecognised. Outside development and test the application ALREADY fails closed (an unset NODE_ENV is treated as production: required
//       cookie secret, Secure cookies, the public school sign-up and the owner origin closed), so this is not unsafe, but libraries read NODE_ENV too and the intent
//       should be explicit: production must set NODE_ENV=production.
//     * outside development and test: FRONTEND_URL or PLATFORM_ADMIN_URL is plain http (the session cookies are Secure, and the owner cookie uses the "__Host-" prefix:
//       a browser stores neither over http, so sign-in would silently not work), TRUST_PROXY is unset (behind a proxy, every client then shares one rate-limit bucket), or
//       DATABASE_URL names a non-local host without any ssl setting (the connection may be unencrypted).
// ---------------------------------------------------------------------------
const KNOWN_NODE_ENVS = new Set(['development', 'test', 'production', 'staging']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function parseUrl(raw: string | undefined): URL | null {
  const text = raw?.trim() ?? '';
  if (text === '') return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

export function resolveDeploymentPosture(source: Record<string, string | undefined>, options: { requireDatabaseUrl?: boolean } = {}): { warnings: string[] } {
  const warnings: string[] = [];
  const nodeEnv = (source.NODE_ENV ?? '').trim();
  const relaxed = isRelaxedEnvironment(source.NODE_ENV);

  const database = parseUrl(source.DATABASE_URL);
  if (options.requireDatabaseUrl) {
    if ((source.DATABASE_URL?.trim() ?? '') === '') throw new Error('DATABASE_URL is not set');
    if (database === null || !['postgresql:', 'postgres:'].includes(database.protocol) || database.hostname === '') {
      throw new Error('DATABASE_URL must be a PostgreSQL connection URL (postgresql://user:password@host:port/database)');
    }
  }

  if (!KNOWN_NODE_ENVS.has(nodeEnv)) {
    warnings.push(
      nodeEnv === ''
        ? 'NODE_ENV is not set: the application treats this as PRODUCTION (fail closed), but set NODE_ENV=production explicitly for a production deployment.'
        : 'NODE_ENV has an unrecognised value: the application treats it as PRODUCTION (fail closed). Use development, test, staging or production.'
    );
  }
  if (relaxed) return { warnings };

  for (const name of ['FRONTEND_URL', 'PLATFORM_ADMIN_URL'] as const) {
    if (parseUrl(source[name])?.protocol === 'http:') {
      warnings.push(`${name} is a plain http origin: outside development the session cookies are Secure (and the owner cookie is "__Host-" prefixed), which browsers do not store over http. Serve it over https.`);
    }
  }
  if ((source.TRUST_PROXY?.trim() ?? '') === '') {
    warnings.push('TRUST_PROXY is not set: X-Forwarded-For is ignored, so behind a reverse proxy every client shares the proxy address and one rate-limit bucket. Set it only after verifying the real network path (docs/rate-limiting-and-proxy-trust.md).');
  }
  if (database !== null && !LOOPBACK_HOSTS.has(database.hostname) && !database.searchParams.has('sslmode') && !database.searchParams.has('ssl')) {
    warnings.push('DATABASE_URL names a non-local host without an ssl setting (for example ?sslmode=require): the database connection may not be encrypted.');
  }
  return { warnings };
}
