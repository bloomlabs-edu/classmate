/**
 * tests/services/checkpointRevisedDeadline.test.js
 *
 * Absence-Aware Notebook Submission Checkpoints — Task 2 (2026-11-29):
 * making `revisedDueDate` functional. Covers
 * services/checkpointService.js's computeRevisedDueDate(), the
 * revised-deadline computation now built into markAbsent(), and
 * isRevisedDeadlinePassed() — the "explicit and enforceable" signal for
 * an open absence, kept deliberately separate from isLate() (see that
 * function's own comment on why an eventual on-return submission is
 * never retroactively penalized against this date).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClassroom } from '../../js/models/Classroom.js';
import * as timetableService from '../../js/services/timetableService.js';
import * as schoolCalendarService from '../../js/services/schoolCalendarService.js';
import * as checkpointService from '../../js/services/checkpointService.js';

// Real dates: Mon 2026-02-02 .. Fri 2026-02-06, Sat 02-07, Sun 02-08, Mon 02-09.
const MONDAY = '2026-02-02';
const TUESDAY = '2026-02-03';
const WEDNESDAY = '2026-02-04';
const THURSDAY = '2026-02-05';
const FRIDAY = '2026-02-06';
const SATURDAY = '2026-02-07';
const SUNDAY = '2026-02-08';
const NEXT_MONDAY = '2026-02-09';
const NEXT_TUESDAY = '2026-02-10';

/** A classroom with a real Mon-Fri working-day pattern configured -- without this, no weekday is "normally working" and getNextWorkingDate() can never resolve a date at all (see schoolCalendarService.js's own isNormallyWorkingWeekday()). */
function classroomWithWeekdayPattern() {
  const classroom = createClassroom({ id: 'c1', schoolName: 'A School', gradeSection: 'Grade 8' });
  timetableService.setPeriods(classroom, [{ periodNumber: 1, startTime: '09:00', endTime: '09:45' }]);
  [1, 2, 3, 4, 5].forEach((weekday) => {
    timetableService.upsertSlot(classroom, { weekday, periodNumber: 1, subjectId: 'mathematics' });
  });
  return classroom;
}

function buildCheckpoint(classroom, dueDate = TUESDAY) {
  return checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-01-01', dueDate });
}

// ---------------------------------------------------------------------
// computeRevisedDueDate
// ---------------------------------------------------------------------

test('computeRevisedDueDate: an ordinary weekday absence resolves to the very next day', () => {
  const classroom = classroomWithWeekdayPattern();
  assert.equal(checkpointService.computeRevisedDueDate(classroom, TUESDAY), WEDNESDAY);
});

test('computeRevisedDueDate: a Friday absence skips the weekend, resolving to the following Monday', () => {
  const classroom = classroomWithWeekdayPattern();
  assert.equal(checkpointService.computeRevisedDueDate(classroom, FRIDAY), NEXT_MONDAY);
});

test('computeRevisedDueDate: a holiday exception the day after the absence is skipped too', () => {
  const classroom = classroomWithWeekdayPattern();
  schoolCalendarService.setHolidayException(classroom, WEDNESDAY, 'School holiday');
  assert.equal(checkpointService.computeRevisedDueDate(classroom, TUESDAY), THURSDAY, 'Wednesday is a holiday -- the next REAL working day is Thursday');
});

test('computeRevisedDueDate: no absence date at all returns null, never a fabricated date', () => {
  const classroom = classroomWithWeekdayPattern();
  assert.equal(checkpointService.computeRevisedDueDate(classroom, null), null);
});

test('computeRevisedDueDate: a classroom with no working-day pattern configured at all returns null, never a crash or a fabricated date', () => {
  const classroom = createClassroom({ id: 'c1', schoolName: 'A School', gradeSection: 'Grade 8' });
  assert.doesNotThrow(() => checkpointService.computeRevisedDueDate(classroom, TUESDAY));
  assert.equal(checkpointService.computeRevisedDueDate(classroom, TUESDAY), null);
});

// ---------------------------------------------------------------------
// markAbsent -- revisedDueDate now stored on the record
// ---------------------------------------------------------------------

