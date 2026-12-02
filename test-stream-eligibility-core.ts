// Stream-level teacher eligibility, PURE core (no database, no server, no Python): the one eligibility rule, the generation normalizer (pinned assignments AND
// automatic allocation) and the feasibility analyzer. Run: npx tsx test-stream-eligibility-core.ts
import { EligibilityIndex } from './src/utils/teacher-eligibility.js';
import { analyzeFeasibility, type SchedulingInput } from './src/modules/timetable-feasibility/timetable-feasibility.analyzer.js';
import { normalizeProblem, type GenerationSnapshot } from './src/modules/timetable-generation/timetable-generation.normalizer.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);

// ---- the fixture: Grade 6 (no streams), Grade 11 with streams COM and SCI -----------------------------------------------------------------------------
const SCHOOL = 'school1';
const G6 = 'g6', G11 = 'g11', COM = 'com', SCI = 'sci';
const MATH = 'math';
const snapshotBase = (): GenerationSnapshot => ({
  schoolId: SCHOOL,
  academicYear: { id: 'y1', name: '2030', status: 'DRAFT' },
  schedule: { periodsPerDay: 6, workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'], periods: [1, 2, 3, 4, 5, 6].map((periodNumber) => ({ periodNumber })) },
  grades: [{ id: G6, name: 'Grade 6', displayOrder: 6 }, { id: G11, name: 'Grade 11', displayOrder: 11 }],
  streams: [{ id: COM, gradeId: G11, name: 'Commerce', code: 'COM' }, { id: SCI, gradeId: G11, name: 'Science', code: 'SCI' }],
  sections: [
    { id: 's6a', gradeId: G6, streamId: null, name: 'A', code: 'A' },
    { id: 's11c', gradeId: G11, streamId: COM, name: 'A', code: 'A' },
    { id: 's11s', gradeId: G11, streamId: SCI, name: 'A', code: 'A' },
  ],
  subjects: [{ id: MATH, name: 'Maths', code: 'MATH', schoolId: SCHOOL }],
  requirements: [
    { id: 'r6', gradeId: G6, streamId: null, subjectId: MATH, periodsPerWeek: 4 },
    { id: 'r11c', gradeId: G11, streamId: COM, subjectId: MATH, periodsPerWeek: 4 },
    { id: 'r11s', gradeId: G11, streamId: SCI, subjectId: MATH, periodsPerWeek: 4 },
  ],
  assignments: [],
  teachers: ['tWhole', 'tCom', 'tSci', 'tBoth', 'tMixed', 'tAll', 'tNone'].map((id) => ({ id, schoolId: SCHOOL, name: id, isActive: true })),
  teacherSubjects: [],
  timingEvents: [],
});
const link = (teacherId: string, over: { gradeIds?: string[]; streamIds?: string[]; allGrades?: boolean } = {}) => ({ teacherId, subjectId: MATH, gradeIds: over.gradeIds ?? [], ...(over.streamIds ? { streamIds: over.streamIds } : {}), ...(over.allGrades ? { allGrades: true } : {}) });
const issue = (r: ReturnType<typeof normalizeProblem>, code: string) => (r.ok ? [] : r.issues.filter((i) => i.code === code));
const teacherOf = (r: ReturnType<typeof normalizeProblem>, sectionId: string): string | undefined => (r.ok ? r.problem.core.assignments.find((a) => a.sectionId === sectionId)?.teacherId : undefined);

async function main(): Promise<void> {
  section('1. The eligibility rule (EligibilityIndex)');
  {
    const idx = new EligibilityIndex([
      link('tWhole', { gradeIds: [G6, G11] }),
      link('tCom', { streamIds: [COM] }),
      link('tBoth', { streamIds: [COM, SCI] }),
      link('tMixed', { gradeIds: [G6], streamIds: [COM] }),
      link('tAll', { allGrades: true }),
    ]);
    check('whole-grade eligibility of Grade 11 covers Commerce AND Science', idx.covers('tWhole', MATH, G11, COM) && idx.covers('tWhole', MATH, G11, SCI));
    check('whole-grade eligibility of Grade 6 covers its unstreamed sections', idx.covers('tWhole', MATH, G6, null));
    check('a Commerce-only teacher covers Commerce', idx.covers('tCom', MATH, G11, COM));
    check('a Commerce-only teacher does NOT cover Science', !idx.covers('tCom', MATH, G11, SCI));
    check('a Commerce-only teacher does NOT cover the unstreamed Grade 6', !idx.covers('tCom', MATH, G6, null));
    check('a stream row never covers a section without a stream (grade-wide question)', !idx.coversGrade('tCom', MATH, G11));
    check('both streams selected: covers Commerce and Science', idx.covers('tBoth', MATH, G11, COM) && idx.covers('tBoth', MATH, G11, SCI));
    check('mixed: whole Grade 6 + Commerce of Grade 11 only', idx.covers('tMixed', MATH, G6, null) && idx.covers('tMixed', MATH, G11, COM) && !idx.covers('tMixed', MATH, G11, SCI));
    check('ALL_GRADES covers everything', idx.covers('tAll', MATH, G11, SCI) && idx.covers('tAll', MATH, G6, null));
    check('no link: covers nothing', !idx.hasLink('tNone', MATH) && !idx.covers('tNone', MATH, G6, null));
    check('a link for another subject does not leak', !idx.covers('tWhole', 'other', G6, null));
    check('usesStreams is true only when a stream row exists', idx.usesStreams && !new EligibilityIndex([link('tWhole', { gradeIds: [G6] })]).usesStreams);
  }

  section('2. Pinned (explicit) assignments are validated against the section\'s stream');
  {
    const run = (teacherId: string, sectionId: string, requirementId: string, links: ReturnType<typeof link>[]) =>
      normalizeProblem({ ...snapshotBase(), teacherSubjects: [...links, link('tAll', { allGrades: true })], assignments: [{ id: 'a1', sectionId, subjectRequirementId: requirementId, teacherId }] }); // tAll teaches the sections that are not pinned
    check('Commerce-only teacher pinned to Commerce: accepted', teacherOf(run('tCom', 's11c', 'r11c', [link('tCom', { streamIds: [COM] })]), 's11c') === 'tCom');
    const bad = run('tCom', 's11s', 'r11s', [link('tCom', { streamIds: [COM] })]);
    check('Commerce-only teacher pinned to SCIENCE: rejected (TEACHER_NOT_ELIGIBLE)', !bad.ok && issue(bad, 'TEACHER_NOT_ELIGIBLE').length === 1);
    check('  ...and the problem is worded and detailed as a STREAM problem (streamId)', (issue(bad, 'TEACHER_NOT_ELIGIBLE')[0]?.details as { streamId?: string } | undefined)?.streamId === SCI && /stream/.test(issue(bad, 'TEACHER_NOT_ELIGIBLE')[0]?.message ?? ''));
    check('Science-only teacher pinned to Science: accepted', teacherOf(run('tSci', 's11s', 'r11s', [link('tSci', { streamIds: [SCI] })]), 's11s') === 'tSci');
    check('Science-only teacher pinned to COMMERCE: rejected', !run('tSci', 's11c', 'r11c', [link('tSci', { streamIds: [SCI] })]).ok);
    check('whole-grade teacher pinned to Science: accepted (a grade row covers every stream)', teacherOf(run('tWhole', 's11s', 'r11s', [link('tWhole', { gradeIds: [G11] })]), 's11s') === 'tWhole');
    check('whole-grade teacher pinned to Commerce: accepted', teacherOf(run('tWhole', 's11c', 'r11c', [link('tWhole', { gradeIds: [G11] })]), 's11c') === 'tWhole');
    check('Grade 6 (unstreamed): a grade row works exactly as before', teacherOf(run('tWhole', 's6a', 'r6', [link('tWhole', { gradeIds: [G6] })]), 's6a') === 'tWhole');
    const legacy = run('tNone', 's6a', 'r6', [link('tNone', { gradeIds: [G11] })]);
    check('legacy wording unchanged: no stream rows at all -> "subject and grade", no streamId detail', !legacy.ok && /subject and grade/.test(issue(legacy, 'TEACHER_NOT_ELIGIBLE')[0]?.message ?? '') && (issue(legacy, 'TEACHER_NOT_ELIGIBLE')[0]?.details as { streamId?: string } | undefined)?.streamId === undefined);
    check('mixed teacher: Grade 6 whole + Commerce stream accepted, Science refused', teacherOf(run('tMixed', 's6a', 'r6', [link('tMixed', { gradeIds: [G6], streamIds: [COM] })]), 's6a') === 'tMixed' && !run('tMixed', 's11s', 'r11s', [link('tMixed', { gradeIds: [G6], streamIds: [COM] })]).ok);
  }

  section('3. Automatic allocation never gives a section to a teacher of the wrong stream');
  {
    // only a Commerce teacher and a Science teacher exist for Grade 11; Grade 6 has a whole-grade teacher
    const links = [link('tCom', { streamIds: [COM] }), link('tSci', { streamIds: [SCI] }), link('tWhole', { gradeIds: [G6] })];
    const r = normalizeProblem({ ...snapshotBase(), teacherSubjects: links });
    check('allocation succeeds', r.ok, JSON.stringify(r.ok ? '' : r.issues));
    check('Commerce section -> the Commerce teacher', teacherOf(r, 's11c') === 'tCom', String(teacherOf(r, 's11c')));
    check('Science section -> the Science teacher', teacherOf(r, 's11s') === 'tSci', String(teacherOf(r, 's11s')));
    check('Grade 6 section -> the whole-grade Grade 6 teacher', teacherOf(r, 's6a') === 'tWhole');
    // exhaustive: with every combination of single-stream teachers the wrong one is never chosen
    let wrong = 0;
    for (const order of [['tCom', 'tSci'], ['tSci', 'tCom']]) {
      const rr = normalizeProblem({ ...snapshotBase(), teachers: [...snapshotBase().teachers].sort(() => 0), teacherSubjects: [link(order[0]!, { streamIds: [order[0] === 'tCom' ? COM : SCI] }), link(order[1]!, { streamIds: [order[1] === 'tCom' ? COM : SCI] }), link('tWhole', { gradeIds: [G6] })] });
      if (teacherOf(rr, 's11c') === 'tSci' || teacherOf(rr, 's11s') === 'tCom') wrong++;
    }
    check('regardless of the order the links are listed in, the wrong stream\'s teacher is never chosen', wrong === 0);

    const onlyCom = normalizeProblem({ ...snapshotBase(), teacherSubjects: [link('tCom', { streamIds: [COM] }), link('tWhole', { gradeIds: [G6] })] });
    check('only a Commerce teacher for Grade 11: generation is REFUSED, because Science has nobody (NO_ELIGIBLE_TEACHER)', !onlyCom.ok && issue(onlyCom, 'NO_ELIGIBLE_TEACHER').length === 1);
    const noEl = issue(onlyCom, 'NO_ELIGIBLE_TEACHER')[0];
    check('  ...naming the requirement of the SCIENCE stream, worded for the stream', noEl?.entity?.id === 'r11s' && (noEl?.details as { streamId?: string }).streamId === SCI && /in this stream/.test(noEl?.message ?? ''));
    const onlySci = normalizeProblem({ ...snapshotBase(), teacherSubjects: [link('tSci', { streamIds: [SCI] }), link('tWhole', { gradeIds: [G6] })] });
    check('only a Science teacher for Grade 11: refused for COMMERCE', !onlySci.ok && issue(onlySci, 'NO_ELIGIBLE_TEACHER')[0]?.entity?.id === 'r11c');
    const both = normalizeProblem({ ...snapshotBase(), teacherSubjects: [link('tBoth', { streamIds: [COM, SCI] }), link('tWhole', { gradeIds: [G6] })] });
    check('a teacher with BOTH streams selected can take both (and fits: 4 + 4 periods)', both.ok && teacherOf(both, 's11c') === 'tBoth' && teacherOf(both, 's11s') === 'tBoth');
    const whole = normalizeProblem({ ...snapshotBase(), teacherSubjects: [link('tWhole', { gradeIds: [G6, G11] })] });
    check('a whole-grade teacher covers every stream of the grade and Grade 6', whole.ok && ['s6a', 's11c', 's11s'].every((s) => teacherOf(whole, s) === 'tWhole'));
    const legacy = normalizeProblem({ ...snapshotBase(), teacherSubjects: [link('tWhole', { gradeIds: [G6, G11] }), link('tAll', { allGrades: true })] });
    check('existing grade-level data (no stream rows at all) allocates exactly as before', legacy.ok);
    const nobody = normalizeProblem({ ...snapshotBase(), teacherSubjects: [link('tWhole', { gradeIds: [G6] })] });
    check('legacy message unchanged when no stream eligibility exists anywhere ("subject and grade")', !nobody.ok && /subject and grade/.test(issue(nobody, 'NO_ELIGIBLE_TEACHER')[0]?.message ?? '') && (issue(nobody, 'NO_ELIGIBLE_TEACHER')[0]?.details as { streamId?: string }).streamId === undefined);
  }

  section('4. Feasibility reports the correct eligibility problem');
  {
    const analyze = (links: ReturnType<typeof link>[], assignments: GenerationSnapshot['assignments'] = []) => analyzeFeasibility({ ...snapshotBase(), teacherSubjects: links, assignments } as SchedulingInput);
    const codes = (rep: ReturnType<typeof analyze>) => rep.errors.map((e) => e.code);
    const onlyCom = analyze([link('tCom', { streamIds: [COM] }), link('tWhole', { gradeIds: [G6] })]);
    const noEl = onlyCom.errors.find((e) => e.code === 'NO_ELIGIBLE_TEACHER');
    check('Science has no eligible teacher -> NO_ELIGIBLE_TEACHER for the Science group, NOT_READY', onlyCom.status === 'NOT_READY' && !!noEl && /Science/.test(noEl.entity.label) && /stream/.test(noEl.message) && (noEl.details as { streamId?: string }).streamId === SCI, JSON.stringify(noEl));
    check('  ...and Commerce (which has a teacher) is NOT reported', onlyCom.errors.filter((e) => e.code === 'NO_ELIGIBLE_TEACHER').length === 1);
    const ready = analyze([link('tCom', { streamIds: [COM] }), link('tSci', { streamIds: [SCI] }), link('tWhole', { gradeIds: [G6] })]);
    check('one teacher per stream -> READY', ready.status === 'READY', JSON.stringify(ready.errors.map((e) => e.code)));
    check('  ...the breakdown has one row per stream of Grade 11, each with exactly 1 eligible teacher', ready.breakdown.subjectGroups.filter((g) => g.gradeId === G11).length === 2 && ready.breakdown.subjectGroups.filter((g) => g.gradeId === G11).every((g) => g.eligibleTeacherCount === 1 && g.streamId !== undefined));
    const bad = analyze([link('tCom', { streamIds: [COM] }), link('tSci', { streamIds: [SCI] }), link('tWhole', { gradeIds: [G6] })], [{ id: 'a', sectionId: 's11s', subjectRequirementId: 'r11s', teacherId: 'tCom' }]);
    const e = bad.errors.find((x) => x.code === 'ASSIGNED_TEACHER_NOT_ELIGIBLE');
    check('a Commerce teacher pinned to Science -> ASSIGNED_TEACHER_NOT_ELIGIBLE with reason NOT_ELIGIBLE_FOR_STREAM', !!e && (e.details as { reason?: string }).reason === 'NOT_ELIGIBLE_FOR_STREAM' && (e.details as { streamId?: string }).streamId === SCI, JSON.stringify(e));
    const pooled = analyze([link('tBoth', { streamIds: [COM, SCI] }), link('tWhole', { gradeIds: [G6] })]);
    check('one teacher shared by both streams (8 periods): capacity is fine, READY', pooled.status === 'READY', JSON.stringify(pooled.errors.map((x) => x.code)));
    const legacy = analyze([link('tWhole', { gradeIds: [G6, G11] })]);
    check('legacy data (grade rows only): READY, and the breakdown stays per grade (no streamId on any row)', legacy.status === 'READY' && legacy.breakdown.subjectGroups.every((g) => g.streamId === undefined), JSON.stringify(legacy.errors.map((x) => x.code)));
    const legacyBad = analyze([link('tWhole', { gradeIds: [G6] })]);
    check('legacy wording unchanged for a grade with no eligible teacher ("subject and grade", no streamId detail)', legacyBad.errors.some((x) => x.code === 'NO_ELIGIBLE_TEACHER' && /subject and grade/.test(x.message) && (x.details as { streamId?: string }).streamId === undefined));
    const noLink = analyze([link('tWhole', { gradeIds: [G6, G11] })], [{ id: 'a', sectionId: 's6a', subjectRequirementId: 'r6', teacherId: 'tNone' }]);
    check('a pinned teacher without any link: reason NO_TEACHER_SUBJECT (unchanged)', noLink.errors.some((x) => x.code === 'ASSIGNED_TEACHER_NOT_ELIGIBLE' && (x.details as { reason?: string }).reason === 'NO_TEACHER_SUBJECT'));
    void codes;
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
