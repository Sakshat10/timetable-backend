// Date selection for the seed's cover scenarios that depend on WHERE THE SOLVER PUT a lesson (pure: no database, no clock, no I/O).
//
// An absence only creates cover requests for the lessons its teacher HAS, in the published timetable, on that weekday (src/modules/substitution/substitution.sync.ts,
// materializeAbsence). The weekdays are decided by the OR-Tools solver, not by the fixture: with several workers the seed option has no effect and there is no
// cross-machine guarantee (solver/README.md, "Reproducible mode"). A scenario that fixes both the teacher and the date can therefore end with zero lessons to cover.
// That is what happened to S2 (Vikram, the only Sanskrit teacher, on a Tuesday he did not teach): 0 cover requests, so no ASSIGNED temporary-unqualified cover.
// S3 and S8 already choose their day from the timetable; S2 does the same through pickDateWithLesson.

/** Working-day offset (seed.ts wd(n)) of the S3 "unfilled" scenario. It marks EVERY free teacher unavailable for one period of that day, which releases (AUTO_RELEASED) and
 *  then cannot refill any automatic cover on that day: no scenario that needs an ASSIGNED cover may use it. */
export const UNFILLED_SCENARIO_OFFSET = 4;

/** Where S2 looks for a Sanskrit lesson of Vikram, in preference order. 3 is the original fixed day (kept first so a timetable that suits it changes nothing).
 *  The unfilled-scenario day is excluded on purpose. 0 (today) is excluded: it belongs to the "absent today" scenario. */
export const TEMPORARY_COVER_DATE_OFFSETS = [3, 2, 1, 5, 6, 7] as const;

/** The first date, in the order given, on which the teacher has at least one lesson; null when there is none. */
export function pickDateWithLesson(dates: readonly string[], lessonsOn: (date: string) => readonly unknown[]): string | null {
  for (const date of dates) if (lessonsOn(date).length > 0) return date;
  return null;
}
