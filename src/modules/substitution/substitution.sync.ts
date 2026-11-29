import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { coversPeriod, dateToString, eachDate, weekdayOf, type PeriodScope } from './substitution.core.js';

type Db = Prisma.TransactionClient;

// ---------------------------------------------------------------------------
// Keeping cover requests in step with the PUBLISHED timetable.
//
// A cover request is a snapshot of one lesson of one published version on one date. Two idempotent operations keep the set correct:
//   materializeAbsence: for an absence, create the missing requests from the CURRENT published version of each date's academic year.
//   obsoleteStaleCovers: a request whose version is no longer PUBLISHED (a newer version was published, or it was archived) and whose date has not
//                        passed becomes OBSOLETE (history kept, replacement freed). The next materialize creates a fresh request from the new version.
// Past dates are never touched: the lesson happened under the timetable that was in force, and its record stays as it was.
// "Today" is the UTC calendar date (the schema stores no school time zone).
// ---------------------------------------------------------------------------

export interface AbsenceRow extends PeriodScope {
  id: string;
  schoolId: string;
  teacherId: string;
  startDate: string;
  endDate: string;
}

interface PublishedVersion { versionId: string; yearId: string; start: string; end: string }

/** The published version of every DRAFT or ACTIVE academic year of the school (a COMPLETED year is closed: no cover is created for it). */
async function publishedVersions(db: Db, schoolId: string): Promise<PublishedVersion[]> {
  const rows = await db.$queryRaw<Array<{ versionId: string; yearId: string; start: Date; end: Date }>>`
    SELECT v."id" AS "versionId", y."id" AS "yearId", y."startDate" AS "start", y."endDate" AS "end"
    FROM "timetable_versions" v JOIN "academic_years" y ON y."id" = v."academicYearId"
    WHERE v."schoolId" = ${schoolId} AND v."status" = 'PUBLISHED'::"TimetableVersionStatus" AND y."status" IN ('DRAFT'::"AcademicYearStatus", 'ACTIVE'::"AcademicYearStatus")`;
  return rows.map((r) => ({ versionId: r.versionId, yearId: r.yearId, start: dateToString(new Date(r.start)), end: dateToString(new Date(r.end)) }));
}

/** The published version whose academic year contains the date; null when none; 'AMBIGUOUS' when two years contain it. */
function versionOnDate(versions: PublishedVersion[], date: string): string | null | 'AMBIGUOUS' {
  const hits = versions.filter((v) => date >= v.start && date <= v.end);
  if (hits.length === 0) return null;
  return hits.length === 1 ? hits[0]!.versionId : 'AMBIGUOUS';
}

/** At most this many rows or ids per statement (13 columns each: far below the 65 535-parameter limit of one statement). */
const INSERT_CHUNK = 1000;

type LessonEntry = { id: string; sectionId: string; subjectId: string; dayOfWeek: string; periodNumber: number };
type ObsoleteRow = { id: string; sectionId: string; subjectId: string; date: Date; periodNumber: number };

/**
 * What a school-wide reconciliation reads ONCE instead of once per absence: the published versions, the obsolete requests of all the absences, and the lessons of the
 * absent teachers per version. With it the cost of a reconciliation that has nothing to create is a handful of queries however many absences the school has;
 * without it (a single absence being created or edited) the same data is loaded on demand for that absence alone, exactly as before.
 */
interface SyncContext {
  versions: PublishedVersion[];
  /** Rows to insert, collected across all absences and written in a few large statements by the caller (see flushRows). */
  pending: Prisma.CoverRequestCreateManyInput[];
  obsoleteByAbsence: Map<string, ObsoleteRow[]>;
  entriesFor(versionId: string, teacherId: string): Promise<LessonEntry[]>;
}

