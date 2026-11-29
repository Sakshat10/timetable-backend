import { DEFAULT_SCHOOL_CEILING, type SchoolCeilingSettings } from '../middleware/school-ceiling.js';
import { type MemoryStoreSettings, DEFAULT_MEMORY_STORE_SETTINGS } from '../middleware/rate-limit.middleware.js';

// ---------------------------------------------------------------------------
// Startup configuration of the in-memory rate-limit store. PURE (it takes the environment as an argument), so it is testable without a server.
// A bad value is a startup ERROR, never a silent fallback. Error messages never contain the rejected value.
//
//   RATE_LIMIT_MAX_ENTRIES                 counters kept in memory (one per limiter and client): 1000..1000000, default 50000
//   RATE_LIMIT_CLEANUP_INTERVAL_SECONDS    how often expired counters are removed: 1..3600, default 60
//   RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE  general ceiling of authenticated requests per school per minute, per API process: 60..100000, default 600
// ---------------------------------------------------------------------------
export const MIN_MEMORY_ENTRIES = 1_000;
export const MAX_MEMORY_ENTRIES = 1_000_000;
export const MAX_CLEANUP_INTERVAL_SECONDS = 3_600;

function wholeNumber(raw: string | undefined, name: string): number | undefined {
  const text = raw?.trim() ?? '';
  if (text === '') return undefined;
  if (!/^\d+$/.test(text)) throw new Error(`${name} must be a whole number`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} is too large`);
  return value;
}

export function resolveMemoryStoreSettings(env: Record<string, string | undefined>): MemoryStoreSettings {
  const entries = wholeNumber(env.RATE_LIMIT_MAX_ENTRIES, 'RATE_LIMIT_MAX_ENTRIES');
  const seconds = wholeNumber(env.RATE_LIMIT_CLEANUP_INTERVAL_SECONDS, 'RATE_LIMIT_CLEANUP_INTERVAL_SECONDS');
  if (entries !== undefined && (entries < MIN_MEMORY_ENTRIES || entries > MAX_MEMORY_ENTRIES)) throw new Error(`RATE_LIMIT_MAX_ENTRIES must be between ${MIN_MEMORY_ENTRIES} and ${MAX_MEMORY_ENTRIES}`);
  if (seconds !== undefined && (seconds < 1 || seconds > MAX_CLEANUP_INTERVAL_SECONDS)) throw new Error(`RATE_LIMIT_CLEANUP_INTERVAL_SECONDS must be between 1 and ${MAX_CLEANUP_INTERVAL_SECONDS}`);
  return {
    maxEntries: entries ?? DEFAULT_MEMORY_STORE_SETTINGS.maxEntries,
    cleanupIntervalMs: (seconds ?? DEFAULT_MEMORY_STORE_SETTINGS.cleanupIntervalMs / 1000) * 1000,
  };
}

export function resolveSchoolCeiling(source: Record<string, string | undefined>): SchoolCeilingSettings {
  const perMinute = wholeNumber(source.RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE, 'RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE');
  if (perMinute !== undefined && (perMinute < 60 || perMinute > 100_000)) throw new Error('RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE must be between 60 and 100000');
  return { ...DEFAULT_SCHOOL_CEILING, max: perMinute ?? DEFAULT_SCHOOL_CEILING.max };
}
