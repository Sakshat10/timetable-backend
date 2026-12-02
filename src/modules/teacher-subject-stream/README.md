# Teacher subject stream (stream-level eligibility)

A teacher-subject link (teacher + subject) can be eligible for a **single stream** of a grade, for example Grade 11 Commerce but not Grade 11 Science.

| Eligibility | Stored as | Covers |
|---|---|---|
| Whole grade | `teacher_subject_grades` row (module `teacher-subject-grade`, unchanged) | every section of the grade, **every stream included**; a grade without streams is always whole-grade |
| One stream | `teacher_subject_streams` row (this module) | the sections of that stream only |
| Every grade | `gradeScope = ALL_GRADES` on the link | everything |

The rule is implemented once, in `src/utils/teacher-eligibility.ts`.

## Endpoints (all under `/api`, session required, school-scoped)

| Method and path | Purpose |
|---|---|
| `GET /teacher-subjects/:teacherSubjectId/streams` | the link's stream eligibility, with each stream's grade |
| `POST /teacher-subjects/:teacherSubjectId/streams` `{streamId}` | add one stream (201) |
| `PUT /teacher-subjects/:teacherSubjectId/streams` `{academicYearId, streamIds}` | replace the stream eligibility of one DRAFT year, atomically |
| `DELETE /teacher-subjects/:teacherSubjectId/streams/:streamId` | remove one |
| `GET /teacher-subjects/:teacherSubjectId/eligibility` | `gradeScope`, `wholeGrades` and `streams` in one answer |

## Rules

- The teacher-subject and the stream must belong to the authenticated school (another school's ids: 403; unknown: 404). The stream's academic year must be `DRAFT` (400).
- A stream row is **redundant** when the grade is already covered (a grade row, or `ALL_GRADES`): 409. Adding a grade row later **removes** that grade's stream rows in the same transaction (the whole grade takes precedence; nothing loses eligibility).
- Duplicate stream: 409. Duplicate in a `PUT` list: 400. A stream of another academic year than the one given in a `PUT`: 400. Nothing changes when any item is refused.
- Removing a stream row (or a `PUT` that drops it) is 409 while teacher assignments in that stream depend on it. Deleting a stream that still has entries is refused (record deletion).
- Locking: the year row (share), then the link row (`FOR UPDATE`), like every other eligibility change; assignment validation takes the stream row `FOR SHARE`.

## Where the rule is enforced

Manual assignment (`section-subject-teacher`), readiness (`timetable-feasibility`), generation (`timetable-generation` normalizer: pinned assignments and automatic allocation), publishing and
generation persistence (the rows are share-locked), `gradeScope` narrowing (`teacher-subject`), grade-eligibility removal (`teacher-subject-grade`) and the substitution ranking
(`substitution.evaluate`). The Python solver only receives validated tuples. The timetable editor can only move lessons.
