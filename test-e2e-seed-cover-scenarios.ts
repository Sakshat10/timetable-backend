// The disposable dashboard seed (e2e/dashboard/seed.ts) must end with an ASSIGNED temporary-unqualified cover. That scenario (S2: Vikram, the only Sanskrit teacher) only
// produces covers if he HAS a lesson on the chosen day, and the weekdays are the solver's decision. This checks, without a database:
//   1. the date helper (e2e/dashboard/lib/cover-scenarios.ts): it moves S2 to a day with a lesson, and fails loudly when there is none;
//   2. the real pure allocator rules behind the category (a free non-Sanskrit teacher becomes a temporary unqualified cover; none without allowTemporaryCover; none
//      at all without a lesson) and why the S3 "unfilled" day must never carry S2;
//   3. seed.ts uses the helper, and its final validator still REQUIRES the category (it was not weakened).
//
// DATABASE-FREE: nothing imported here reaches Prisma or the network, DATABASE_URL is removed first, no .env is read, no backend is started.
// Run: npx tsx test-e2e-seed-cover-scenarios.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

delete process.env.DATABASE_URL;

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);

async function main(): Promise<void> {
  const { pickDateWithLesson, TEMPORARY_COVER_DATE_OFFSETS, UNFILLED_SCENARIO_OFFSET } = await import('./e2e/dashboard/lib/cover-scenarios.js');
  const { adjacency } = await import('./src/modules/substitution/substitution.core.js');
  const { allocateDay } = await import('./src/modules/substitution/substitution.allocator.js');
  type AllocTeacher = import('./src/modules/substitution/substitution.allocator.js').AllocTeacher;
  type AssignedDecision = import('./src/modules/substitution/substitution.allocator.js').AssignedDecision;

  // A fixed anchor (a Thursday) so the working-day offsets are the same on every machine: wd(n) = the n-th working day after it, like seed.ts.
  const WD: Record<number, { date: string; day: string }> = {
    1: { date: '2026-12-11', day: 'FRIDAY' }, 2: { date: '2026-12-14', day: 'MONDAY' }, 3: { date: '2026-12-15', day: 'TUESDAY' }, 4: { date: '2026-12-16', day: 'WEDNESDAY' },
    5: { date: '2026-12-17', day: 'THURSDAY' }, 6: { date: '2026-12-18', day: 'FRIDAY' }, 7: { date: '2026-12-21', day: 'MONDAY' },
  };
  const wd = (n: number): string => WD[n]!.date;
  const dayOf = (date: string): string => Object.values(WD).find((x) => x.date === date)!.day;
  /** Vikram's lessons for a timetable that puts his 6 Sanskrit lessons (3 in each of two sections, as in the seed) on the given weekdays. */
  const vikramOn = (weekdays: string[]) => (date: string): Array<{ dayOfWeek: string }> => weekdays.filter((d) => d === dayOf(date)).map((dayOfWeek) => ({ dayOfWeek }));
  const offsets: number[] = [...TEMPORARY_COVER_DATE_OFFSETS];
  const dates = offsets.map(wd);

  section('1. pickDateWithLesson');
  {
    check('returns the first date, in the order given, that has a lesson', pickDateWithLesson(['a', 'b', 'c'], (d) => (d === 'b' || d === 'c' ? [1] : [])) === 'b');
    check('returns null when no date has a lesson', pickDateWithLesson(['a', 'b'], () => []) === null);
    check('returns null for no candidates', pickDateWithLesson([], () => [1]) === null);
    let asked = 0;
    pickDateWithLesson(['a', 'b', 'c'], () => { asked++; return [1]; });
    check('stops at the first match (does not scan the rest)', asked === 1, String(asked));
  }

  section('2. the candidate days');
  {
    check('the original fixed day (wd(3)) is tried first, so a timetable that suits it changes nothing', offsets[0] === 3);
    check('the S3 unfilled-scenario day is never a candidate (it would release the automatic cover)', !offsets.includes(UNFILLED_SCENARIO_OFFSET) && UNFILLED_SCENARIO_OFFSET === 4);
    check('today (wd(0), the "absent today" scenario) is not a candidate', !offsets.includes(0));
    check('every candidate is distinct and in the seed\'s wd(1)..wd(7) range', new Set(offsets).size === offsets.length && offsets.every((n) => n >= 1 && n <= 7));
    check('together the candidates cover 4 of the 5 weekdays (only the unfilled day\'s weekday is left out)', new Set(dates.map(dayOf)).size === 4 && !dates.map(dayOf).includes(dayOf(WD[UNFILLED_SCENARIO_OFFSET]!.date)));
  }

  section('3. the failure and the fix on synthetic timetables');
  {
    // Old behaviour: the fixed day wd(3) (a Tuesday). A timetable with no Tuesday lesson gives that absence nothing to cover.
    const noTuesday = vikramOn(['MONDAY', 'MONDAY', 'THURSDAY', 'FRIDAY', 'FRIDAY', 'FRIDAY']);
    check('FAILURE REPLAYED: with no Tuesday lesson, the fixed date wd(3) has 0 lessons to cover', noTuesday(wd(3)).length === 0);
    check('the fix moves S2 to the next candidate that has a lesson (Monday, wd(2))', pickDateWithLesson(dates, noTuesday) === wd(2));
    const tuesday = vikramOn(['TUESDAY', 'WEDNESDAY', 'THURSDAY']);
    check('a timetable that does suit the fixed day keeps it (wd(3))', pickDateWithLesson(dates, tuesday) === wd(3));
    check('only the unfilled day\'s weekday (Wednesday): no usable day, so the seed must stop with a clear error, not record an empty absence', pickDateWithLesson(dates, vikramOn(['WEDNESDAY', 'WEDNESDAY'])) === null);
    const lateOnly = vikramOn(['THURSDAY']);
    check('a Thursday-only timetable is found through wd(5)', pickDateWithLesson(dates, lateOnly) === wd(5));
  }

  section('4. the real allocator rules behind the category (pure core, unchanged)');
  {
    const SAN = 'san', G8 = 'g8';
    const t = (id: string, extra: Partial<AllocTeacher> = {}): AllocTeacher => ({
      id, name: id, isActive: true, absentPeriods: new Set(), unavailablePeriods: new Set(), lessonPeriods: new Set(), teachingPeriods: new Set(), coveringPeriods: new Set(),
      weeklyLoad: 0, recentCovers: 0, basisBySubject: new Map(), gradeEligible: new Set(), ...extra,
    });
    // Vikram: the only Sanskrit teacher, absent in period 4. Everyone else has no basis for Sanskrit (no link, no Sanskrit lesson in the timetable).
    const vikram = t('vikram', { basisBySubject: new Map([[SAN, 'PRIMARY_LINK' as const]]), absentPeriods: new Set([4]), lessonPeriods: new Set([4]) });
    const staff = (...others: AllocTeacher[]) => [vikram, ...others];
    const lesson = { id: 'c1', sectionId: 's1', period: 4, subjectId: SAN, gradeId: G8, absentTeacherId: 'vikram', yearId: 'y' };
    const world = (teachers: AllocTeacher[], allowTemporaryCover = true) => ({ teachers, continues: () => adjacency(7, [3]), allowTemporaryCover });
    const assignedOf = (d: ReturnType<typeof allocateDay>): AssignedDecision[] => d.filter((x): x is AssignedDecision => x.kind === 'ASSIGN');

    const ok = allocateDay(world(staff(t('neha'), t('rahul'))), [lesson]);
    check('a free teacher with no Sanskrit basis is assigned, and recorded as TEMPORARY UNQUALIFIED (the category the validator counts)', assignedOf(ok).length === 1 && assignedOf(ok)[0]!.temporaryUnqualified === true && assignedOf(ok)[0]!.option.basis === null);
    check('...and never Vikram himself', assignedOf(ok)[0]!.option.teacherId !== 'vikram');
    const denied = allocateDay(world(staff(t('neha'), t('rahul')), false), [lesson]);
    check('with allowTemporaryCover off nothing is assigned (UNFILLED NO_QUALIFIED_TEACHER): the seed relies on the default, true', denied.length === 1 && denied[0]!.kind === 'UNFILLED' && (denied[0] as { code: string }).code === 'NO_QUALIFIED_TEACHER');
    check('NO LESSON, NO COVER: an absence on a day Vikram does not teach creates no lesson to allocate, so nothing can be assigned', allocateDay(world(staff(t('neha'))), []).length === 0);
    const everyoneBusy = allocateDay(world(staff(t('neha', { unavailablePeriods: new Set([4]) }), t('rahul', { unavailablePeriods: new Set([4]) }))), [lesson]);
    check('why S2 must not share the S3 day: with every free teacher unavailable the same lesson is UNFILLED, not assigned', everyoneBusy.length === 1 && everyoneBusy[0]!.kind === 'UNFILLED' && (everyoneBusy[0] as { code: string }).code === 'NO_AVAILABLE_TEACHER');
  }

  section('5. seed.ts uses the helper and its validator still requires the category');
  {
    const source = readFileSync(join(process.cwd(), 'e2e/dashboard/seed.ts'), 'utf8');
    check('seed.ts loads the date helper dynamically, after the guard (the harness guard stays its only static import)', /await import\('\.\/lib\/cover-scenarios\.js'\)/.test(source) && !/^import\s[^\n]*cover-scenarios/m.test(source) && source.indexOf("await import('./lib/cover-scenarios.js')") > source.indexOf('assertDisposableUrl(process.env.DATABASE_URL)'));
    check('S2 chooses its date from Vikram\'s lessons in the published version', /pickDateWithLesson\(TEMPORARY_COVER_DATE_OFFSETS\.map\(wd\), \(d\) => lessonsOf\('vikram', d\)\)/.test(source));
    check('no fixed-date S2 absence remains', !/createAbsence\('temporarySanskrit', 'vikram', wd\(/.test(source));
    check('S2 stops with a clear message when Vikram has no lesson on any candidate day', /S2: Vikram has no lesson on any candidate working day/.test(source));
    check('S2 checks its own allocation produced a temporary unqualified cover', /temporaryUnqualifiedCovers \?\? 0\) < 1/.test(source));
    check('the S3 unfilled scenario uses the shared constant, so S2 and S3 cannot drift onto one day', /const date = wd\(UNFILLED_SCENARIO_OFFSET\)/.test(source));
    const validator = source.match(/add\('covers ASSIGNED temporary unqualified',[^\n]*\n/)?.[0] ?? '';
    check('the validator line is unchanged: counts ASSIGNED covers with temporaryUnqualified', /count\(`SELECT count\(\*\) AS n FROM "cover_requests" WHERE "status" = 'ASSIGNED' AND "temporaryUnqualified"`\)\);/.test(validator), validator.trim());
    check('...and the category is REQUIRED (no optional flag)', !/, false\);/.test(validator) && /const add = \(name: string, value: number, required = true\)/.test(source));
    check('...and a missing required category still ends the seed with exit code 1', /if \(missing > 0\) \{ console\.error\(.*process\.exit\(1\); \}/.test(source));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((error) => { console.error(error); process.exit(1); });
