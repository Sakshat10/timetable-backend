import { type FastifyRequest, type FastifyReply } from 'fastify';
import { type ApiErrorResponse } from '../types/api.js';

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

// In-memory fixed-window rate limiter. PROCESS-LOCAL: with more than one application instance every instance keeps its own counters, so the
// effective limit is (limit x instances). A single instance, or a limit enforced at the proxy in front of several, is the supported setup;
// see the security notes in .env.example (TRUST_PROXY) before running several instances.
//
// The store is BOUNDED. Its size is capped at `maxEntries`: a flood of requests from many distinct addresses can never grow it without limit.
// When it is full, expired entries are dropped first (at most once a second, so a flood cannot make every request scan the whole map); if it is
// still full the OLDEST entries (insertion order) are evicted to make room. An evicted client simply starts a fresh window, which is the safe
// direction for memory and costs an attacker nothing they did not already have: reaching the cap needs `maxEntries` distinct clients.
const rateLimitStore = new Map<string, RateLimitEntry>();

export interface MemoryStoreSettings {
  /** Maximum number of counters kept (one per limiter and client). */
  maxEntries: number;
  /** How often expired counters are removed, in milliseconds. */
  cleanupIntervalMs: number;
}

export const DEFAULT_MEMORY_STORE_SETTINGS: Readonly<MemoryStoreSettings> = Object.freeze({ maxEntries: 50_000, cleanupIntervalMs: 60_000 });

let memorySettings: MemoryStoreSettings = { ...DEFAULT_MEMORY_STORE_SETTINGS };
let cleanupTimer: NodeJS.Timeout | undefined;
let lastFullPurge = 0;

/** Remove every expired counter. Returns how many were removed. */
export function purgeExpiredRateLimits(now: number = Date.now()): number {
  let removed = 0;
  for (const [key, entry] of rateLimitStore) {
    if (entry.resetTime <= now) {
      rateLimitStore.delete(key);
      removed++;
    }
  }
  return removed;
}

function startCleanupTimer(): void {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = setInterval(() => { purgeExpiredRateLimits(); }, memorySettings.cleanupIntervalMs);
  // The timer must never keep the process alive on its own
  cleanupTimer.unref?.();
}

/** Apply new limits to the in-memory store (called once at startup from the validated environment). Existing counters are kept, then trimmed to the new cap. */
export function configureMemoryStore(settings: MemoryStoreSettings): void {
  memorySettings = { ...settings };
  while (rateLimitStore.size > memorySettings.maxEntries) rateLimitStore.delete(rateLimitStore.keys().next().value as string);
  startCleanupTimer();
}

/** The number of counters currently held (for tests and diagnostics; never exposed over HTTP). */
export function memoryStoreSize(): number {
  return rateLimitStore.size;
}

function makeRoom(now: number): void {
  if (rateLimitStore.size < memorySettings.maxEntries) return;
  if (now - lastFullPurge >= 1000) {
    lastFullPurge = now;
    purgeExpiredRateLimits(now);
  }
  while (rateLimitStore.size >= memorySettings.maxEntries) {
    const oldest = rateLimitStore.keys().next();
    if (oldest.done) break;
    rateLimitStore.delete(oldest.value);
  }
}

startCleanupTimer();

/**
 * The part of the key that identifies the client. request.ip is the socket address unless TRUST_PROXY names the proxies that may set it
 * (see src/config/security.ts), so this is never taken from a header the client controls on its own.
 * An IPv4-mapped IPv6 address is the same client as the IPv4 address; an IPv6 client is limited as its whole /64, because one subscriber
 * routinely controls billions of addresses inside it and would otherwise get a fresh allowance for every one.
 */
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(':')) return ip;
  const zoneless = ip.split('%')[0]!.toLowerCase();
  const [head, tail = ''] = zoneless.split('::');
  const headGroups = head === '' ? [] : head!.split(':');
  const tailGroups = tail === '' ? [] : tail.split(':');
  const groups = zoneless.includes('::') ? [...headGroups, ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'), ...tailGroups] : headGroups;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * Rate limiting middleware factory
 * @param name - Names the limiter. The counters of different limiters are SEPARATE: a school creation never uses up a login allowance.
 * @param maxRequests - Maximum requests allowed in the time window
 * @param windowMs - Time window in milliseconds
 */
export function createRateLimiter(name: string, maxRequests: number, windowMs: number) {
  return async function rateLimitMiddleware(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    // One counter per (limiter, client)
    const identifier = `${name}:${clientKey(request.ip)}`;
    const now = Date.now();

    let entry = rateLimitStore.get(identifier);

    // Start a new window if there is none or it has passed
    if (!entry || entry.resetTime <= now) {
      // Delete first, so a renewed counter moves to the end of the insertion order (the oldest are evicted first)
      if (entry) rateLimitStore.delete(identifier);
      else makeRoom(now);
      entry = {
        count: 0,
        resetTime: now + windowMs,
      };
      rateLimitStore.set(identifier, entry);
    }

    // Increment count
    entry.count++;

    // Check if limit exceeded
    if (entry.count > maxRequests) {
      const response: ApiErrorResponse = {
        success: false,
        message: 'Too many requests. Please try again later.',
      };
      // Whole seconds until THIS window ends (rounded up, never 0): retrying after that is allowed again. No other rate-limit headers are sent.
      reply.header('Retry-After', String(Math.max(1, Math.ceil((entry.resetTime - now) / 1000))));
      reply.status(429).send(response);
      return;
    }
  };
}

// Pre-configured rate limiters
export const authRateLimiter = createRateLimiter('auth', 5, 15 * 60 * 1000); // 5 requests per 15 minutes
export const registrationRateLimiter = createRateLimiter('registration', 3, 60 * 60 * 1000); // 3 requests per hour
export const schoolCreationRateLimiter = createRateLimiter('school-creation', 3, 24 * 60 * 60 * 1000); // 3 schools per 24 hours (temporarily raised from 1)
