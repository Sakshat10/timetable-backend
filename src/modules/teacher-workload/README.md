# Teacher workload capacity

Each teacher can have a **maximum number of teaching periods per week** (`teachers.maxWeeklyPeriods`, optional). Not configured = the system default of **32**, which is also the ceiling
(`MAX_TEACHER_PERIODS_PER_WEEK`; the solver contract and the validators use the same value; a CHECK constraint keeps the column within 1..32). Existing teachers are unchanged.

The rule is implemented once, in `src/utils/teacher-capacity.ts`: capacity = `min(configured ?? 32, weekly slots of the school's schedule)`.

## Where it is used

| Place | How |
|---|---|
| `timetable-feasibility` | each teacher's own capacity for existing load, the eligible-teacher capacity checks, the pooled (max-flow) check and the automatic-allocation check; `breakdown.subjectCapacity` |
| `timetable-generation` normalizer | the same value goes to the allocator, the over-capacity check, the locks and, as `weeklyCapacity`, to the Python solver; the validator and the baseline already enforce `weeklyCapacity` per teacher, so no teacher is ever scheduled beyond their maximum |
| workload API (this module) | read, update, summaries |

## Shared capacity (no double counting)

A teacher eligible for one subject in several grades or streams has **one** weekly capacity. The feasibility report counts each teacher once: the pooled check
(`ELIGIBLE_TEACHER_CAPACITY_INSUFFICIENT`, `kind = POOLED`) works on teacher nodes with their remaining capacity, and `breakdown.subjectCapacity` gives per subject the unassigned demand
against the union of its eligible teachers' remaining capacity. Only **active, eligible** teachers count (subject, grade and stream eligibility are unchanged). Example: Biology in Grades 9-12 needs
56 periods; two teachers with maximum 28 and 14 / 10 already assigned have 14 + 18 = 32 left: shortfall 24. Raising both maxima to 32 gives 40: shortfall 16 (or none for a smaller demand).

## Endpoints (all under `/api`, session required, school-scoped)

| Method and path | Purpose |
|---|---|
| `GET /teachers/:teacherId/workload?academicYearId=` | maximum, assigned, scheduled and available periods |
| `PATCH /teachers/:teacherId/workload` `{maxWeeklyPeriods: 1..32 \| null}` | set or clear the maximum (optional `?academicYearId=` adds the year's usage to the answer) |
| `GET /teacher-workloads?academicYearId=` | the same for every teacher, with totals (each teacher counted once); `isActive`, `limit`, `offset` |

## Rules

- 0, negative, fractional, non-numeric, above 32, missing or unknown fields: 400. Another school's teacher or year: 403. Unknown: 404.
- Lowering below the workload the teacher already carries in a DRAFT or ACTIVE year (explicit assignments, or lessons of that year's published timetable): 409. COMPLETED years are history and never block.
- Raising (or clearing) a maximum is always allowed and **assigns nothing**: no assignment, eligibility or timetable changes, and generation never changes a limit.
- The teacher row is locked `FOR UPDATE` while the guard and the write run (assignment creation share-locks the same row).
- A changed limit changes the generation configuration, so existing drafts are reported stale (like any eligibility edit); published timetables are untouched.

## Not done (by design)

Manual assignments are not blocked by the limit (as before): feasibility reports `TEACHER_CAPACITY_EXCEEDED` and generation refuses `TEACHER_OVER_CAPACITY`. Teacher unavailability is a substitution concept and is not part of generation capacity.
