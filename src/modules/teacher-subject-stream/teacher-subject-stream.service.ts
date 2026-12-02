import { type Prisma, type TeacherSubjectStream } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError, isUniqueViolation } from '../../utils/errors.js';
import { MAX_LIST_ROWS } from '../../utils/list-bounds.js';
import { assertYearDraftLocked } from '../../utils/year-lock.js';
import { RowErrors } from '../../utils/bulk.js';
import { fetchTeacherSubjectWithOwnership } from '../teacher-subject/teacher-subject.service.js';
import { type CreateTeacherSubjectStreamInput, type ReplaceTeacherSubjectStreamsInput } from './teacher-subject-stream.schema.js';

// ---------------------------------------------------------------------------
// Stream-level teacher eligibility.
//
// teacher_subject_grades (unchanged): the link may teach the subject in the WHOLE grade, every stream included.
// teacher_subject_streams (this module): the link may teach the subject in ONE stream of a grade, that stream's sections only.
// A stream row is therefore redundant where the grade is already covered (gradeScope ALL_GRADES, or a grade row) and is refused there (409). Adding a grade row
// later removes that grade's stream rows (teacher-subject-grade.service). Every change takes the year's share lock and the link's row lock, in that order.
// ---------------------------------------------------------------------------

export interface TeacherSubjectStreamWithStream extends TeacherSubjectStream {
  stream: { id: string; name: string; code: string; gradeId: string; grade: { id: string; name: string; displayOrder: number; academicYearId: string } };
}

const streamInclude = {
  stream: { select: { id: true, name: true, code: true, gradeId: true, grade: { select: { id: true, name: true, displayOrder: true, academicYearId: true } } } },
} as const;

const DRAFT_ONLY_MESSAGE = 'Teacher stream eligibility can only be modified while the academic year is in DRAFT status';

const duplicateError = (): AppError => new AppError(409, 'This teacher subject is already eligible for this stream');

/** A stream with its grade and academic year, verified to belong to the school. 404 unknown, 403 another school's. */
async function fetchStreamWithOwnership(streamId: string, schoolId: string) {
  const stream = await prisma.stream.findUnique({ where: { id: streamId }, include: { grade: { include: { academicYear: true } } } });
  if (!stream) throw new AppError(404, 'Stream not found');
  if (stream.grade.academicYear.schoolId !== schoolId) throw new AppError(403, 'You do not have access to this stream');
  return stream;
}

type Link = { id: string; teacherId: string; subjectId: string };

/** Lock the link (serialises with every other eligibility change of it and with gradeScope changes) and read its scope. */
async function lockLink(tx: Prisma.TransactionClient, teacherSubjectId: string): Promise<{ gradeScope: string }> {
  const rows = await tx.$queryRaw<Array<{ gradeScope: string }>>`SELECT "gradeScope"::text AS "gradeScope" FROM "teacher_subjects" WHERE "id" = ${teacherSubjectId} FOR UPDATE`;
  if (!rows[0]) throw new AppError(404, 'Teacher-subject relationship not found');
  return rows[0];
}

/** Why the grade makes a stream row redundant (null: not covered). */
async function gradeCoverage(tx: Prisma.TransactionClient, teacherSubjectId: string, gradeScope: string, gradeId: string): Promise<'ALL_GRADES' | 'GRADE' | null> {
  if (gradeScope === 'ALL_GRADES') return 'ALL_GRADES';
  const rows = await tx.teacherSubjectGrade.count({ where: { teacherSubjectId, gradeId } });
  return rows > 0 ? 'GRADE' : null;
}

/** Teacher assignments that depend on the stream row: sections of that stream, when nothing else (ALL_GRADES, a grade row) covers them. */
async function dependentAssignments(tx: Prisma.TransactionClient, link: Link, gradeScope: string, stream: { id: string; gradeId: string }): Promise<number> {
  if ((await gradeCoverage(tx, link.id, gradeScope, stream.gradeId)) !== null) return 0;
  return tx.sectionSubjectTeacher.count({ where: { teacherId: link.teacherId, subjectRequirement: { subjectId: link.subjectId }, section: { streamId: stream.id } } });
}

const dependentsError = (): AppError => new AppError(409, 'Cannot remove this stream eligibility because teacher assignments depend on it. Remove or change those assignments first.');
const coveredError = (why: 'ALL_GRADES' | 'GRADE'): AppError => new AppError(409, why === 'ALL_GRADES'
  ? 'This teacher subject is already eligible for every grade (all streams included), so a stream eligibility would be redundant'
  : 'This teacher subject is already eligible for the whole grade (all its streams), so a stream eligibility would be redundant. Remove the grade eligibility first to choose individual streams');

