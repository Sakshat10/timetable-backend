import { Prisma } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError } from '../../utils/errors.js';
import { pageArgs, type PageInput } from '../../utils/list-bounds.js';
import { DEFAULT_MAX_WEEKLY_PERIODS, HARD_MAX_WEEKLY_PERIODS, effectiveMaxWeeklyPeriods, isValidWeeklyLimit, weeklyCapacityOf } from '../../utils/teacher-capacity.js';

// ---------------------------------------------------------------------------
// Teacher workload capacity.
//
//   maxWeeklyPeriods   the most periods per week the teacher may teach: their configured maximum, or the system default (32, also the ceiling) when none is configured
//   assignedPeriods    periods per week of the teacher's EXPLICIT section assignments in the academic year (what feasibility counts as existing load)
//   scheduledPeriods   lessons of the teacher in the year's PUBLISHED timetable (informational)
//   availableCapacity  max(0, capacity - assignedPeriods), capacity = min(maxWeeklyPeriods, weekly slots of the year's schedule)
//
// Teachers that the generator allocates AUTOMATICALLY have no explicit assignment: their load appears in scheduledPeriods once a timetable is published, and the
// feasibility report (breakdown.subjectCapacity) accounts for the shared capacity across subjects, grades and streams. Changing a maximum only widens or narrows what
// FUTURE generation may do: nothing is assigned or moved, and published timetables are untouched.
// ---------------------------------------------------------------------------

export interface TeacherWorkload {
  teacherId: string;
  name: string;
  isActive: boolean;
  /** The effective weekly maximum: the configured value, or the system default. */
  maxWeeklyPeriods: number;
  /** The configured value; null = not configured (the system default applies). */
  configuredMaxWeeklyPeriods: number | null;
  isDefault: boolean;
  /** The system default and ceiling. */
  defaultMaxWeeklyPeriods: number;
  hardMaxWeeklyPeriods: number;
  academicYearId: string | null;
  /** Weekly slots of the year's schedule (null: no schedule yet). */
  weeklySlots: number | null;
  assignedPeriods: number | null;
  scheduledPeriods: number | null;
  availableCapacity: number | null;
}

export interface TeacherWorkloadList {
  academicYearId: string;
  weeklySlots: number | null;
  defaultMaxWeeklyPeriods: number;
  hardMaxWeeklyPeriods: number;
  /** Sums over the teachers in THIS response; each teacher counted once. */
  totals: { teachers: number; maxWeeklyPeriods: number; assignedPeriods: number; scheduledPeriods: number; availableCapacity: number };
  teachers: TeacherWorkload[];
}

type Db = Prisma.TransactionClient;

async function ownedYear(db: Db, schoolId: string, academicYearId: string) {
  const year = await db.academicYear.findUnique({ where: { id: academicYearId }, select: { id: true, name: true, schoolId: true, status: true, scheduleConfig: { select: { periodsPerDay: true, _count: { select: { days: true } } } } } });
  if (!year) throw new AppError(404, 'Academic year not found');
  if (year.schoolId !== schoolId) throw new AppError(403, 'You do not have access to this academic year');
  const cfg = year.scheduleConfig;
  return { id: year.id, name: year.name, status: year.status, weeklySlots: cfg ? cfg.periodsPerDay * cfg._count.days : null };
}

async function ownedTeacher(db: Db, schoolId: string, teacherId: string) {
  const teacher = await db.teacher.findUnique({ where: { id: teacherId }, select: { id: true, schoolId: true, name: true, isActive: true, maxWeeklyPeriods: true } });
  if (!teacher) throw new AppError(404, 'Teacher not found');
  if (teacher.schoolId !== schoolId) throw new AppError(403, 'You do not have access to this teacher');
  return teacher;
}

