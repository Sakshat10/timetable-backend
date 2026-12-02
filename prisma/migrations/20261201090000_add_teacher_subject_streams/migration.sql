-- Stream-level teacher eligibility. ADDITIVE ONLY: one new table; teacher_subject_grades, teacher_subjects and every existing row are untouched.
-- A teacher_subject_grades row keeps its meaning (the WHOLE grade, every stream included); a row here makes the teacher-subject link eligible for ONE stream.

-- CreateTable
CREATE TABLE "teacher_subject_streams" (
    "id" TEXT NOT NULL,
    "teacherSubjectId" TEXT NOT NULL,
    "streamId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teacher_subject_streams_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "teacher_subject_streams_streamId_idx" ON "teacher_subject_streams"("streamId");

-- CreateIndex
CREATE UNIQUE INDEX "teacher_subject_streams_teacherSubjectId_streamId_key" ON "teacher_subject_streams"("teacherSubjectId", "streamId");

-- AddForeignKey
ALTER TABLE "teacher_subject_streams" ADD CONSTRAINT "teacher_subject_streams_teacherSubjectId_fkey" FOREIGN KEY ("teacherSubjectId") REFERENCES "teacher_subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_subject_streams" ADD CONSTRAINT "teacher_subject_streams_streamId_fkey" FOREIGN KEY ("streamId") REFERENCES "streams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