test('markAbsent: stores a real, computed revisedDueDate on the record, accounting for the weekend', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: FRIDAY, actingUid: 'teacher1' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.revisedDueDate, NEXT_MONDAY);
});

test('markAbsent: original checkpoint.dueDate is never touched by computing a revised deadline', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, TUESDAY);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY });

  assert.equal(checkpoint.dueDate, TUESDAY, 'the original deadline must be preserved exactly, never overwritten');
});

test('markAbsent: marking absent again later moves the revised deadline forward -- "absent again" without any daily polling', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });
  let record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.revisedDueDate, WEDNESDAY);

  // Teacher checks in again Thursday: still absent.
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: THURSDAY, actingUid: 'teacher1' });
  record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.revisedDueDate, FRIDAY, 'the deadline must continue moving forward from the latest known absence date');
});

test('markAbsent: two students absent on the same checkpoint on different dates get independently correct revised deadlines', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY });
  checkpointService.markAbsent(classroom, checkpoint, 'stu2', { absenceDate: FRIDAY });

  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').revisedDueDate, WEDNESDAY);
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu2').revisedDueDate, NEXT_MONDAY);
});

// ---------------------------------------------------------------------
// isLate -- reconfirmed UNCHANGED: an on-return submission is never
// retroactively penalized against the revised deadline either, exactly
// as it was never penalized against the original one.
// ---------------------------------------------------------------------

test('isLate: a record resolved well after its own revised deadline is still never flagged late', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY }); // revisedDueDate = Wednesday
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: NEXT_TUESDAY }); // a week later

  assert.equal(checkpointService.isLate(checkpoint, checkpointService.getRecordForStudent(checkpoint, 'stu1')), false);
});

// ---------------------------------------------------------------------
// isRevisedDeadlinePassed -- the explicit/enforceable signal, scoped
// strictly to an OPEN, unresolved absence.
// ---------------------------------------------------------------------

test('isRevisedDeadlinePassed: false while today is on/before the revised deadline', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY }); // revisedDueDate = Wednesday

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: WEDNESDAY }), false);
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: TUESDAY }), false);
});

test('isRevisedDeadlinePassed: true once today is strictly after the revised deadline and the absence is still open', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY }); // revisedDueDate = Wednesday

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: THURSDAY }), true);
});

test('isRevisedDeadlinePassed: false once resolved, even though the stored revisedDueDate is in the past -- nothing left to flag once closed', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY }); // revisedDueDate = Wednesday
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: NEXT_TUESDAY });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: NEXT_TUESDAY }), false);
});

test('isRevisedDeadlinePassed: false, never thrown, for a record with no revisedDueDate at all (legacy record, or an unresolvable calendar)', () => {
  const checkpoint = { id: 'cp1', subjectId: 's1', notebookTypeId: 'nt1', dueDate: TUESDAY, records: [{ id: 'r1', studentId: 'stu1', submissionStatus: 'absent_awaiting_submission', absenceDate: TUESDAY, revisedDueDate: null }] };
  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.doesNotThrow(() => checkpointService.isRevisedDeadlinePassed(record, { today: NEXT_TUESDAY }));
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: NEXT_TUESDAY }), false);
});

// ---------------------------------------------------------------------
// Retrospective corrections -- a correction recalculates the deadline
// exactly like any other live, uncached derivation.
// ---------------------------------------------------------------------

test('retrospective correction: Not Submitted -> Absent later computes a real revised deadline where none existed before', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'not_submitted' });
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').revisedDueDate, null);

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY });
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').revisedDueDate, WEDNESDAY);
});

test('retrospective correction: Absent -> Not Submitted preserves the revised deadline as a historical fact, exactly like absenceDate', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY });
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'not_submitted' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.revisedDueDate, WEDNESDAY, 'never erased by a later correction, mirroring absenceDate\'s own persistence rule');
  assert.equal(record.submissionStatus, 'not_submitted');
});

