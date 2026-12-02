## Stream-level teacher eligibility (real responses, captured from a throwaway school on the disposable database)

A teacher-subject (`teacher_subjects` row, the link between a teacher and a subject) can be eligible for:

| Case | How it is stored | Meaning |
|---|---|---|
| **Whole grade** | a `teacher_subject_grades` row (`POST /api/teacher-subjects/{id}/grades`) - **unchanged** | the subject in **every section of that grade, every stream included**. A grade without streams (Grade 6) is always whole-grade. |
| **One stream** | a `teacher_subject_streams` row (`POST /api/teacher-subjects/{id}/streams`) - **new** | the subject in the sections of **that stream only** (Grade 11 Commerce does not cover Grade 11 Science). |
| **Every grade** | `gradeScope = "ALL_GRADES"` on the link - unchanged | everything, an explicit admin choice. |
| **None** | no row of any kind | the teacher is not a candidate (and cannot be assigned). |

Rules: a stream row is **redundant** where the grade is already covered, and is refused with 409 (grade row exists, or `ALL_GRADES`). Adding a grade row later
**removes** that grade's stream rows in the same transaction (precedence: the whole grade covers more). The stream's academic year must be `DRAFT` to change anything.
Removing an eligibility that teacher assignments depend on is 409. The backend enforces the rules everywhere (manual assignments, readiness, generation,
automatic teacher allocation, publish/validation); the frontend does not have to.