export interface CombinedEligibility {
  teacherSubjectId: string;
  gradeScope: 'SELECTED_GRADES' | 'ALL_GRADES';
  /** Whole-grade eligibility: the teacher may teach the subject in EVERY stream of these grades. */
  wholeGrades: Array<{ eligibilityId: string; gradeId: string; gradeName: string; displayOrder: number; academicYearId: string }>;
  /** Stream-level eligibility: the teacher may teach the subject ONLY in these streams of their grades. */
  streams: Array<{ eligibilityId: string; streamId: string; streamName: string; streamCode: string; gradeId: string; gradeName: string; displayOrder: number; academicYearId: string }>;
}

export class TeacherSubjectStreamService {
  /**
   * Everything a teacher-subject is eligible for, in one answer, so a client can tell the three cases apart: gradeScope ALL_GRADES (every grade), wholeGrades
   * (a grade and all its streams) and streams (single streams). Nothing listed under any of them: no eligibility. Any academic-year status.
   */
  async getCombinedEligibility(schoolId: string, teacherSubjectId: string): Promise<CombinedEligibility> {
    const link = await fetchTeacherSubjectWithOwnership(teacherSubjectId, schoolId);
    const [grades, streams] = await Promise.all([
      prisma.teacherSubjectGrade.findMany({
        where: { teacherSubjectId },
        include: { grade: { select: { id: true, name: true, displayOrder: true, academicYearId: true } } },
        orderBy: [{ grade: { academicYear: { startDate: 'desc' } } }, { grade: { displayOrder: 'asc' } }, { id: 'asc' }],
        take: MAX_LIST_ROWS,
      }),
      this.getEligibility(schoolId, teacherSubjectId),
    ]);
    return {
      teacherSubjectId,
      gradeScope: link.gradeScope,
      wholeGrades: grades.map((r) => ({ eligibilityId: r.id, gradeId: r.grade.id, gradeName: r.grade.name, displayOrder: r.grade.displayOrder, academicYearId: r.grade.academicYearId })),
      streams: streams.map((r) => ({ eligibilityId: r.id, streamId: r.stream.id, streamName: r.stream.name, streamCode: r.stream.code, gradeId: r.stream.gradeId, gradeName: r.stream.grade.name, displayOrder: r.stream.grade.displayOrder, academicYearId: r.stream.grade.academicYearId })),
    };
  }