async function loadContext(db: Db, schoolId: string, absenceIds: string[], teacherIds: string[]): Promise<SyncContext> {
  const versions = await publishedVersions(db, schoolId);
  const obsoleteByAbsence = new Map<string, ObsoleteRow[]>();
  for (let i = 0; i < absenceIds.length; i += INSERT_CHUNK) {
    const obsolete = await db.coverRequest.findMany({
      where: { absenceId: { in: absenceIds.slice(i, i + INSERT_CHUNK) }, status: 'OBSOLETE' },
      orderBy: [{ obsoleteAt: 'asc' }, { id: 'asc' }],
      select: { id: true, absenceId: true, sectionId: true, subjectId: true, date: true, periodNumber: true },
    });
    for (const o of obsolete) obsoleteByAbsence.set(o.absenceId, [...(obsoleteByAbsence.get(o.absenceId) ?? []), o]);
  }
  const loaded = new Map<string, Map<string, LessonEntry[]>>();
  return {
    versions,
    pending: [],
    obsoleteByAbsence,
    async entriesFor(versionId, teacherId) {
      let byTeacher = loaded.get(versionId);
      if (!byTeacher) {
        byTeacher = new Map();
        for (let i = 0; i < teacherIds.length; i += INSERT_CHUNK) {
          const rows = await db.timetableEntry.findMany({
            where: { versionId, teacherId: { in: teacherIds.slice(i, i + INSERT_CHUNK) } },
            select: { id: true, teacherId: true, sectionId: true, subjectId: true, dayOfWeek: true, periodNumber: true },
          });
          for (const r of rows) byTeacher.set(r.teacherId, [...(byTeacher.get(r.teacherId) ?? []), r]);
        }
        loaded.set(versionId, byTeacher);
      }
      return byTeacher.get(teacherId) ?? [];
    },
  };
}

export interface MaterializeResult {
  created: number;
  /** Dates inside the absence that no academic year with a published timetable contains, or that two years contain (nothing is created for them). */
  datesWithoutTimetable: string[];
  ambiguousDates: string[];
}

/** Create the missing OPEN cover requests of one absence. Idempotent: lessons that already have a request (any status) for this absence/version are skipped. */
export async function materializeAbsence(db: Db, absence: AbsenceRow, actorAdminId: string | null, onlyFrom?: string, shared?: SyncContext): Promise<MaterializeResult> {
  const ctx = shared ?? await loadContext(db, absence.schoolId, [absence.id], [absence.teacherId]);
  const versions = ctx.versions;
  const result: MaterializeResult = { created: 0, datesWithoutTimetable: [], ambiguousDates: [] };
  const dates = eachDate(absence.startDate, absence.endDate).filter((d) => onlyFrom === undefined || d >= onlyFrom);

  const rows: Prisma.CoverRequestCreateManyInput[] = [];
  // The obsolete requests of this absence, to link a new request to the one it replaces. A lesson that MOVED to another period in the new
  // version still replaces the old request of the same section, date and subject (same period preferred).
  const obsolete = ctx.obsoleteByAbsence.get(absence.id) ?? [];
  const obsoleteByLesson = new Map<string, Array<{ id: string; periodNumber: number }>>();
  for (const o of obsolete) {
    const key = `${o.sectionId}|${dateToString(o.date)}|${o.subjectId}`;
    obsoleteByLesson.set(key, [...(obsoleteByLesson.get(key) ?? []), { id: o.id, periodNumber: o.periodNumber }]);
  }
  const claimed = new Set<string>();
  const supersededBy = (sectionId: string, date: string, subjectId: string, period: number): string | null => {
    const list = obsoleteByLesson.get(`${sectionId}|${date}|${subjectId}`)?.filter((o) => !claimed.has(o.id)) ?? [];
    const pick = list.find((o) => o.periodNumber === period) ?? list[0];
    if (!pick) return null;
    claimed.add(pick.id);
    return pick.id;
  };

  for (const date of dates) {
    const versionId = versionOnDate(versions, date);
    if (versionId === null) { result.datesWithoutTimetable.push(date); continue; }
    if (versionId === 'AMBIGUOUS') { result.ambiguousDates.push(date); continue; }
    const weekday = weekdayOf(date);
    for (const e of await ctx.entriesFor(versionId, absence.teacherId)) {
      if (e.dayOfWeek !== weekday || !coversPeriod(absence, e.periodNumber)) continue;
      rows.push({
        id: randomUUID(),
        schoolId: absence.schoolId,
        absenceId: absence.id,
        timetableVersionId: versionId,
        sourceEntryId: e.id,
        date: new Date(`${date}T00:00:00.000Z`),
        dayOfWeek: weekday,
        periodNumber: e.periodNumber,
        sectionId: e.sectionId,
        subjectId: e.subjectId,
        absentTeacherId: absence.teacherId,
        status: 'OPEN',
        supersedesId: supersededBy(e.sectionId, date, e.subjectId, e.periodNumber),
      });
    }
  }

  if (shared) shared.pending.push(...rows); // a school-wide reconciliation writes everything at once (flushRows), so result.created stays 0 here
  else result.created = await insertRows(db, rows, actorAdminId);
  return result;
}

