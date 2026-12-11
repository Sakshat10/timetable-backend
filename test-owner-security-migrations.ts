// Phase 5D: STATIC validation of the two new migrations (20261209090000 owner security, 20261210090000 audit immutability). It only READS files: no database, no Prisma
// command, no network (safe anywhere). The BEHAVIOUR of the migrations (the triggers really refuse UPDATE/DELETE/TRUNCATE, inserts work) is tested against the disposable
// database in test-audit-immutability.ts.
//   npx tsx test-owner-security-migrations.ts
//
//   A  layout: the migrations exist, sort after the previous ones, the lock file names PostgreSQL, rollback and deployment order are documented in each
//   B  ADDITIVE ONLY: the executable SQL (comments stripped) contains no DROP, DELETE, UPDATE, TRUNCATE, RENAME, ALTER COLUMN, GRANT or REVOKE; a NOT NULL column has a default
//   C  the SQL and schema.prisma agree (the enum's values, the two owner columns), and the application's audit-action list knows every enum value
//   D  the immutability migration: one function, three triggers (UPDATE, DELETE row-level; TRUNCATE statement-level), only on platform_audit_events
import { readdirSync, readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const DIR = 'prisma/migrations';
const SECURITY = '20261209090000_add_owner_security_and_audit_actions';
const IMMUTABLE = '20261210090000_make_platform_audit_events_append_only';
const PREVIOUS = '20261208090000_add_platform_operations_audit_actions';
const raw = (name: string): string => readFileSync(`${DIR}/${name}/migration.sql`, 'utf8');
/** The executable SQL: line comments removed. (The headers hold the ROLLBACK statements as comments, which must not count as executable.) */
const executable = (sql: string): string => sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
const statements = (sql: string): string[] => {
  // split on ; outside a $$ ... $$ body
  const out: string[] = [];
  let current = '';
  let inBody = false;
  for (let i = 0; i < sql.length; i++) {
    if (sql.startsWith('$$', i)) { inBody = !inBody; current += '$$'; i++; continue; }
    if (sql[i] === ';' && !inBody) { if (current.trim()) out.push(current.trim()); current = ''; continue; }
    current += sql[i];
  }
  if (current.trim()) out.push(current.trim());
  return out;
};
const FORBIDDEN = /\b(DROP\s+(TABLE|COLUMN|INDEX|TYPE|SCHEMA|CONSTRAINT)|DELETE\s+FROM|UPDATE\s+"|TRUNCATE\s+(TABLE\s+)?"|RENAME|ALTER\s+COLUMN|GRANT|REVOKE|DISABLE\s+TRIGGER)\b/i;

section('A. layout');
{
  const dirs = readdirSync(DIR).filter((d) => /^\d{14}_/.test(d)).sort();
  check('both migrations exist with a migration.sql', dirs.includes(SECURITY) && dirs.includes(IMMUTABLE) && raw(SECURITY).length > 0 && raw(IMMUTABLE).length > 0);
  // Later features add migrations after these two (20261211090000_add_registration_invitations): each must sort after IMMUTABLE, never between or before them.
  check('they sort AFTER the previous migration, in order (owner security, then immutability), and every later migration sorts after them', dirs.indexOf(PREVIOUS) >= 0 && dirs.indexOf(SECURITY) === dirs.indexOf(PREVIOUS) + 1 && dirs.indexOf(IMMUTABLE) === dirs.indexOf(SECURITY) + 1 && dirs.slice(dirs.indexOf(IMMUTABLE) + 1).every((d) => d > IMMUTABLE));
  check('every migration directory holds a migration.sql (nothing half-created)', dirs.every((d) => readFileSync(`${DIR}/${d}/migration.sql`, 'utf8').length > 0));
  check('the lock file names PostgreSQL', /provider\s*=\s*"postgresql"/.test(readFileSync(`${DIR}/migration_lock.toml`, 'utf8')));
  for (const name of [SECURITY, IMMUTABLE]) {
    const sql = raw(name);
    check(`${name.slice(0, 14)}: the header documents the deployment order, the rollback and what the migration does not do`, /DEPLOYMENT ORDER/.test(sql) && /ROLLBACK/.test(sql) && /ADDITIVE ONLY/.test(sql));
  }
  check('the immutability header documents the operational implications and the limits of a trigger (the table owner and superusers can bypass it)', /OPERATIONAL IMPLICATIONS/.test(raw(IMMUTABLE)) && /table owner/.test(raw(IMMUTABLE)) && /DISABLE TRIGGER|DROP TRIGGER/.test(raw(IMMUTABLE)) && /session_replication_role/.test(raw(IMMUTABLE)));
  check('the immutability rollback (DROP TRIGGER x3 and the function) is in the header as comments, and loses no audit row', /DROP TRIGGER "platform_audit_events_no_update"/.test(raw(IMMUTABLE)) && /DROP TRIGGER "platform_audit_events_no_delete"/.test(raw(IMMUTABLE)) && /DROP TRIGGER "platform_audit_events_no_truncate"/.test(raw(IMMUTABLE)) && /DROP FUNCTION "platform_audit_events_reject_change"/.test(raw(IMMUTABLE)) && /never changes or loses an audit row/.test(raw(IMMUTABLE)));
}

section('B. additive only');
{
  for (const name of [SECURITY, IMMUTABLE]) {
    const sql = executable(raw(name));
    check(`${name.slice(0, 14)}: the executable SQL contains no DROP, DELETE, UPDATE, TRUNCATE (statement), RENAME, ALTER COLUMN, GRANT, REVOKE or DISABLE TRIGGER`, !FORBIDDEN.test(sql), FORBIDDEN.exec(sql)?.[0] ?? '');
  }
  const sec = statements(executable(raw(SECURITY)));
  check('owner security: every statement is ALTER TABLE "platform_owners" ADD COLUMN or ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS', sec.every((s) => /^ALTER TABLE "platform_owners" ADD COLUMN/.test(s) || /^ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS '[A-Z_]+'$/.test(s)), sec.filter((s) => !/^ALTER TABLE "platform_owners" ADD COLUMN/.test(s) && !/^ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS '[A-Z_]+'$/.test(s)).join(' | '));
  const addColumn = sec.find((s) => /ADD COLUMN/.test(s)) ?? '';
  check('...the new columns are safe for existing rows: NOT NULL only with a DEFAULT (mustChangePassword false), the other nullable', /"mustChangePassword" BOOLEAN NOT NULL DEFAULT false/.test(addColumn) && /"passwordChangedAt" TIMESTAMPTZ\(3\)(?!\s+NOT NULL)/.test(addColumn));
  const imm = statements(executable(raw(IMMUTABLE)));
  check('immutability: only CREATE OR REPLACE FUNCTION and CREATE TRIGGER statements', imm.length === 4 && imm.every((s) => /^CREATE OR REPLACE FUNCTION/.test(s) || /^CREATE TRIGGER/.test(s)), imm.map((s) => s.slice(0, 30)).join(' | '));
  check('...the trigger function reads and writes NO table: its only action is RAISE EXCEPTION', /RAISE EXCEPTION/.test(imm[0]!) && !/\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(imm[0]!.replace(/RAISE EXCEPTION[\s\S]*$/, '')) && !/TG_NEW|TG_OLD|NEW\.|OLD\./.test(imm[0]!), imm[0]);
  check('...and uses SQLSTATE 42501 (insufficient_privilege): Prisma would report 23001 restrict_violation as a FOREIGN KEY error (P2003), which would mislead', /ERRCODE = 'insufficient_privilege'/.test(imm[0]!) && !/restrict_violation|23001/.test(imm[0]!));
  check('...the exception names the operation, never a row value', /'platform_audit_events is append-only: % is not allowed', TG_OP/.test(imm[0]!));
}

section('C. SQL and schema.prisma agree');
{
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  const enumBody = /enum PlatformAuditAction \{([^}]*)\}/.exec(schema)?.[1] ?? '';
  const schemaValues = enumBody.split('\n').map((l) => l.trim()).filter((l) => /^[A-Z_]+$/.test(l));
  // the enum as the migrations build it, in order: CREATE TYPE ... AS ENUM (...) then every ADD VALUE
  const dirs = readdirSync(DIR).filter((d) => /^\d{14}_/.test(d)).sort();
  const migrated: string[] = [];
  for (const d of dirs) {
    const sql = executable(readFileSync(`${DIR}/${d}/migration.sql`, 'utf8'));
    const created = /CREATE TYPE "PlatformAuditAction" AS ENUM \(([^)]*)\)/.exec(sql);
    if (created) migrated.push(...[...created[1]!.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!));
    for (const m of sql.matchAll(/ALTER TYPE "PlatformAuditAction" ADD VALUE(?: IF NOT EXISTS)? '([A-Z_]+)'/g)) migrated.push(m[1]!);
  }
  check('the enum PlatformAuditAction built by ALL the migrations equals the enum in schema.prisma (same values, none missing, none extra, no duplicates)', JSON.stringify([...migrated].sort()) === JSON.stringify([...schemaValues].sort()) && new Set(migrated).size === migrated.length, `migrations=${migrated.length} schema=${schemaValues.length}`);
  const added = [...executable(raw(SECURITY)).matchAll(/ADD VALUE IF NOT EXISTS '([A-Z_]+)'/g)].map((m) => m[1]!);
  check('the nine owner actions are the ones this migration adds', JSON.stringify(added) === JSON.stringify(['OWNER_LOGIN_SUCCEEDED', 'OWNER_LOGIN_FAILED', 'OWNER_LOGOUT', 'OWNER_CREATED', 'OWNER_PASSWORD_CHANGED', 'OWNER_PASSWORD_RECOVERED', 'OWNER_DEACTIVATED', 'OWNER_REACTIVATED', 'OWNER_SESSIONS_REVOKED']), added.join());
  const ownerModel = /model PlatformOwner \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? '';
  check('schema.prisma: PlatformOwner has mustChangePassword Boolean @default(false) and a nullable timestamptz passwordChangedAt', /mustChangePassword\s+Boolean\s+@default\(false\)/.test(ownerModel) && /passwordChangedAt\s+DateTime\?\s+@db\.Timestamptz\(3\)/.test(ownerModel));
  const queryTs = readFileSync('src/modules/platform-audit/platform-audit.query.ts', 'utf8');
  const known = [...(/const ACTIONS = \[([\s\S]*?)\] as const/.exec(queryTs)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!);
  check('the audit-log API knows every enum value (a filter by any action is accepted)', JSON.stringify([...known].sort()) === JSON.stringify([...schemaValues].sort()), `api=${known.length} schema=${schemaValues.length}`);
}

