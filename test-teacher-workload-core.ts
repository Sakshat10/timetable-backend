// Teacher workload capacity, PURE core (no database, no server, no Python): the capacity rule, the allocator, the feasibility analyzer (SHARED capacity across subject
// groups, no double counting, stream eligibility, no-eligible-teacher) and the generation normalizer (per-teacher weeklyCapacity, never over the maximum).
// Run: npx tsx test-teacher-workload-core.ts
import { HARD_MAX_WEEKLY_PERIODS, DEFAULT_MAX_WEEKLY_PERIODS, effectiveMaxWeeklyPeriods, isValidWeeklyLimit, weeklyCapacityOf } from './src/utils/teacher-capacity.js';
import { allocateTeachers } from './src/modules/timetable-feasibility/teacher-allocator.js';
import { analyzeFeasibility, type SchedulingInput } from './src/modules/timetable-feasibility/timetable-feasibility.analyzer.js';
import { normalizeProblem, type GenerationSnapshot } from './src/modules/timetable-generation/timetable-generation.normalizer.js';
import { resolveLocks } from './src/modules/timetable-generation/timetable-generation.locks.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);

// ---- fixture: school week of 5 days x 8 periods = 40 slots; grades 9..12 (one section each), Biology and Maths ----------------------------------------------
const SCHOOL = 'school1';
const BIO = 'bio', MATH = 'math';
const GRADES = ['g9', 'g10', 'g11', 'g12'];
type Teacher = GenerationSnapshot['teachers'][number];
const teacher = (id: string, maxWeeklyPeriods: number | null = null, over: Partial<Teacher> = {}): Teacher => ({ id, schoolId: SCHOOL, name: id, isActive: true, maxWeeklyPeriods, ...over });
function base(o: { bioPeriods: number; teachers: Teacher[]; links?: GenerationSnapshot['teacherSubjects']; assignments?: GenerationSnapshot['assignments']; extraRequirements?: GenerationSnapshot['requirements'] }): GenerationSnapshot {
  return {
    schoolId: SCHOOL,
    academicYear: { id: 'y1', name: '2030', status: 'DRAFT' },
    schedule: { periodsPerDay: 8, workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'], periods: Array.from({ length: 8 }, (_, i) => ({ periodNumber: i + 1 })) },
    grades: GRADES.map((id, i) => ({ id, name: `Grade ${9 + i}`, displayOrder: 9 + i })),
    streams: [],
    sections: GRADES.map((g) => ({ id: `s-${g}`, gradeId: g, streamId: null, name: 'A', code: 'A' })),
    subjects: [{ id: BIO, name: 'Biology', code: 'BIO', schoolId: SCHOOL }, { id: MATH, name: 'Maths', code: 'MATH', schoolId: SCHOOL }],
    requirements: [...GRADES.map((g) => ({ id: `r-bio-${g}`, gradeId: g, streamId: null, subjectId: BIO, periodsPerWeek: o.bioPeriods })), ...(o.extraRequirements ?? [])],
    assignments: o.assignments ?? [],
    teachers: o.teachers,
    teacherSubjects: o.links ?? o.teachers.filter((t) => t.id !== 'tNone').flatMap((t) => [{ teacherId: t.id, subjectId: BIO, gradeIds: [], allGrades: true }, { teacherId: t.id, subjectId: MATH, gradeIds: [], allGrades: true }]),
    timingEvents: [],
  };
}
const rep = (s: GenerationSnapshot) => analyzeFeasibility(s as SchedulingInput);
const pooled = (r: ReturnType<typeof rep>) => r.errors.find((e) => e.code === 'ELIGIBLE_TEACHER_CAPACITY_INSUFFICIENT' && e.details.kind === 'POOLED');

async function main(): Promise<void> {
  section('1. The capacity rule');
  check('the ceiling and the default are both the existing 32-period limit', HARD_MAX_WEEKLY_PERIODS === 32 && DEFAULT_MAX_WEEKLY_PERIODS === 32);
  check('a configured maximum is used as is', effectiveMaxWeeklyPeriods(28) === 28 && effectiveMaxWeeklyPeriods(1) === 1 && effectiveMaxWeeklyPeriods(32) === 32);
  check('not configured (null / undefined) = the default, so existing teachers are unchanged', effectiveMaxWeeklyPeriods(null) === 32 && effectiveMaxWeeklyPeriods(undefined) === 32);
  check('an out-of-range stored value is never trusted beyond the ceiling (0, -1, 33, 1.5, NaN -> default)', [0, -1, 33, 1.5, NaN].every((v) => effectiveMaxWeeklyPeriods(v) === 32));
  check('validity: whole numbers 1..32 only', isValidWeeklyLimit(1) && isValidWeeklyLimit(32) && ![0, -3, 33, 2.5, '28', null, undefined, NaN].some((v) => isValidWeeklyLimit(v)));
  check('capacity is limited by the weekly slots of the school (a 20-slot week caps a 28 maximum)', weeklyCapacityOf(28, 20) === 20 && weeklyCapacityOf(10, 20) === 10 && weeklyCapacityOf(null, 40) === 32 && weeklyCapacityOf(28, null) === 28);

  section('2. The allocator uses each teacher\'s own capacity');
  {
    const units = ['u1', 'u2', 'u3'].map((key) => ({ key, periods: 4, candidates: ['A', 'B'] }));
    const r = allocateTeachers({ units, teacherCapacity: 32, capacityByTeacher: new Map([['A', 4], ['B', 8]]), fixedLoad: new Map() });
    const load = (t: string) => [...r.assigned.values()].filter((x) => x === t).length * 4;
    check('A (max 4) gets one unit, B (max 8) gets two: nobody over their own maximum', r.unplaceable.length === 0 && load('A') <= 4 && load('B') <= 8 && r.assigned.size === 3, `A=${load('A')} B=${load('B')}`);
    const tight = allocateTeachers({ units, teacherCapacity: 32, capacityByTeacher: new Map([['A', 4], ['B', 4]]), fixedLoad: new Map() });
    check('A and B at 4 each cannot take 12 periods: one unit is reported unplaceable, none is forced', tight.unplaceable.length === 1 && tight.assigned.size === 2);
    const fixed = allocateTeachers({ units: [{ key: 'u', periods: 4, candidates: ['A'] }], teacherCapacity: 32, capacityByTeacher: new Map([['A', 10]]), fixedLoad: new Map([['A', 8]]) });
    check('fixed (explicit) load counts against the teacher\'s own maximum (8 of 10 used: 4 more does not fit)', fixed.unplaceable.length === 1);
    const legacy = allocateTeachers({ units, teacherCapacity: 4, fixedLoad: new Map() });
    check('without capacityByTeacher the uniform capacity applies exactly as before (4 each: 2 of the 3 units placed)', legacy.unplaceable.length === 1 && legacy.assigned.size === 2);
  }

  section('3. Biology: 56 periods needed, 32 available - the shortfall is 24 and a shared teacher is counted ONCE');
  {
    // A: max 28, assigned 14 (Maths in Grade 9); B: max 28, assigned 10 (Maths in Grade 10). Biology 14 periods in each of Grades 9-12 = 56.
    const extra = [{ id: 'r-math-g9', gradeId: 'g9', streamId: null, subjectId: MATH, periodsPerWeek: 14 }, { id: 'r-math-g10', gradeId: 'g10', streamId: null, subjectId: MATH, periodsPerWeek: 10 }];
    const assignments = [{ id: 'a1', sectionId: 's-g9', subjectRequirementId: 'r-math-g9', teacherId: 'A' }, { id: 'a2', sectionId: 's-g10', subjectRequirementId: 'r-math-g10', teacherId: 'B' }];
    const snap = (a: number | null, b: number | null) => base({ bioPeriods: 14, teachers: [teacher('A', a), teacher('B', b)], assignments, extraRequirements: extra });
    const r = rep(snap(28, 28));
    const teachers = Object.fromEntries(r.breakdown.teachers.map((t) => [t.id, t]));
    check('teacher A: maximum 28, assigned 14, available 14', teachers.A?.capacity === 28 && teachers.A?.assignedPeriods === 14 && teachers.A?.remainingCapacity === 14, JSON.stringify(teachers.A));
    check('teacher B: maximum 28, assigned 10, available 18', teachers.B?.capacity === 28 && teachers.B?.assignedPeriods === 10 && teachers.B?.remainingCapacity === 18, JSON.stringify(teachers.B));
    const p = pooled(r);
    check('NOT_READY with ONE pooled capacity error: the four Biology groups together need 56, their teachers have 32 left: shortfall 24', r.status === 'NOT_READY' && !!p && p.details.unassignedPeriods === 56 && p.details.remainingCapacity === 32 && p.details.shortfall === 24, JSON.stringify(p?.details).slice(0, 300));
    check('  ...no per-group error: each single grade (14) fits the 32 on its own, the problem exists only when they are added up', !r.errors.some((e) => e.code === 'ELIGIBLE_TEACHER_CAPACITY_INSUFFICIENT' && e.details.kind === 'GROUP'));
    const bio = r.breakdown.subjectCapacity.find((x) => x.subjectName === 'Biology');
    check('breakdown.subjectCapacity (Biology): demand 56, 2 eligible teachers, capacity 32 counted ONCE, shortfall 24', bio?.unassignedPeriods === 56 && bio.eligibleTeacherCount === 2 && bio.eligibleRemainingCapacity === 32 && bio.shortfall === 24 && bio.groupCount === 4, JSON.stringify(bio));
    const perGrade = r.breakdown.subjectGroups.filter((g) => g.subjectName === 'Biology');
    check('each grade row alone shows the same 32 (it is the SAME 32): summing the rows would count it four times (128)', perGrade.length === 4 && perGrade.every((g) => g.eligibleRemainingCapacity === 32) && perGrade.reduce((n, g) => n + g.eligibleRemainingCapacity, 0) === 128 && bio?.eligibleRemainingCapacity === 32);

    const raised = rep(snap(32, 32));
    const pr = pooled(raised);
    check('raising both maxima to 32 recalculates: available 18 + 22 = 40, shortfall 16 (smaller, not gone)', raised.breakdown.subjectCapacity.find((x) => x.subjectName === 'Biology')?.eligibleRemainingCapacity === 40 && pr?.details.shortfall === 16, JSON.stringify(pr?.details).slice(0, 200));
    const dflt = rep(snap(null, null));
    check('teachers with NO configured maximum behave as before (32 each): the same 40 available', dflt.breakdown.subjectCapacity.find((x) => x.subjectName === 'Biology')?.eligibleRemainingCapacity === 40);

    // smaller demand: 4 x 9 = 36. At 28/28 (32 available) it is 4 short; raising to 32/32 (40 available) makes it READY.
    const small = (a: number, b: number) => rep(base({ bioPeriods: 9, teachers: [teacher('A', a), teacher('B', b)], assignments, extraRequirements: extra }));
    const before = small(28, 28), after = small(32, 32);
    check('36 periods needed: 28/28 is NOT_READY with shortfall 4 ...', before.status === 'NOT_READY' && pooled(before)?.details.shortfall === 4, JSON.stringify(pooled(before)?.details).slice(0, 200));
    check('... and raising the two maxima to 32/32 makes it READY (no new teacher needed)', after.status === 'READY' && after.errors.length === 0, JSON.stringify(after.errors.map((e) => e.code)));
  }

  section('4. Inactive and ineligible teachers add no capacity');
  {
    const r = rep(base({ bioPeriods: 14, teachers: [teacher('A', 28), teacher('Inactive', 32, { isActive: false }), teacher('tNone', 32)], links: [{ teacherId: 'A', subjectId: BIO, gradeIds: [], allGrades: true }, { teacherId: 'Inactive', subjectId: BIO, gradeIds: [], allGrades: true }] }));
    const bio = r.breakdown.subjectCapacity.find((x) => x.subjectName === 'Biology');
    check('only the ACTIVE ELIGIBLE teacher counts (28), not the inactive eligible one nor the active ineligible one (both 32)', bio?.eligibleTeacherCount === 1 && bio.eligibleRemainingCapacity === 28 && bio.shortfall === 28, JSON.stringify(bio));
    const none = rep(base({ bioPeriods: 14, teachers: [teacher('tNone', 32)], links: [] }));
    check('no teacher eligible at all: NO_ELIGIBLE_TEACHER stays (one per grade group)', none.errors.filter((e) => e.code === 'NO_ELIGIBLE_TEACHER').length === 4);
    const bigButIneligible = rep(base({ bioPeriods: 14, teachers: [teacher('tNone', 32)], links: [{ teacherId: 'tNone', subjectId: MATH, gradeIds: [], allGrades: true }] }));
    check('a teacher eligible for ANOTHER subject only: raising their capacity does not make Biology teachable (NO_ELIGIBLE_TEACHER remains)', bigButIneligible.errors.filter((e) => e.code === 'NO_ELIGIBLE_TEACHER').length === 4 && bigButIneligible.status === 'NOT_READY');
    check('the capacity (pooled) error is NOT used for a subject nobody can teach', !none.errors.some((e) => e.code === 'ELIGIBLE_TEACHER_CAPACITY_INSUFFICIENT'));
  }

  section('5. Stream-level eligibility is respected in the shared capacity');
  {
    // Grade 11 has Commerce and Science. Teacher C is Commerce-only (and Grade 9 whole); S is Science-only. Biology 14 in every group.
    const snapshot = base({ bioPeriods: 14, teachers: [teacher('C', 28), teacher('S', 28)] });
    snapshot.streams = [{ id: 'com', gradeId: 'g11', name: 'Commerce', code: 'COM' }, { id: 'sci', gradeId: 'g11', name: 'Science', code: 'SCI' }];
    snapshot.sections = [{ id: 's-g9', gradeId: 'g9', streamId: null, name: 'A', code: 'A' }, { id: 's-com', gradeId: 'g11', streamId: 'com', name: 'C', code: 'C' }, { id: 's-sci', gradeId: 'g11', streamId: 'sci', name: 'S', code: 'S' }];
    snapshot.requirements = [{ id: 'r9', gradeId: 'g9', streamId: null, subjectId: BIO, periodsPerWeek: 14 }, { id: 'rc', gradeId: 'g11', streamId: 'com', subjectId: BIO, periodsPerWeek: 14 }, { id: 'rs', gradeId: 'g11', streamId: 'sci', subjectId: BIO, periodsPerWeek: 14 }];
    snapshot.teacherSubjects = [{ teacherId: 'C', subjectId: BIO, gradeIds: ['g9'], streamIds: ['com'] }, { teacherId: 'S', subjectId: BIO, gradeIds: [], streamIds: ['sci'] }];
    const r = rep(snapshot);
    const groups = r.breakdown.subjectGroups.filter((g) => g.subjectName === 'Biology');
    const comRow = groups.find((g) => g.streamName === 'Commerce'), sciRow = groups.find((g) => g.streamName === 'Science');
    check('Commerce group: only the Commerce teacher (C) is eligible; Science group: only S', comRow?.eligibleTeacherCount === 1 && sciRow?.eligibleTeacherCount === 1 && comRow.eligibleRemainingCapacity === 28 && sciRow.eligibleRemainingCapacity === 28);
    const bio = r.breakdown.subjectCapacity.find((x) => x.subjectName === 'Biology');
    check('subject capacity: 42 needed (3 x 14), C and S counted once each = 56 available, shortfall 0; C is shared by Grade 9 and Commerce', bio?.unassignedPeriods === 42 && bio.eligibleTeacherCount === 2 && bio.eligibleRemainingCapacity === 56 && bio.shortfall === 0, JSON.stringify(bio));
    check('...but C alone must cover Grade 9 (14) + Commerce (14) = 28: exactly her maximum, so READY', r.status === 'READY', JSON.stringify(r.errors.map((e) => e.code)));
    snapshot.teachers = [teacher('C', 20), teacher('S', 28)];
    const tight = rep(snapshot);
    check('lowering C to 20: C is the only teacher for Grade 9 AND Commerce (28 needed, 20 available): NOT_READY, and S is NOT used to cover Commerce', tight.status === 'NOT_READY' && !!pooled(tight) && pooled(tight)!.details.shortfall === 8, JSON.stringify(pooled(tight)?.details).slice(0, 220));
    check('...the pooled error does not borrow the Science teacher: its teachers list is C only', (pooled(tight)!.details.teachers as Array<{ teacherId: string }>).every((t) => t.teacherId === 'C'));
  }

  section('6. A pinned (existing) assignment above the teacher\'s own maximum is reported');
  {
    const snapshot = base({ bioPeriods: 14, teachers: [teacher('A', 10), teacher('B', 32)], assignments: [{ id: 'a1', sectionId: 's-g9', subjectRequirementId: 'r-bio-g9', teacherId: 'A' }] });
    const r = rep(snapshot);
    const e = r.errors.find((x) => x.code === 'TEACHER_CAPACITY_EXCEEDED');
    check('A (max 10) pinned to 14 periods: TEACHER_CAPACITY_EXCEEDED with the configured limit as the source', !!e && e.details.capacity === 10 && e.details.excess === 4 && e.details.limitSource === 'TEACHER_MAX' && e.details.maxWeeklyPeriods === 10 && /configured weekly maximum/.test(e.message), JSON.stringify(e?.details));
    const dflt = rep(base({ bioPeriods: 14, teachers: [teacher('A', null)], assignments: [{ id: 'a1', sectionId: 's-g9', subjectRequirementId: 'r-bio-g9', teacherId: 'A' }, { id: 'a2', sectionId: 's-g10', subjectRequirementId: 'r-bio-g10', teacherId: 'A' }, { id: 'a3', sectionId: 's-g11', subjectRequirementId: 'r-bio-g11', teacherId: 'A' }] }));
    const d = dflt.errors.find((x) => x.code === 'TEACHER_CAPACITY_EXCEEDED');
    check('an unconfigured teacher keeps the legacy message, source and details (42 > 32, MAX_WORKLOAD, no maxWeeklyPeriods)', d?.details.limitSource === 'MAX_WORKLOAD' && d.details.capacity === 32 && d.details.maxWeeklyPeriods === undefined && /32-period weekly workload limit/.test(d.message), JSON.stringify(d?.details));
  }

  section('7. Generation normalizer: each teacher\'s maximum goes to the solver and is never exceeded');
  {
    const ok = (r: ReturnType<typeof normalizeProblem>) => (r.ok ? r.problem : null);
    const load = (p: NonNullable<ReturnType<typeof ok>>, t: string) => p.core.assignments.filter((a) => a.teacherId === t).reduce((n, a) => n + a.periodsPerWeek, 0);
    const r = normalizeProblem(base({ bioPeriods: 6, teachers: [teacher('A', 12), teacher('B', 24)] }));
    const p = ok(r);
    check('normalization succeeds and the solver input carries each teacher\'s weeklyCapacity (A 12, B 24)', !!p && p.core.teachers.find((t) => t.id === 'A')?.weeklyCapacity === 12 && p.core.teachers.find((t) => t.id === 'B')?.weeklyCapacity === 24, JSON.stringify(p?.core.teachers));
    check('automatic allocation never exceeds a maximum: A <= 12, B <= 24, all 4 x 6 = 24 periods placed', !!p && load(p, 'A') <= 12 && load(p, 'B') <= 24 && load(p, 'A') + load(p, 'B') === 24, p ? `A=${load(p, 'A')} B=${load(p, 'B')}` : '');
    const short = normalizeProblem(base({ bioPeriods: 9, teachers: [teacher('A', 12), teacher('B', 20)] }));
    check('4 sections of 9 periods: A 12 holds one, B 20 holds two - the fourth fits nobody: generation input is REFUSED (TEACHER_ALLOCATION_FAILED), nothing is forced onto a teacher', !short.ok && short.issues.some((i) => i.code === 'TEACHER_ALLOCATION_FAILED'), JSON.stringify(short.ok ? '' : short.issues.map((i) => i.code)));
    const pinned = normalizeProblem(base({ bioPeriods: 14, teachers: [teacher('A', 10), teacher('B', 32)], assignments: [{ id: 'a1', sectionId: 's-g9', subjectRequirementId: 'r-bio-g9', teacherId: 'A' }] }));
    check('a pinned assignment above the teacher\'s maximum is rejected (TEACHER_OVER_CAPACITY, limit 10)', !pinned.ok && pinned.issues.some((i) => i.code === 'TEACHER_OVER_CAPACITY' && (i.details as { capacity?: number }).capacity === 10));
    const explicit = normalizeProblem(base({ bioPeriods: 9, teachers: [teacher('A', 32), teacher('B', null)] }));
    const implicit = normalizeProblem(base({ bioPeriods: 9, teachers: [teacher('A', null), teacher('B', null)] }));
    check('an EXPLICIT 32 and no configuration give the SAME solver input (same hash): configuring the default changes nothing', explicit.ok && implicit.ok && explicit.problem.inputHash === implicit.problem.inputHash);
    const lower = normalizeProblem(base({ bioPeriods: 9, teachers: [teacher('A', 20), teacher('B', null)] }));
    check('a lowered maximum changes the input hash (so existing drafts are reported stale: their configuration changed)', lower.ok && implicit.ok && lower.problem.inputHash !== implicit.problem.inputHash);
    const slots = normalizeProblem({ ...base({ bioPeriods: 3, teachers: [teacher('A', 32)] }), schedule: { periodsPerDay: 3, workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'], periods: [1, 2, 3].map((periodNumber) => ({ periodNumber })) } });
    check('a maximum above the weekly slots is capped by them (15 slots -> weeklyCapacity 15)', slots.ok && slots.problem.core.teachers.every((t) => t.weeklyCapacity <= 15), JSON.stringify(slots.ok ? slots.problem.core.teachers : slots));
  }

  section('8. Locked lessons are checked against the teacher\'s own maximum');
  {
    const assignments = [{ id: 'x1', sectionId: 's-g9', subjectRequirementId: 'r-bio-g9', teacherId: 'A', periodsPerWeek: 14 }];
    const locks = [0, 1, 2].map((i) => ({ assignmentId: 'x1', dayOfWeek: 'MONDAY', periodNumber: i + 1, sectionId: 's-g9', subjectRequirementId: 'r-bio-g9', teacherId: 'A', source: 'GENERATED' }));
    const run = (cap: number) => resolveLocks(locks as never, { assignments, workingDays: new Set(['MONDAY']), periodsPerDay: 8, teacherCapacity: 32, capacityByTeacher: new Map([['A', cap]]) });
    check('3 locked lessons exceed a maximum of 2 (LOCKED_ENTRY_CAPACITY_EXCEEDED, capacity 2)', run(2).issues.some((i) => i.code === 'LOCKED_ENTRY_CAPACITY_EXCEEDED' && (i.details as { capacity?: number }).capacity === 2));
    check('...and are fine with a maximum of 3', !run(3).issues.some((i) => i.code === 'LOCKED_ENTRY_CAPACITY_EXCEEDED'));
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