  /** Add ONE stream. 404 unknown link/stream, 403 another school, 400 year not DRAFT, 409 duplicate or redundant (grade already covered). */
  async createEligibility(schoolId: string, teacherSubjectId: string, data: CreateTeacherSubjectStreamInput): Promise<TeacherSubjectStreamWithStream> {
    await fetchTeacherSubjectWithOwnership(teacherSubjectId, schoolId);
    const stream = await fetchStreamWithOwnership(data.streamId, schoolId);
    if (stream.grade.academicYear.status !== 'DRAFT') throw new AppError(400, DRAFT_ONLY_MESSAGE);

    try {
      return await prisma.$transaction(async (tx) => {
        await assertYearDraftLocked(tx, stream.grade.academicYearId, DRAFT_ONLY_MESSAGE);
        const { gradeScope } = await lockLink(tx, teacherSubjectId);
        const covered = await gradeCoverage(tx, teacherSubjectId, gradeScope, stream.gradeId);
        if (covered) throw coveredError(covered);
        if (await tx.teacherSubjectStream.findUnique({ where: { teacherSubjectId_streamId: { teacherSubjectId, streamId: stream.id } } })) throw duplicateError();
        return tx.teacherSubjectStream.create({ data: { teacherSubjectId, streamId: stream.id }, include: streamInclude });
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicateError();
      throw error;
    }
  }

  /** The streams a link is eligible for. Any academic-year status; newest year first, then grade order, then stream name. */
  async getEligibility(schoolId: string, teacherSubjectId: string): Promise<TeacherSubjectStreamWithStream[]> {
    await fetchTeacherSubjectWithOwnership(teacherSubjectId, schoolId);
    return prisma.teacherSubjectStream.findMany({
      where: { teacherSubjectId },
      include: streamInclude,
      orderBy: [{ stream: { grade: { academicYear: { startDate: 'desc' } } } }, { stream: { grade: { displayOrder: 'asc' } } }, { stream: { name: 'asc' } }, { id: 'asc' }],
      take: MAX_LIST_ROWS,
    });
  }

  /**
   * Replace the link's stream eligibilities WITHIN ONE academic year (a DRAFT year of this school) with exactly `streamIds`; an empty list removes them all.
   * Streams of other years are never touched. One transaction: nothing changes when any stream is refused. A stream whose row would be removed is refused (409)
   * while teacher assignments depend on it. Streams already present are kept (no churn); a stream may appear once in the list.
   */
  async replaceEligibility(schoolId: string, teacherSubjectId: string, data: ReplaceTeacherSubjectStreamsInput): Promise<TeacherSubjectStreamWithStream[]> {
    const link = await fetchTeacherSubjectWithOwnership(teacherSubjectId, schoolId);

    const year = await prisma.academicYear.findUnique({ where: { id: data.academicYearId }, select: { id: true, schoolId: true, status: true } });
    if (!year) throw new AppError(404, 'Academic year not found');
    if (year.schoolId !== schoolId) throw new AppError(403, 'You do not have access to this academic year');
    if (year.status !== 'DRAFT') throw new AppError(400, DRAFT_ONLY_MESSAGE);

    const errors = new RowErrors();
    const seen = new Map<string, number>();
    data.streamIds.forEach((id, i) => {
      const first = seen.get(id);
      if (first !== undefined) errors.add(`streamIds.${i}`, `Duplicate stream: already listed at streamIds.${first}`);
      else seen.set(id, i);
    });
    errors.throwIfAny(400, 'Validation failed');

    const streams = data.streamIds.length === 0 ? [] : await prisma.stream.findMany({ where: { id: { in: data.streamIds } }, include: { grade: { include: { academicYear: true } } } });
    const byId = new Map(streams.map((s) => [s.id, s]));
    for (const [i, id] of data.streamIds.entries()) {
      const stream = byId.get(id);
      if (!stream) throw new AppError(404, `Stream not found (streamIds.${i})`);
      if (stream.grade.academicYear.schoolId !== schoolId) throw new AppError(403, `You do not have access to this stream (streamIds.${i})`);
      if (stream.grade.academicYearId !== year.id) throw new AppError(400, `Stream does not belong to the given academic year (streamIds.${i})`);
    }

    await prisma.$transaction(async (tx) => {
      await assertYearDraftLocked(tx, year.id, DRAFT_ONLY_MESSAGE);
      const { gradeScope } = await lockLink(tx, teacherSubjectId);

      for (const [i, id] of data.streamIds.entries()) {
        const covered = await gradeCoverage(tx, teacherSubjectId, gradeScope, byId.get(id)!.gradeId);
        if (covered) throw new AppError(409, `${coveredError(covered).message} (streamIds.${i})`);
      }

      const current = await tx.teacherSubjectStream.findMany({ where: { teacherSubjectId, stream: { grade: { academicYearId: year.id } } }, include: { stream: { select: { id: true, gradeId: true } } } });
      const wanted = new Set(data.streamIds);
      const removals = current.filter((row) => !wanted.has(row.streamId));
      for (const row of removals) {
        if ((await dependentAssignments(tx, link, gradeScope, row.stream)) > 0) throw dependentsError();
      }
      if (removals.length > 0) await tx.teacherSubjectStream.deleteMany({ where: { id: { in: removals.map((r) => r.id) } } });
      const present = new Set(current.map((r) => r.streamId));
      const additions = data.streamIds.filter((id) => !present.has(id));
      if (additions.length > 0) await tx.teacherSubjectStream.createMany({ data: additions.map((streamId) => ({ teacherSubjectId, streamId })) });
    }, { timeout: 20_000, maxWait: 10_000 });

    return prisma.teacherSubjectStream.findMany({
      where: { teacherSubjectId, stream: { grade: { academicYearId: year.id } } },
      include: streamInclude,
      orderBy: [{ stream: { grade: { displayOrder: 'asc' } } }, { stream: { name: 'asc' } }, { id: 'asc' }],
    });
  }

  /** Remove one stream eligibility (only the row). 404 when it does not exist, 400 year not DRAFT, 409 while assignments depend on it. */
  async deleteEligibility(schoolId: string, teacherSubjectId: string, streamId: string): Promise<void> {
    const link = await fetchTeacherSubjectWithOwnership(teacherSubjectId, schoolId);
    const stream = await fetchStreamWithOwnership(streamId, schoolId);
    if (stream.grade.academicYear.status !== 'DRAFT') throw new AppError(400, DRAFT_ONLY_MESSAGE);

    await prisma.$transaction(async (tx) => {
      await assertYearDraftLocked(tx, stream.grade.academicYearId, DRAFT_ONLY_MESSAGE);
      const { gradeScope } = await lockLink(tx, teacherSubjectId);
      const row = await tx.teacherSubjectStream.findUnique({ where: { teacherSubjectId_streamId: { teacherSubjectId, streamId } } });
      if (!row) throw new AppError(404, 'This teacher subject is not eligible for this stream');
      if ((await dependentAssignments(tx, link, gradeScope, stream)) > 0) throw dependentsError();
      await tx.teacherSubjectStream.delete({ where: { id: row.id } });
    });
  }
}

export const teacherSubjectStreamService = new TeacherSubjectStreamService();