Route note: the existing routes use `:teacherSubjectId`; these new ones follow them. All are under `/api`, need the session cookie, and are school-scoped (another
school's ids answer 403).

### `POST /api/teacher-subjects/{teacherSubjectId}/streams` - add one stream

Request body: `{ "streamId": "<uuid>" }`

Response **201**:
```json
{
  "success": true,
  "message": "Stream eligibility added successfully",
  "data": {
    "id": "9eef5dee-b928-429e-bdfd-62c225fa80df",
    "teacherSubjectId": "7c5b9b5f-4ec5-4fcf-82dd-ada622e2f305",
    "streamId": "542f9a06-a0e1-44e5-af8a-c7207795af25",
    "stream": {
      "id": "542f9a06-a0e1-44e5-af8a-c7207795af25",
      "name": "Commerce",
      "code": "COM",
      "gradeId": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
      "grade": {
        "id": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
        "name": "Grade 11",
        "displayOrder": 11,
        "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
      }
    },
    "createdAt": "2026-12-01T14:05:59.180Z"
  }
}
```

Errors: 400 (malformed id, or the academic year is not DRAFT), 403 (another school), 404 (unknown teacher-subject or stream), 409 (already eligible for this stream; the grade is already covered).

Duplicate - response **409**:
```json
{
  "success": false,
  "message": "This teacher subject is already eligible for this stream"
}
```

Redundant (the whole grade is already covered) - response **409**:
```json
{
  "success": false,
  "message": "This teacher subject is already eligible for the whole grade (all its streams), so a stream eligibility would be redundant. Remove the grade eligibility first to choose individual streams"
}
```

### `GET /api/teacher-subjects/{teacherSubjectId}/streams` - the stream eligibility of a link

Response **200** (newest academic year first, then grade order, then stream name):
```json
{
  "success": true,
  "message": "Stream eligibility retrieved successfully",
  "data": [
    {
      "id": "9eef5dee-b928-429e-bdfd-62c225fa80df",
      "teacherSubjectId": "7c5b9b5f-4ec5-4fcf-82dd-ada622e2f305",
      "streamId": "542f9a06-a0e1-44e5-af8a-c7207795af25",
      "stream": {
        "id": "542f9a06-a0e1-44e5-af8a-c7207795af25",
        "name": "Commerce",
        "code": "COM",
        "gradeId": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
        "grade": {
          "id": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
          "name": "Grade 11",
          "displayOrder": 11,
          "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
        }
      },
      "createdAt": "2026-12-01T14:05:59.180Z"
    }
  ]
}
```

### `GET /api/teacher-subjects/{teacherSubjectId}/eligibility` - whole grades, streams and scope in ONE answer (use this to tell the cases apart)

`wholeGrades` = grades where the teacher teaches **every** stream; `streams` = single streams; both empty and `gradeScope` `SELECTED_GRADES` = no eligibility.

Response **200**:
```json
{
  "success": true,
  "message": "Eligibility retrieved successfully",
  "data": {
    "teacherSubjectId": "7c5b9b5f-4ec5-4fcf-82dd-ada622e2f305",
    "gradeScope": "SELECTED_GRADES",
    "wholeGrades": [
      {
        "eligibilityId": "81b0039b-1778-4d52-9c86-94a65d2aa0e9",
        "gradeId": "fa121761-ad50-418f-83e6-4997173e6747",
        "gradeName": "Grade 6",
        "displayOrder": 6,
        "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
      }
    ],
    "streams": [
      {
        "eligibilityId": "9eef5dee-b928-429e-bdfd-62c225fa80df",
        "streamId": "542f9a06-a0e1-44e5-af8a-c7207795af25",
        "streamName": "Commerce",
        "streamCode": "COM",
        "gradeId": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
        "gradeName": "Grade 11",
        "displayOrder": 11,
        "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
      }
    ]
  }
}
```

### `PUT /api/teacher-subjects/{teacherSubjectId}/streams` - replace the stream eligibility of ONE academic year

Request body: `{ "academicYearId": "<uuid of a DRAFT year>", "streamIds": ["<uuid>", ...] }`. One transaction. Streams already present are kept, missing ones added, unlisted ones
removed (409 if assignments depend on a removed one). An empty list removes them all. Other academic years are never touched. Every stream must belong to the given year.

Response **200** (the year's stream eligibility after the replacement):
```json
{
  "success": true,
  "message": "Stream eligibility replaced successfully",
  "data": [
    {
      "id": "9eef5dee-b928-429e-bdfd-62c225fa80df",
      "teacherSubjectId": "7c5b9b5f-4ec5-4fcf-82dd-ada622e2f305",
      "streamId": "542f9a06-a0e1-44e5-af8a-c7207795af25",
      "stream": {
        "id": "542f9a06-a0e1-44e5-af8a-c7207795af25",
        "name": "Commerce",
        "code": "COM",
        "gradeId": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
        "grade": {
          "id": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
          "name": "Grade 11",
          "displayOrder": 11,
          "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
        }
      },
      "createdAt": "2026-12-01T14:05:59.180Z"
    },
    {
      "id": "880e94f2-1c2e-49a7-b061-e212ed92892f",
      "teacherSubjectId": "7c5b9b5f-4ec5-4fcf-82dd-ada622e2f305",
      "streamId": "ee2c4bd5-0215-4e78-a24f-49c85295b46d",
      "stream": {
        "id": "ee2c4bd5-0215-4e78-a24f-49c85295b46d",
        "name": "Science",
        "code": "SCI",
        "gradeId": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
        "grade": {
          "id": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
          "name": "Grade 11",
          "displayOrder": 11,
          "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
        }
      },
      "createdAt": "2026-12-01T14:05:59.234Z"
    }
  ]
}
```

### `DELETE /api/teacher-subjects/{teacherSubjectId}/streams/{streamId}` - remove one

Response **200**:
```json
{
  "success": true,
  "message": "Stream eligibility removed successfully",
  "data": null
}
```

Errors: 400 (year not DRAFT), 403, 404 (no such eligibility), 409 (assignments in that stream depend on it).

### `GET /api/teachers/{teacherId}/subjects` - existing endpoint, backward compatible, now also lists stream eligibility

Every existing field is unchanged. New (list response only): `streamEligibility`, the streams this link is eligible for individually (grade eligibility is **not** repeated here: it is `GET .../grades`).

Response **200**:
```json
{
  "success": true,
  "message": "Teacher subjects retrieved successfully",
  "data": [
    {
      "id": "7c5b9b5f-4ec5-4fcf-82dd-ada622e2f305",
      "teacherId": "6dc82e04-9a5e-48d0-9913-be8d30c3449a",
      "subjectId": "8a328ab8-d953-4533-8094-a045bc13dbdc",
      "type": "PRIMARY",
      "gradeScope": "SELECTED_GRADES",
      "subject": {
        "id": "8a328ab8-d953-4533-8094-a045bc13dbdc",
        "name": "Mathematics",
        "code": "MATH"
      },
      "streamEligibility": [
        {
          "streamId": "542f9a06-a0e1-44e5-af8a-c7207795af25",
          "streamName": "Commerce",
          "streamCode": "COM",
          "gradeId": "f91ef35c-1227-484e-9fbb-cfe094d10fcd",
          "gradeName": "Grade 11",
          "academicYearId": "e1bc2580-1928-4312-84a9-7810a9f0c4a1"
        }
      ],
      "createdAt": "2026-12-01T14:05:59.123Z",
      "updatedAt": "2026-12-01T14:05:59.123Z"
    }
  ]
}
```

### Manually submitted assignments are checked against the section's stream

`POST /api/section-subject-teachers` (and `PATCH`) with a teacher who is eligible for another stream of the grade only - response **400**:
```json
{
  "success": false,
  "message": "The teacher is not eligible to teach this subject for the section's stream"
}
```

### Feasibility and generation

`GET /api/timetable-feasibility`: in a grade where stream eligibility is in use, unassigned demand is checked **per stream** and `breakdown.subjectGroups` has one row per stream
(extra fields `streamId`, `streamName`); a stream without an eligible teacher is `NO_ELIGIBLE_TEACHER` (`details.streamId`), a pinned teacher of the wrong stream is
`ASSIGNED_TEACHER_NOT_ELIGIBLE` with `details.reason = "NOT_ELIGIBLE_FOR_STREAM"`. Grades without stream eligibility are reported exactly as before.
Generation (`POST /api/timetable-generations`) never gives a section to a teacher who is not eligible for its stream (automatic allocation), and refuses a pinned incompatible assignment.