// ---------------------------------------------------------------------
// Decision 3 (2026-11-29) -- the specific worked example: due Monday,
// student absent Monday AND Tuesday, returns Wednesday, but the teacher
// does not record any of this until Thursday. Verifies the computation
// is driven entirely by the ACTUAL absence date the teacher enters, not
// by whenever markAbsent() happens to be called -- there is no hidden
// "now" dependency anywhere in this chain (see computeRevisedDueDate()'s
// own comment: it is a pure function of `classroom` + the `absenceDate`
// argument, nothing else).
// ---------------------------------------------------------------------

test('Decision 3: recording on Thursday with the TRUE last-absent-day (Tuesday) computes Wednesday, regardless of when markAbsent() is actually called', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY); // original deadline: Monday

  // The teacher is doing this on Thursday, but enters the real history:
  // absent Monday AND Tuesday (the LAST absent day is what this field
  // means -- see this file's own header comment and the limitation
  // noted in the final report). This call's own real-world timing
  // (whatever day it actually runs) must have zero effect on the result.
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(checkpoint.dueDate, MONDAY, 'the original deadline is preserved exactly, untouched by the retrospective entry');
  assert.equal(record.revisedDueDate, WEDNESDAY, 'the revised deadline must be the actual return day (Wednesday), derived from the TRUE last-absent-day, never from the Thursday recording date');
});

test('Decision 3: the checkpoint is correctly shown as overdue as of the Thursday recording moment, since the TRUE revised deadline (Wednesday) has already passed', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  // Wednesday itself (the day of return, the student's own deadline) is
  // NOT yet overdue -- only strictly after it.
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: WEDNESDAY }), false);
  // By Thursday -- the real moment the teacher is actually recording
  // this -- it is correctly, immediately overdue. Recording it late
  // does not reset or hide the fact that the deadline already passed.
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: THURSDAY }), true);
});

test('Decision 3: if the teacher also learns the student submitted on Wednesday, recording that on Thursday is accepted normally -- never a late penalty', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: WEDNESDAY, actingUid: 'teacher1' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.submissionStatus, 'submitted');
  assert.equal(checkpointService.isLate(checkpoint, record), false, 'a submission on the true return day must never be penalized, however late the teacher was to record any of this');
  assert.equal(checkpointService.isRevisedDeadlinePassed(record, { today: THURSDAY }), false, 'resolved -- nothing left to flag as overdue');
});

test('Decision 3: if the student still has not submitted by Thursday, correcting to Not Submitted is also recorded normally, and summary counts recalculate accurately', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });

  let summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.absentCount, 1);
  assert.equal(summary.notSubmittedCount, 0, 'an open absence must never inflate Not Submitted while still unresolved');

  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'not_submitted', actingUid: 'teacher2' });

  summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.absentCount, 0);
  assert.equal(summary.notSubmittedCount, 1, 'once resolved as Not Submitted, the historical count recalculates immediately and accurately');

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.history.length, 2, 'both the original absence entry and this correction are preserved in the audit trail');
});

test('Decision 3: audit trail distinguishes WHEN a transition was recorded from WHAT it describes -- changedAt is the real recording moment, absenceDate/revisedDueDate are the true historical facts', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);
  const before = new Date().toISOString();
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });
  const after = new Date().toISOString();

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  const entry = record.history[0];
  assert.equal(entry.changedAt >= before && entry.changedAt <= after, true, 'changedAt reflects the real moment this was recorded (this test\'s own run time), never the backdated absenceDate');
  assert.equal(entry.checkpointDueDate, MONDAY, 'the audit entry still correctly cites the ORIGINAL due date in effect at the time');
  assert.notEqual(entry.changedAt.slice(0, 10), record.absenceDate, 'recording time and the historical fact it describes must never be conflated');
});