/** Insert cover requests and their CREATED events. skipDuplicates = ON CONFLICT DO NOTHING: the unique keys (per absence/version/lesson/date, and one LIVE request per lesson and date) make this safe to repeat. Returns how many were new. */
async function insertRows(db: Db, rows: Prisma.CoverRequestCreateManyInput[], actorAdminId: string | null): Promise<number> {
  let total = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const created = await db.coverRequest.createManyAndReturn({ data: rows.slice(i, i + INSERT_CHUNK), skipDuplicates: true, select: { id: true, schoolId: true } });
    total += created.length;
    if (created.length > 0) {
      await db.coverEvent.createMany({
        data: created.map((c) => ({ schoolId: c.schoolId, coverRequestId: c.id, action: 'CREATED' as const, toStatus: 'OPEN' as const, actorAdminId, note: actorAdminId === null ? 'Created from the published timetable' : null })),
      });
    }
  }
  return total;
}

/** OPEN/ASSIGNED requests of upcoming dates whose version is no longer PUBLISHED become OBSOLETE (event written, replacement freed, history kept). */
export async function obsoleteStaleCovers(db: Db, schoolId: string, limit = 1_000_000): Promise<number> {
  const stale = await db.$queryRaw<Array<{ id: string; status: 'OPEN' | 'ASSIGNED'; replacementTeacherId: string | null }>>`
    SELECT c."id", c."status"::text AS "status", c."replacementTeacherId"
    FROM "cover_requests" c JOIN "timetable_versions" v ON v."id" = c."timetableVersionId"
    WHERE c."schoolId" = ${schoolId} AND c."status" IN ('OPEN'::"CoverStatus", 'ASSIGNED'::"CoverStatus")
      AND v."status" <> 'PUBLISHED'::"TimetableVersionStatus"
      AND c."date" >= (now() AT TIME ZONE 'UTC')::date
    ORDER BY c."id" LIMIT ${limit} FOR UPDATE OF c`;
  if (stale.length === 0) return 0;
  for (let i = 0; i < stale.length; i += INSERT_CHUNK) {
    const chunk = stale.slice(i, i + INSERT_CHUNK);
    await db.coverRequest.updateMany({ where: { id: { in: chunk.map((s) => s.id) } }, data: { status: 'OBSOLETE', obsoleteAt: new Date() } });
    await db.coverEvent.createMany({
      data: chunk.map((s) => ({
        schoolId,
        coverRequestId: s.id,
        action: 'OBSOLETED' as const,
        fromStatus: s.status,
        toStatus: 'OBSOLETE' as const,
        fromTeacherId: s.replacementTeacherId,
        actorAdminId: null,
        note: 'The timetable version this lesson came from is no longer the published one',
      })),
    });
  }
  return stale.length;
}

export interface SyncResult { obsoleted: number; created: number }

/**
 * Idempotent school-wide reconciliation, serialised per school. Called before cover requests are listed or changed.
 *
 * Concurrent callers for one school are COALESCED inside the process: while a reconciliation runs, everyone who arrives shares ONE follow-up run (started after the
 * current one ends, so it sees everything committed before they called, exactly what each would have seen by running its own, serialised, turn). Any number of
 * simultaneous requests therefore cost at most two reconciliations, not one each queued behind the advisory lock. Across processes the advisory lock still serialises.
 */
const inFlight = new Map<string, { running: Promise<SyncResult>; next: Promise<SyncResult> | null }>();

export function syncSchool(prisma: PrismaClient, schoolId: string): Promise<SyncResult> {
  const slot = inFlight.get(schoolId);
  if (!slot) return start(prisma, schoolId);
  if (!slot.next) {
    slot.next = slot.running.then(() => undefined, () => undefined).then(() => start(prisma, schoolId));
  }
  return slot.next;
}

function start(prisma: PrismaClient, schoolId: string): Promise<SyncResult> {
  const entry: { running: Promise<SyncResult>; next: Promise<SyncResult> | null } = { running: runSync(prisma, schoolId), next: null };
  inFlight.set(schoolId, entry);
  const clear = (): void => { if (inFlight.get(schoolId) === entry) inFlight.delete(schoolId); };
  entry.running.then(clear, clear);
  return entry.running;
}