/** Explicit-assignment load per teacher in one academic year (periods per week). */
async function assignedByTeacher(db: Db, academicYearId: string, teacherIds?: string[]): Promise<Map<string, number>> {
  const rows = await db.$queryRaw<Array<{ teacherId: string; n: number }>>`
    SELECT sst."teacherId", COALESCE(SUM(r."periodsPerWeek"), 0)::int AS n
    FROM "section_subject_teachers" sst
    JOIN "subject_requirements" r ON r."id" = sst."subjectRequirementId"
    JOIN "sections" s ON s."id" = sst."sectionId"
    JOIN "grades" g ON g."id" = s."gradeId"
    WHERE g."academicYearId" = ${academicYearId} ${teacherIds ? Prisma.sql`AND sst."teacherId" = ANY(${teacherIds})` : Prisma.empty}
    GROUP BY sst."teacherId"`;
  return new Map(rows.map((r) => [r.teacherId, r.n]));
}

/** Lessons per teacher in the year's PUBLISHED timetable. */
async function scheduledByTeacher(db: Db, academicYearId: string, teacherIds?: string[]): Promise<Map<string, number>> {
  const rows = await db.$queryRaw<Array<{ teacherId: string; n: number }>>`
    SELECT e."teacherId", count(*)::int AS n
    FROM "timetable_entries" e JOIN "timetable_versions" v ON v."id" = e."versionId"
    WHERE v."academicYearId" = ${academicYearId} AND v."status" = 'PUBLISHED'::"TimetableVersionStatus" ${teacherIds ? Prisma.sql`AND e."teacherId" = ANY(${teacherIds})` : Prisma.empty}
    GROUP BY e."teacherId"`;
  return new Map(rows.map((r) => [r.teacherId, r.n]));
}

function toWorkload(teacher: { id: string; name: string; isActive: boolean; maxWeeklyPeriods: number | null }, year: { id: string; weeklySlots: number | null } | null, assigned: number | null, scheduled: number | null): TeacherWorkload {
  const configured = isValidWeeklyLimit(teacher.maxWeeklyPeriods) ? teacher.maxWeeklyPeriods : null;
  const weeklySlots = year?.weeklySlots ?? null;
  const capacity = weeklyCapacityOf(configured, weeklySlots);
  return {
    teacherId: teacher.id,
    name: teacher.name,
    isActive: teacher.isActive,
    maxWeeklyPeriods: effectiveMaxWeeklyPeriods(configured),
    configuredMaxWeeklyPeriods: configured,
    isDefault: configured === null,
    defaultMaxWeeklyPeriods: DEFAULT_MAX_WEEKLY_PERIODS,
    hardMaxWeeklyPeriods: HARD_MAX_WEEKLY_PERIODS,
    academicYearId: year?.id ?? null,
    weeklySlots,
    assignedPeriods: assigned,
    scheduledPeriods: scheduled,
    availableCapacity: assigned === null ? null : Math.max(0, capacity - assigned),
  };
}

export class TeacherWorkloadService {
  /** One teacher's workload in one academic year. 404 unknown, 403 another school's teacher or year. */
  async getWorkload(schoolId: string, teacherId: string, academicYearId: string): Promise<TeacherWorkload> {
    const teacher = await ownedTeacher(prisma, schoolId, teacherId);
    const year = await ownedYear(prisma, schoolId, academicYearId);
    const [assigned, scheduled] = await Promise.all([assignedByTeacher(prisma, year.id, [teacherId]), scheduledByTeacher(prisma, year.id, [teacherId])]);
    return toWorkload(teacher, year, assigned.get(teacherId) ?? 0, scheduled.get(teacherId) ?? 0);
  }

