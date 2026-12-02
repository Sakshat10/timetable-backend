## Teacher workload capacity (real responses, captured from a throwaway school on the disposable database)

Each teacher has a **maximum number of teaching periods per week** (`maxWeeklyPeriods`). It is optional: a teacher without a configured value has the system default of **32**, which is also the
**ceiling** (the solver contract and the validators use the same limit). The limit is used by the feasibility report and by generation (the solver receives each teacher's own `weeklyCapacity`
and the validators enforce it), so no teacher is ever scheduled beyond it. Changing a limit only widens or narrows what **future** generation may do: it assigns nothing, changes no assignment
and no published timetable (existing drafts become stale, because their configuration changed).

| Field | Meaning |
|---|---|
| `maxWeeklyPeriods` | the effective maximum: the configured value, or 32 |
| `configuredMaxWeeklyPeriods` / `isDefault` | the configured value (null = not configured) |
| `assignedPeriods` | periods per week of the teacher's **explicit** section assignments in the academic year (what feasibility counts as existing load) |
| `scheduledPeriods` | lessons of the teacher in the year's **published** timetable (includes teachers the generator allocated automatically) |
| `availableCapacity` | `max(0, min(maxWeeklyPeriods, weeklySlots) - assignedPeriods)`; `weeklySlots` = days x periods per day of the year's schedule |

Capacity is **shared**: a teacher eligible for Biology in Grades 9-12 has one weekly capacity, not four. `GET /api/timetable-feasibility` computes the pooled shortfall over all subject groups
that compete for the same teachers (`ELIGIBLE_TEACHER_CAPACITY_INSUFFICIENT`, `details.kind = "POOLED"`) and `breakdown.subjectCapacity` gives, per subject, the demand against the eligible teachers'
remaining capacity with every teacher counted **once** (do not sum `breakdown.subjectGroups[].eligibleRemainingCapacity`). Only **active, eligible** teachers count (subject, grade and stream
eligibility); increasing the capacity of an ineligible teacher does not resolve `NO_ELIGIBLE_TEACHER`.

### `GET /api/teachers/{teacherId}/workload?academicYearId=` - one teacher

Response **200**:
```json
{
  "success": true,
  "message": "Teacher workload retrieved successfully",
  "data": {
    "teacherId": "8b4aafff-74b1-484e-854b-45aabae2566e",
    "name": "Teacher 0",
    "isActive": true,
    "maxWeeklyPeriods": 32,
    "configuredMaxWeeklyPeriods": null,
    "isDefault": true,
    "defaultMaxWeeklyPeriods": 32,
    "hardMaxWeeklyPeriods": 32,
    "academicYearId": "f5426986-aad3-47df-a7b5-9deac6ec32e0",
    "weeklySlots": 40,
    "assignedPeriods": 15,
    "scheduledPeriods": 0,
    "availableCapacity": 17
  }
}
```

### `PATCH /api/teachers/{teacherId}/workload` - set or clear the maximum

Request body: `{ "maxWeeklyPeriods": 28 }` (a whole number 1..32) or `{ "maxWeeklyPeriods": null }` (back to the system default). Optional query `?academicYearId=` adds that year's
`assignedPeriods` / `availableCapacity` to the answer.

Response **200** (`?academicYearId=` given):
```json
{
  "success": true,
  "message": "Teacher workload updated successfully",
  "data": {
    "teacherId": "8b4aafff-74b1-484e-854b-45aabae2566e",
    "name": "Teacher 0",
    "isActive": true,
    "maxWeeklyPeriods": 28,
    "configuredMaxWeeklyPeriods": 28,
    "isDefault": false,
    "defaultMaxWeeklyPeriods": 32,
    "hardMaxWeeklyPeriods": 32,
    "academicYearId": "f5426986-aad3-47df-a7b5-9deac6ec32e0",
    "weeklySlots": 40,
    "assignedPeriods": 15,
    "scheduledPeriods": 0,
    "availableCapacity": 13
  }
}
```

Reset to the default (`{ "maxWeeklyPeriods": null }`) - response **200**:
```json
{
  "success": true,
  "message": "Teacher workload updated successfully",
  "data": {
    "teacherId": "8b4aafff-74b1-484e-854b-45aabae2566e",
    "name": "Teacher 0",
    "isActive": true,
    "maxWeeklyPeriods": 32,
    "configuredMaxWeeklyPeriods": null,
    "isDefault": true,
    "defaultMaxWeeklyPeriods": 32,
    "hardMaxWeeklyPeriods": 32,
    "academicYearId": null,
    "weeklySlots": null,
    "assignedPeriods": null,
    "scheduledPeriods": null,
    "availableCapacity": null
  }
}
```

Zero, negative, fractional, non-numeric, above-32 values, a missing field or an unknown field - response **400**:
```json
{
  "success": false,
  "message": "Validation failed",
  "errors": {
    "maxWeeklyPeriods": [
      "maxWeeklyPeriods must be a whole number between 1 and 32, or null to use the system default"
    ]
  }
}
```

Below the workload the teacher already carries in a DRAFT or ACTIVE academic year (explicit assignments, or lessons of that year's published timetable) - response **409**, nothing changes:
```json
{
  "success": false,
  "message": "Cannot set the maximum to 14: this teacher already carries 15 periods per week in academic year \"CAP-6bb4993e\" (assigned sections). Remove or reassign that workload first, or choose at least 15."
}
```

Other errors: 401 (no session), 403 (another school's teacher or academic year), 404 (unknown teacher or year).

### `GET /api/teacher-workloads?academicYearId=` - every teacher of the school

Query: `academicYearId` (required), `isActive` (optional), `limit` (1-5000) and `offset`. Rows are in name order; `totals` are sums over the teachers in the response, each counted once.

Response **200** (trimmed to one teacher):
```json
{
  "success": true,
  "message": "Teacher workloads retrieved successfully",
  "data": {
    "academicYearId": "f5426986-aad3-47df-a7b5-9deac6ec32e0",
    "weeklySlots": 40,
    "defaultMaxWeeklyPeriods": 32,
    "hardMaxWeeklyPeriods": 32,
    "totals": {
      "teachers": 2,
      "maxWeeklyPeriods": 60,
      "assignedPeriods": 15,
      "scheduledPeriods": 0,
      "availableCapacity": 45
    },
    "teachers": [
      {
        "teacherId": "1baf28fd-01d1-401b-b018-df2d09953c16",
        "name": "Spare teacher",
        "isActive": true,
        "maxWeeklyPeriods": 32,
        "configuredMaxWeeklyPeriods": null,
        "isDefault": true,
        "defaultMaxWeeklyPeriods": 32,
        "hardMaxWeeklyPeriods": 32,
        "academicYearId": "f5426986-aad3-47df-a7b5-9deac6ec32e0",
        "weeklySlots": 40,
        "assignedPeriods": 0,
        "scheduledPeriods": 0,
        "availableCapacity": 32
      },
      "\u2026 more teachers"
    ]
  }
}
```

### Notes

- The 32-period ceiling is the system's existing weekly workload limit (also in the solver contract). Raising it needs a change in `MAX_TEACHER_PERIODS_PER_WEEK`, the Python solver contract and the migration's CHECK.
- Manual assignments (`POST /api/section-subject-teachers`) are not blocked by the limit; a teacher assigned beyond their maximum is reported by feasibility (`TEACHER_CAPACITY_EXCEEDED`) and generation refuses it (`TEACHER_OVER_CAPACITY`).