/** Work per transaction: a very large reconciliation (a new published version for thousands of absences) is done in several bounded transactions, never one that can outrun the transaction timeout. Every step is idempotent, so interleaving with other callers is harmless. */
const MAX_ROWS_PER_PASS = 3000;
const PASS_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;
const advisoryLock = (tx: Db, schoolId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cover-sync:${schoolId}`}))`;

async function runSync(prisma: PrismaClient, schoolId: string): Promise<SyncResult> {
  // 1. requests of a superseded version become OBSOLETE (in bounded batches; this must be complete before new requests are linked to the ones they replace)
  let obsoleted = 0;
  for (;;) {
    const n = await prisma.$transaction(async (tx) => { await advisoryLock(tx, schoolId); return obsoleteStaleCovers(tx, schoolId, MAX_ROWS_PER_PASS); }, PASS_OPTIONS);
    obsoleted += n;
    if (n < MAX_ROWS_PER_PASS) break;
  }
  // 2. missing requests are created, at most MAX_ROWS_PER_PASS per transaction. `attempted` keeps a row that cannot be inserted (another live request already covers that
  //    lesson and date) from being retried forever.
  let created = 0;
  const attempted = new Set<string>();
  for (;;) {
    const pass = await prisma.$transaction(async (tx) => {
      await advisoryLock(tx, schoolId);
      return materializePass(tx, schoolId, attempted);
    }, PASS_OPTIONS);
    created += pass.created;
    if (!pass.more) break;
  }
  return { obsoleted, created };
}

const rowKey = (absenceId: string, versionId: string, sectionId: string, date: string, period: number): string => `${absenceId}|${versionId}|${sectionId}|${date}|${period}`;

async function materializePass(tx: Db, schoolId: string, attempted: Set<string>): Promise<{ created: number; more: boolean }> {
  const absences = await tx.$queryRaw<Array<{ id: string; teacherId: string; startDate: Date; endDate: Date; scope: 'FULL_DAY' | 'PERIODS'; fromPeriod: number | null; toPeriod: number | null }>>`
    SELECT "id", "teacherId", "startDate", "endDate", "scope"::text AS "scope", "fromPeriod", "toPeriod"
    FROM "teacher_absences"
    WHERE "schoolId" = ${schoolId} AND "status" = 'ACTIVE'::"RecordStatus" AND "endDate" >= (now() AT TIME ZONE 'UTC')::date
    ORDER BY "id"`;
  // the shared reads happen once for the whole school (see SyncContext)
  const ctx = await loadContext(tx, schoolId, absences.map((a) => a.id), [...new Set(absences.map((a) => a.teacherId))]);
  for (const a of absences) {
    await materializeAbsence(tx, { id: a.id, schoolId, teacherId: a.teacherId, startDate: dateToString(new Date(a.startDate)), endDate: dateToString(new Date(a.endDate)), scope: a.scope, fromPeriod: a.fromPeriod, toPeriod: a.toPeriod }, null, undefined, ctx);
  }
  // Skip the requests that already exist (same absence, version, section, date and period: the unique key the insert would conflict on anyway). In the steady state
  // nothing is left to insert, so a reconciliation that has no work does not write, or even send, thousands of rows.
  const existing = await tx.$queryRaw<Array<{ absenceId: string; timetableVersionId: string; sectionId: string; date: string; periodNumber: number }>>`
    SELECT c."absenceId", c."timetableVersionId", c."sectionId", to_char(c."date", 'YYYY-MM-DD') AS "date", c."periodNumber"
    FROM "cover_requests" c JOIN "teacher_absences" a ON a."id" = c."absenceId"
    WHERE a."schoolId" = ${schoolId} AND a."status" = 'ACTIVE'::"RecordStatus" AND a."endDate" >= (now() AT TIME ZONE 'UTC')::date`;
  const have = new Set(existing.map((e) => rowKey(e.absenceId, e.timetableVersionId, e.sectionId, e.date, e.periodNumber)));
  const keyOf = (r: Prisma.CoverRequestCreateManyInput): string => rowKey(r.absenceId, r.timetableVersionId, r.sectionId, (r.date as Date).toISOString().slice(0, 10), r.periodNumber);
  const missing = ctx.pending.filter((r) => { const k = keyOf(r); return !have.has(k) && !attempted.has(k); });
  const batch = missing.slice(0, MAX_ROWS_PER_PASS);
  for (const r of batch) attempted.add(keyOf(r));
  const created = await insertRows(tx, batch, null);
  return { created, more: missing.length > batch.length };
}
