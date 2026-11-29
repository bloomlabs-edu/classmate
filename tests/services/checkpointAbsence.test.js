/**
 * tests/services/checkpointAbsence.test.js
 *
 * Absence-Aware Notebook Submission Checkpoints — direct service/model
 * coverage for 'absent_awaiting_submission', scenarios A-G from this
 * feature's own spec, plus the cross-cutting invariants (lateness,
 * summary counts, audit trail, Readiness Champion neutrality,
 * Completion Star non-interference) the spec requires.
 *
 * NO AUTOMATIC ATTENDANCE INTEGRATION (confirmed by codebase audit —
 * see checkpointService.markAbsent()'s own header comment): ClassMate
 * has no general per-student daily attendance feed, so every scenario
 * below drives "the student returns" via an explicit teacher action
 * (a later setSubmission()/markAbsent() call), never a simulated daily
 * attendance tick. "Submission streak" scenarios (B's "streak
 * maintained", C's "applicable streak broken") have no analogue to
 * assert here: streaks are computed entirely from the day-by-day
 * Notebook Tracker register (services/studentProgressService.js,
 * services/notebookService.js), a structurally separate system
 * Checkpoints never feeds (confirmed by audit) — this file asserts
 * the real, present Checkpoints-level behavior (status, isLate(),
 * summary counts) each scenario implies instead.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClassroom } from '../../js/models/Classroom.js';
import { createStudentCheckpointRecord } from '../../js/models/StudentCheckpointRecord.js';
import * as checkpointService from '../../js/services/checkpointService.js';
import * as notebookStatusService from '../../js/services/notebookStatusService.js';
import * as notebookReadinessChampionService from '../../js/services/notebookReadinessChampionService.js';
import * as recognitionService from '../../js/services/recognitionService.js';

function buildClassroom() {
  return createClassroom({ id: 'c1', schoolName: 'A School', gradeSection: 'Grade 8' });
}

function buildClassroomWithStudent(studentId = 'stu1') {
  const classroom = buildClassroom();
  // AWARD_POINTS permission gate — see canManageCompletionStar()/getRole().
  classroom.members = { teacher1: { role: 'owner', displayName: 'Teacher', joinedAt: '2026-01-01' } };
  classroom.teams = [{ id: 'team1', name: 'Team 1', students: [{ id: studentId, name: 'Anjali', score: 0, history: [] }] }];
  return classroom;
}

function findStudent(classroom, studentId) {
  return classroom.teams[0].students.find((s) => s.id === studentId);
}

// ---------------------------------------------------------------------
// Scenario A: single-day absence — due Tuesday, absent Tuesday,
// returns and submits Wednesday. Expected: submission accepted, never
// flagged late.
// ---------------------------------------------------------------------
test('Scenario A: single-day absence then next-day submission is accepted and never late', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, {
    subjectId: 's1',
    notebookTypeId: 'nt1',
    title: 'Unit 1',
    givenDate: '2026-02-01',
    dueDate: '2026-02-03', // Tuesday
  });

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03', actingUid: 'teacher1' });
  let record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.submissionStatus, 'absent_awaiting_submission');
  assert.equal(record.absenceDate, '2026-02-03');

  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: '2026-02-04', actingUid: 'teacher1' }); // Wednesday
  record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.submissionStatus, 'submitted');
  assert.equal(record.submittedDate, '2026-02-04');
  assert.equal(checkpointService.isLate(checkpoint, record), false);
});

// ---------------------------------------------------------------------
// Scenario B: multi-day absence — due Tuesday, absent Tue/Wed/Thu,
// returns and submits Friday. Expected: submission accepted (the one
// Mark Absent action already covers however many days the absence
// lasts — no daily re-marking required, per explicit product
// requirement).
// ---------------------------------------------------------------------
test('Scenario B: multi-day absence, one Mark Absent call, submission accepted on return day far past the original due date', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, {
    subjectId: 's1',
    notebookTypeId: 'nt1',
    title: 'Unit 1',
    givenDate: '2026-02-01',
    dueDate: '2026-02-03', // Tuesday
  });

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03', actingUid: 'teacher1' });
  // No further teacher action needed while still absent Wed/Thu — this
  // is the "do not require teachers to manually extend deadlines every
  // day" requirement: one call already covers it.
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: '2026-02-06', actingUid: 'teacher1' }); // Friday

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.submissionStatus, 'submitted');
  assert.equal(checkpointService.isLate(checkpoint, record), false, 'a 3-day-late-looking submission must not be flagged late once absence is part of this record\'s history');
});

// ---------------------------------------------------------------------
// Scenario C: returns but does not submit — due Tuesday, absent
// Tue/Wed, returns Thursday, does not submit. Expected: Not Submitted.
// (No automatic attendance signal exists to detect "the student
// attended Thursday" — see this file's own header comment — so this
// is modeled as the teacher's own explicit correction, the one
// teacher-driven equivalent available.)
// ---------------------------------------------------------------------
test('Scenario C: teacher corrects an absence to Not Submitted once the student has returned without submitting', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, {
    subjectId: 's1',
    notebookTypeId: 'nt1',
    title: 'Unit 1',
    givenDate: '2026-02-01',
    dueDate: '2026-02-03',
  });

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03', actingUid: 'teacher1' });
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'not_submitted', actingUid: 'teacher1' });

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.submissionStatus, 'not_submitted');
  assert.equal(record.submittedDate, null);
  // absenceDate is a historical fact, preserved even after resolution —
  // see models/StudentCheckpointRecord.js's own comment.
  assert.equal(record.absenceDate, '2026-02-03');
});

// ---------------------------------------------------------------------
// Scenario D: teacher correction — initially Not Submitted, teacher
// changes status to Absent. Expected: historical percentages/counts
// recalculate correctly (live derivation, not a cached value — see
// getCheckpointSummary()).
// ---------------------------------------------------------------------
test('Scenario D: Not Submitted -> Absent correction updates summary counts and appends a history entry', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, {
    subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03',
  });
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'not_submitted', actingUid: 'teacher1' });

  let summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.notSubmittedCount, 1);
  assert.equal(summary.absentCount, 0);

  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03', actingUid: 'teacher2' });

  summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.absentCount, 1);
  assert.equal(summary.notSubmittedCount, 0, 'an absent student must never also inflate Not Submitted');

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  const lastEntry = record.history[record.history.length - 1];
  assert.equal(lastEntry.previousStatus, 'not_submitted');
  assert.equal(lastEntry.newStatus, 'absent_awaiting_submission');
  assert.equal(lastEntry.changedBy, 'teacher2');
});

// ---------------------------------------------------------------------
// Scenario E: incorrect absence — student marked Absent, teacher
// subsequently changes status to Not Submitted. Expected: all
// affected analytics (summary counts here) recalculate correctly.
// ---------------------------------------------------------------------
test('Scenario E: Absent -> Not Submitted correction updates summary counts and preserves (never erases) the original absence history entry', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, {
    subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03',
  });
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03', actingUid: 'teacher1' });

  let summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.absentCount, 1);
  assert.equal(summary.notSubmittedCount, 0);

  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'not_submitted', actingUid: 'teacher2' });

  summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.absentCount, 0);
  assert.equal(summary.notSubmittedCount, 1);

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.equal(record.history.length, 2, 'the correction appends a new entry; it never erases the original');
  assert.equal(record.history[0].newStatus, 'absent_awaiting_submission');
  assert.equal(record.history[1].newStatus, 'not_submitted');
  assert.equal(record.history[1].previousStatus, 'absent_awaiting_submission');
});

// ---------------------------------------------------------------------
// Scenario F: multiple checkpoints — a student absent across several
// outstanding checkpoints at once. Expected: each follows its own,
// independent status/history, never interfering with the others.
// ---------------------------------------------------------------------
test('Scenario F: a student absent across multiple checkpoints is tracked independently for each one', () => {
  const classroom = buildClassroom();
  const cpUnit1 = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03' });
  const cpUnit2 = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 2', givenDate: '2026-02-01', dueDate: '2026-02-05' });

  checkpointService.markAbsent(classroom, cpUnit1, 'stu1', { absenceDate: '2026-02-03', actingUid: 'teacher1' });
  checkpointService.markAbsent(classroom, cpUnit2, 'stu1', { absenceDate: '2026-02-05', actingUid: 'teacher1' });

  // Resolve only Unit 1 — Unit 2 must remain untouched.
  checkpointService.setSubmission(cpUnit1, 'stu1', { status: 'submitted', submittedDate: '2026-02-06', actingUid: 'teacher1' });

  const recordUnit1 = checkpointService.getRecordForStudent(cpUnit1, 'stu1');
  const recordUnit2 = checkpointService.getRecordForStudent(cpUnit2, 'stu1');
  assert.equal(recordUnit1.submissionStatus, 'submitted');
  assert.equal(checkpointService.isLate(cpUnit1, recordUnit1), false);
  assert.equal(recordUnit2.submissionStatus, 'absent_awaiting_submission', 'Unit 2 must stay independently open, unaffected by resolving Unit 1');
  assert.equal(recordUnit2.absenceDate, '2026-02-05');
});

// ---------------------------------------------------------------------
// Scenario G: existing historical records — a pre-feature record
// (persisted before absenceDate/revisedDueDate/history existed) must
// keep working exactly as before: no throw, same isLate()/summary
// behavior, no spurious duplicate records or recalculation.
// ---------------------------------------------------------------------
test('Scenario G: a pre-existing record with no absenceDate/history fields at all behaves exactly as before', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, {
    subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03',
  });
  // Simulates a record persisted before this feature existed — no
  // absenceDate, revisedDueDate, or history field at all.
  checkpoint.records = [{ id: 'r1', studentId: 'stu1', submissionStatus: 'submitted', submittedDate: '2026-02-10', reviewStatus: 'not_reviewed', reviewedDate: null, teacherNote: '', badgeAwards: [] }];

  const record = checkpointService.getRecordForStudent(checkpoint, 'stu1');
  assert.doesNotThrow(() => checkpointService.isLate(checkpoint, record));
  assert.equal(checkpointService.isLate(checkpoint, record), true, 'a genuinely late, never-absent legacy submission must still be flagged late — the absence guard must not suppress real lateness');

  assert.doesNotThrow(() => checkpointService.getCheckpointSummary(checkpoint, ['stu1']));
  const summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1']);
  assert.equal(summary.submittedCount, 1);
  assert.equal(summary.absentCount, 0);
  assert.equal(summary.lateCount, 1);

  // A later, genuine absence-marking on this legacy record must still
  // work correctly going forward (no duplicate record created).
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-11', actingUid: 'teacher1' });
  assert.equal(checkpoint.records.length, 1, 'must reuse the existing record, never create a duplicate');
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').history.length, 1);
});

// ---------------------------------------------------------------------
// Cross-cutting invariants
// ---------------------------------------------------------------------

test('getCheckpointSummary: absentCount is excluded from notSubmittedCount for a roster with several students', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03' });
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: '2026-02-02' });
  checkpointService.markAbsent(classroom, checkpoint, 'stu2', { absenceDate: '2026-02-03' });
  // stu3 has no record at all — sparse, correctly counted as not_submitted.

  const summary = checkpointService.getCheckpointSummary(checkpoint, ['stu1', 'stu2', 'stu3']);
  assert.equal(summary.submittedCount, 1);
  assert.equal(summary.absentCount, 1);
  assert.equal(summary.notSubmittedCount, 1);
});

test('notebookStatusService.getNotebookStatusForStudent classifies an absent checkpoint into its own "absent" bucket, never "awaitingSubmission"', () => {
  const classroom = buildClassroom();
  classroom.notebookConfig = { subjects: [{ id: 's1', name: 'Science' }], notebookTypes: [{ id: 'nt1', subjectId: 's1', name: 'Classwork' }], reviewCriteria: [] };
  const checkpoint = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03' });
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03' });

  const { summary, items } = notebookStatusService.getNotebookStatusForStudent(classroom, 'stu1');
  assert.equal(summary.absent, 1);
  assert.equal(summary.awaitingSubmission, 0);
  assert.equal(items.absent[0].checkpointId, checkpoint.id);
});

test('isLate: a record ever marked absent is never late, however far past the due date it is eventually submitted', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-01-01', dueDate: '2026-01-05' });
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-01-05' });
  checkpointService.setSubmission(checkpoint, 'stu1', { status: 'submitted', submittedDate: '2026-03-01' }); // weeks later
  assert.equal(checkpointService.isLate(checkpoint, checkpointService.getRecordForStudent(checkpoint, 'stu1')), false);
});

test('Readiness Champion neutrality: an absent checkpoint counts as "pending", never as a completeness failure or success', () => {
  const classroom = buildClassroom();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03' });
  checkpointService.markAbsent(classroom, checkpoint, 'stu1', { absenceDate: '2026-02-03' });

  const result = notebookReadinessChampionService.computeNotebookCompleteness(classroom, 's1', 'nt1', 'stu1');
  assert.equal(result.checkpointResults[0].status, 'pending');
  assert.equal(result.isComplete, false, 'pending (absent) must not count as complete for the permanent badge, but it is not a penalty either — see this test\'s own name');
});

test('recognitionService: marking absent never awards a Completion Star', () => {
  const classroom = buildClassroomWithStudent();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-03' });

  recognitionService.recordNotebookCheckpointSubmission(classroom, checkpoint, 'stu1', { status: 'absent_awaiting_submission', absenceDate: '2026-02-03', actingUid: 'teacher1' });

  const student = findStudent(classroom, 'stu1');
  assert.equal(student.history.length, 0, 'markAbsent must never write to the points/stars ledger');
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').submissionStatus, 'absent_awaiting_submission');
});

test('recognitionService: correcting an already-Complete review directly to Absent reverses the active Completion Star', () => {
  const classroom = buildClassroomWithStudent();
  const checkpoint = checkpointService.createNewCheckpoint(classroom, { subjectId: 's1', notebookTypeId: 'nt1', title: 'Unit 1', givenDate: '2026-02-01', dueDate: '2026-02-10' });

  recognitionService.recordNotebookCheckpointSubmission(classroom, checkpoint, 'stu1', { status: 'submitted', submittedDate: '2026-02-05' });
  recognitionService.recordNotebookCheckpointReview(classroom, checkpoint, 'stu1', { status: 'complete', reviewedDate: '2026-02-06' }, 'teacher1');

  const workItemRef = recognitionService.buildNotebookCheckpointWorkItemRef({ subjectId: 's1', notebookTypeId: 'nt1', checkpointId: checkpoint.id });
  const student = findStudent(classroom, 'stu1');
  assert.equal(recognitionService.getAutomaticStarNetForWorkItem(student, workItemRef), 1, 'sanity check: the star was actually awarded first');

  // A real, teacher-reachable correction path through the full cell
  // editor: Submitted+Complete -> Absent directly.
  recognitionService.recordNotebookCheckpointSubmission(classroom, checkpoint, 'stu1', { status: 'absent_awaiting_submission', absenceDate: '2026-02-20', actingUid: 'teacher2' });

  assert.equal(recognitionService.getAutomaticStarNetForWorkItem(student, workItemRef), 0, 'the star must be reversed, never left stranded on a submission that functionally no longer exists');
  assert.equal(checkpointService.getRecordForStudent(checkpoint, 'stu1').submissionStatus, 'absent_awaiting_submission');
});