// ---------------------------------------------------------------------
// LIMITATION (2026-11-29, Decision 3): ClassMate has no per-student
// daily attendance feed and no separate "return date" field -- the data
// model has exactly ONE `absenceDate` scalar per record, and
// computeRevisedDueDate() always treats it as "the LAST day the student
// was absent" (the day immediately BEFORE they returned). The system
// has no independent way to verify this -- it trusts whichever date the
// teacher enters. If a teacher instead entered the FIRST day of a
// multi-day absence (here, Monday -- arguably the more "natural" choice,
// since it's also the original due date), the computed revised deadline
// would be WRONG (Tuesday, still a day the student was genuinely
// absent), not Wednesday. This is not a bug to fix here -- it is a real,
// inherent limitation of a single-scalar absence field with no
// corroborating attendance source, demonstrated concretely below rather
// than left to silent misuse. This service-level limitation still
// exists (there is still no way to detect or correct a wrong date
// entry) -- but the UI-level mitigation this comment originally
// recommended has since been approved and implemented: the cell
// editor's field is now explicitly labeled "Last day absent," with
// helper text spelling out exactly what it means (see
// ui/views/NotebookCheckpointsView.js's own absenceDateLabel/
// absenceDateHelperText and tests/ui/notebookCheckpointsAbsence.test.js).
// ---------------------------------------------------------------------

test('LIMITATION: entering the FIRST day of a multi-day absence instead of the LAST produces an incorrect revised deadline -- the system cannot detect or correct this on its own', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);

  // A teacher who (incorrectly, but understandably) entered the FIRST
  // absent day rather than the LAST:
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: MONDAY, actingUid: 'teacher1' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.revisedDueDate, TUESDAY, 'computed from Monday+1 -- but Tuesday was ALSO a genuine absence day; this is the wrong answer the data model cannot detect on its own');
  assert.notEqual(record.revisedDueDate, WEDNESDAY, 'demonstrates the gap from the correct Decision 3 answer above, which depends entirely on the teacher choosing the right date');
});

// ---------------------------------------------------------------------
// Audit trail on re-marking (2026-12-02 correction) -- a correction to
// absenceDate/revisedDueDate is just as real a correction as a status
// transition, even when submissionStatus itself stays
// 'absent_awaiting_submission' throughout, and must be just as
// auditable -- while an identical re-save (nothing actually changed)
// must never append a duplicate entry.
// ---------------------------------------------------------------------

test('markAbsent: re-marking absent with a DIFFERENT absenceDate appends a new audit-history entry recording the correction', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });
  let record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.history.length, 1);
  assert.equal(record.history[0].previousAbsenceDate, null);
  assert.equal(record.history[0].absenceDate, TUESDAY);
  assert.equal(record.history[0].previousRevisedDueDate, null);
  assert.equal(record.history[0].revisedDueDate, WEDNESDAY);

  // The teacher checks in again later: still absent, but now through Thursday.
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: THURSDAY, actingUid: 'teacher2' });
  record = checkpointService.getRecordForStudent(checkpoint, 'stu1');

  assert.equal(record.submissionStatus, 'absent_awaiting_submission', 'the status itself never changed across this correction');
  assert.equal(record.history.length, 2, 'the absence-date-only correction must still be audited, even with no status transition');

  const correctionEntry = record.history[1];
  assert.equal(correctionEntry.previousStatus, 'absent_awaiting_submission');
  assert.equal(correctionEntry.newStatus, 'absent_awaiting_submission', 'status did not change -- this entry exists purely to record the date correction');
  assert.equal(correctionEntry.previousAbsenceDate, TUESDAY, 'the previous last-absent-day is preserved');
  assert.equal(correctionEntry.absenceDate, THURSDAY, 'the new last-absent-day is recorded');
  assert.equal(correctionEntry.previousRevisedDueDate, WEDNESDAY);
  assert.equal(correctionEntry.revisedDueDate, FRIDAY);
  assert.equal(correctionEntry.changedBy, 'teacher2');

  // The original entry is never rewritten or removed.
  assert.equal(record.history[0].absenceDate, TUESDAY, 'the original entry must still read exactly as it did when first recorded');
});

test('markAbsent: re-marking absent with the IDENTICAL absenceDate never appends a duplicate history entry', () => {
  const classroom = classroomWithWeekdayPattern();
  const checkpoint = buildCheckpoint(classroom, MONDAY);

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').history.length, 1);

  // Re-saved with the exact same date -- nothing about this record actually changed.
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: TUESDAY, actingUid: 'teacher1' });
  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');

  assert.equal(record.history.length, 1, 'an identical re-save must never append a duplicate entry');
  assert.equal(record.revisedDueDate, WEDNESDAY, 'the stored value itself is unaffected either way');
});