  /** The workload of every teacher of the school (name order, bounded and pageable), with totals in which each teacher is counted once. */
  async listWorkloads(schoolId: string, academicYearId: string, filters: { isActive?: boolean | undefined } & PageInput): Promise<TeacherWorkloadList> {
    const year = await ownedYear(prisma, schoolId, academicYearId);
    const teachers = await prisma.teacher.findMany({
      where: { schoolId, ...(filters.isActive !== undefined && { isActive: filters.isActive }) },
      select: { id: true, name: true, isActive: true, maxWeeklyPeriods: true },
      orderBy: [{ name: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      ...pageArgs(filters),
    });
    const ids = teachers.map((t) => t.id);
    const [assigned, scheduled] = ids.length === 0 ? [new Map<string, number>(), new Map<string, number>()] : await Promise.all([assignedByTeacher(prisma, year.id, ids), scheduledByTeacher(prisma, year.id, ids)]);
    const rows = teachers.map((t) => toWorkload(t, year, assigned.get(t.id) ?? 0, scheduled.get(t.id) ?? 0));
    return {
      academicYearId: year.id,
      weeklySlots: year.weeklySlots,
      defaultMaxWeeklyPeriods: DEFAULT_MAX_WEEKLY_PERIODS,
      hardMaxWeeklyPeriods: HARD_MAX_WEEKLY_PERIODS,
      totals: {
        teachers: rows.length,
        maxWeeklyPeriods: rows.reduce((n, r) => n + weeklyCapacityOf(r.configuredMaxWeeklyPeriods, year.weeklySlots), 0),
        assignedPeriods: rows.reduce((n, r) => n + (r.assignedPeriods ?? 0), 0),
        scheduledPeriods: rows.reduce((n, r) => n + (r.scheduledPeriods ?? 0), 0),
        availableCapacity: rows.reduce((n, r) => n + (r.availableCapacity ?? 0), 0),
      },
      teachers: rows,
    };
  }

  /**
   * Set (or, with null, clear) a teacher's configured maximum weekly periods.
   *
   * Refused (409) when the new maximum is BELOW workload the teacher already carries in a DRAFT or ACTIVE academic year of the school: their explicit assignments, or
   * the lessons of that year's published timetable. Raising a maximum (or clearing it) is always allowed and assigns nothing. Nothing else changes: no assignment, no
   * eligibility, no timetable. The teacher row is locked FOR UPDATE, so the check and the write are one decision (assignment creation share-locks the same row).
   * `academicYearId` (optional) makes the answer include that year's assigned and available periods.
   */
  async updateWorkload(schoolId: string, teacherId: string, maxWeeklyPeriods: number | null, academicYearId?: string): Promise<TeacherWorkload> {
    await ownedTeacher(prisma, schoolId, teacherId);
    if (academicYearId !== undefined) await ownedYear(prisma, schoolId, academicYearId); // validate before writing anything
    if (maxWeeklyPeriods !== null && !isValidWeeklyLimit(maxWeeklyPeriods)) throw new AppError(400, `maxWeeklyPeriods must be a whole number between 1 and ${HARD_MAX_WEEKLY_PERIODS}, or null to use the system default`);

    const updated = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ schoolId: string }>>`SELECT "schoolId" FROM "teachers" WHERE "id" = ${teacherId} FOR UPDATE`;
      if (!locked[0]) throw new AppError(404, 'Teacher not found');
      if (locked[0].schoolId !== schoolId) throw new AppError(403, 'You do not have access to this teacher');

      const newEffective = effectiveMaxWeeklyPeriods(maxWeeklyPeriods);
      const years = await tx.academicYear.findMany({ where: { schoolId, status: { in: ['DRAFT', 'ACTIVE'] } }, select: { id: true, name: true }, orderBy: { startDate: 'desc' } });
      for (const year of years) {
        const [assigned, scheduled] = await Promise.all([assignedByTeacher(tx, year.id, [teacherId]), scheduledByTeacher(tx, year.id, [teacherId])]);
        const load = Math.max(assigned.get(teacherId) ?? 0, scheduled.get(teacherId) ?? 0);
        if (load > newEffective) {
          throw new AppError(409, `Cannot set the maximum to ${newEffective}: this teacher already carries ${load} periods per week in academic year "${year.name}" (${(assigned.get(teacherId) ?? 0) >= (scheduled.get(teacherId) ?? 0) ? 'assigned sections' : 'the published timetable'}). Remove or reassign that workload first, or choose at least ${load}.`);
        }
      }
      return tx.teacher.update({ where: { id: teacherId }, data: { maxWeeklyPeriods }, select: { id: true, name: true, isActive: true, maxWeeklyPeriods: true } });
    });
    // with an academic year the answer also carries the usage of that year (assigned and available periods); without one only the limit
    return academicYearId === undefined ? toWorkload(updated, null, null, null) : this.getWorkload(schoolId, teacherId, academicYearId);
  }
}

export const teacherWorkloadService = new TeacherWorkloadService();
