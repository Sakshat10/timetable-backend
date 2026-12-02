/**
 * THE rule for "may this teacher teach this subject in this section". One implementation, used by feasibility, generation (automatic allocation and pinned
 * assignments), publishing and the substitution ranking; the manual assignment API applies the same rule in SQL under row locks (section-subject-teacher.service).
 *
 * A teacher-subject link covers a (grade, stream) when ANY of these holds:
 *   1. gradeScope ALL_GRADES                      -> every grade, every stream
 *   2. a teacher_subject_grades row for the grade -> the WHOLE grade, every stream of it included (unchanged meaning)
 *   3. a teacher_subject_streams row for the stream (streamId not null) -> that ONE stream, nothing else in the grade
 * A section without a stream (an unstreamed grade) can only be covered by 1 or 2.
 */
export interface EligibilityLink {
  teacherId: string;
  subjectId: string;
  /** Grades (of the year) with a whole-grade eligibility row. */
  gradeIds: string[];
  /** Streams (of the year) with a stream eligibility row. Absent: none. */
  streamIds?: string[];
  /** gradeScope ALL_GRADES. Absent means SELECTED_GRADES. */
  allGrades?: boolean;
}

export class EligibilityIndex {
  private readonly links = new Map<string, { gradeIds: Set<string>; streamIds: Set<string>; allGrades: boolean }>();

  constructor(links: readonly EligibilityLink[]) {
    for (const link of links) {
      const key = `${link.teacherId}|${link.subjectId}`;
      const entry = this.links.get(key) ?? { gradeIds: new Set<string>(), streamIds: new Set<string>(), allGrades: false };
      link.gradeIds.forEach((g) => entry.gradeIds.add(g));
      (link.streamIds ?? []).forEach((s) => entry.streamIds.add(s));
      if (link.allGrades === true) entry.allGrades = true;
      this.links.set(key, entry);
    }
  }

  /** The teacher has a teacher-subject link for the subject at all (whatever it covers). */
  hasLink(teacherId: string, subjectId: string): boolean {
    return this.links.has(`${teacherId}|${subjectId}`);
  }

  /** The whole grade is covered: ALL_GRADES or a grade row. */
  coversGrade(teacherId: string, subjectId: string, gradeId: string): boolean {
    const link = this.links.get(`${teacherId}|${subjectId}`);
    return link !== undefined && (link.allGrades || link.gradeIds.has(gradeId));
  }

  /** The (grade, stream) is covered: the whole grade, or (streamed sections only) that stream. */
  covers(teacherId: string, subjectId: string, gradeId: string, streamId: string | null): boolean {
    const link = this.links.get(`${teacherId}|${subjectId}`);
    if (!link) return false;
    return link.allGrades || link.gradeIds.has(gradeId) || (streamId !== null && link.streamIds.has(streamId));
  }

  /** The link has a stream row for one of the given streams (used to word the problem: "not eligible for this stream"). */
  hasStreamRowIn(teacherId: string, subjectId: string, streamIds: Iterable<string>): boolean {
    const link = this.links.get(`${teacherId}|${subjectId}`);
    if (!link) return false;
    for (const s of streamIds) if (link.streamIds.has(s)) return true;
    return false;
  }

  /** True when ANY link has a stream row (stream-level eligibility is in use at all). */
  get usesStreams(): boolean {
    for (const link of this.links.values()) if (link.streamIds.size > 0) return true;
    return false;
  }
}
