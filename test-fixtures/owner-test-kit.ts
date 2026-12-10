import { type PrismaClient } from '@prisma/client';
import { generateSessionToken, hashSessionToken } from '../src/utils/crypto.js';
import { hashPassword } from '../src/utils/password.js';

// Shared helpers of the Phase 5D owner tests. DISPOSABLE test database only: every importer has already loaded the disposable-database guard as its FIRST import.
// Owners and sessions are inserted directly (one PBKDF2 hash per owner, none per session), so a test can have many sessions without paying for many logins.

export const ADMIN_ORIGIN = 'https://admin.example.com';
export const SCHOOL_ORIGIN = 'https://school.example.com';
export const STRONG_SECRET = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
/** The cookie name outside development and test (the tests run with NODE_ENV=production). */
export const OWNER_COOKIE = '__Host-owner_session';
export const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
export const NEW_OWNER_PASSWORD = 'Brand#New-Pass-5527-qW';

/** The environment passed to buildApp: production rules, the owner console origin, loopback proxy trust (so a test can choose the client address per request). */
export const appEnv = { NODE_ENV: 'production', COOKIE_SECRET: STRONG_SECRET, LOG_LEVEL: 'silent', FRONTEND_URL: SCHOOL_ORIGIN, PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback' };

export const runId = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A fresh client address per call (documentation range 198.18.0.0/15 is never routable), so one test's login failures never share an address bucket with another's. */
export function ipSource(): () => string {
  const a = (Math.random() * 200 | 0) + 20;
  const b = (Math.random() * 250 | 0) + 1;
  let n = 0;
  return () => { n++; return `198.${a}.${b}.${n}`; };
}

export interface TestOwner { id: string; email: string }

export async function makeOwner(db: PrismaClient, label: string, run: string, options: { active?: boolean; mustChangePassword?: boolean; password?: string } = {}): Promise<TestOwner> {
  const email = `owner-${label}-${run}@test.local`.toLowerCase(); // the table's CHECK requires a lower-case email
  const owner = await db.platformOwner.create({
    data: { email, name: `Owner ${label}`, passwordHash: await hashPassword(options.password ?? OWNER_PASSWORD), isActive: options.active ?? true, mustChangePassword: options.mustChangePassword ?? false },
  });
  return { id: owner.id, email };
}

/** A live 8-hour session for an owner; returns the RAW token (what the cookie carries). */
export async function makeSession(db: PrismaClient, ownerId: string): Promise<string> {
  const token = generateSessionToken();
  await db.platformOwnerSession.create({ data: { ownerId, tokenHash: hashSessionToken(token), expiresAt: new Date(Date.now() + 8 * 3_600_000) } });
  return token;
}

/** Headers of a state-changing owner request (cookie + the console Origin). */
export const ownerHeaders = (token: string, extra: Record<string, string> = {}): Record<string, string> => ({ cookie: `${OWNER_COOKIE}=${token}`, origin: ADMIN_ORIGIN, ...extra });

/** The platform audit events about an owner or by it (by id), oldest first. */
export const eventsFor = (db: PrismaClient, ownerId: string) =>
  db.platformAuditEvent.findMany({ where: { OR: [{ actorId: ownerId }, { targetId: ownerId }] }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