section('D. the immutability migration');
{
  const sql = executable(raw(IMMUTABLE));
  const triggers = [...sql.matchAll(/CREATE TRIGGER "([a-z_]+)"\s+BEFORE (UPDATE|DELETE|TRUNCATE) ON "([a-z_]+)"\s+FOR EACH (ROW|STATEMENT) EXECUTE FUNCTION "([a-z_]+)"\(\)/g)].map((m) => ({ name: m[1], event: m[2], table: m[3], scope: m[4], fn: m[5] }));
  check('exactly three triggers: BEFORE UPDATE (row), BEFORE DELETE (row), BEFORE TRUNCATE (statement)', triggers.length === 3 && ['UPDATE:ROW', 'DELETE:ROW', 'TRUNCATE:STATEMENT'].every((k) => triggers.some((t) => `${t.event}:${t.scope}` === k)), JSON.stringify(triggers));
  check('...all on platform_audit_events and all calling the one function', triggers.every((t) => t.table === 'platform_audit_events' && t.fn === 'platform_audit_events_reject_change'));
  check('...named as the rollback documents them', ['platform_audit_events_no_update', 'platform_audit_events_no_delete', 'platform_audit_events_no_truncate'].every((n) => triggers.some((t) => t.name === n)));
  check('no INSERT trigger: appending is unaffected, and no other table is touched', !/BEFORE INSERT|AFTER INSERT/i.test(sql) && !/\bON\s+"(?!platform_audit_events")/.test(sql));
}

section('E. the operator documentation matches the migrations and the code');
{
  const doc = readFileSync('docs/owner-security-operations.md', 'utf8');
  check('the runbook documents the immutability rollback with the real trigger and function names', ['platform_audit_events_no_update', 'platform_audit_events_no_delete', 'platform_audit_events_no_truncate', 'platform_audit_events_reject_change'].every((n) => doc.includes(`DROP ${n.endsWith('change') ? 'FUNCTION' : 'TRIGGER'} IF EXISTS ${n}`)));
  check('...names both migrations, the direct-URL migrate command and the Render health recommendation', doc.includes(IMMUTABLE) && doc.includes('20261209090000_add_owner_security_and_audit_actions') && /DATABASE_URL='<the DIRECT url>' npx prisma migrate deploy/.test(doc) && /Health Check Path\* to \*\*`\/health`\*\*/.test(doc));
  const limits = readFileSync('src/middleware/owner-rate-limits.ts', 'utf8');
  const names = [...limits.matchAll(/name: '(owner-[a-z-]+)'/g)].map((m) => m[1]!);
  check('...lists every owner rate-limit namespace that exists in the code', names.length === 8 && names.every((n) => doc.includes(`\`${n}\``)));
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
