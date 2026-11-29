/**
 * tests/services/studentProgressNotebookAbsence.test.js
 *
 * Notebook Tracker (day-by-day register) absence neutrality — 2026-11-29
 * correction. Covers services/studentProgressService.js's
 * getCurrentStreak(), getBestStreak(), getBestStreakInRangeForNotebook()
 * (via getStreakRankInRange(), its one real consumer), getCompletionPercent(),
 * and getOverallNotebookCompletionInRange(): an 'absent' register entry
 * (config/notebookStatuses.js's own SUBMISSION_STATUSES) must be skipped
 * entirely by every one of these — neither a completion nor a genuine
 * non-completion — while a genuine non-completion on a day the student
 * WAS present must still count exactly as before.
 *
 * This is a structurally separate system from Checkpoints (see
 * tests/services/checkpointAbsence.test.js) — no streak/star concept
 * exists on that side at all; this file is the Notebook Tracker side of
 * the same product requirement.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClassroom } from '../../js/models/Classroom.js';
import { createStudent } from '../../js/models/Student.js';
import { createTeam } from '../../js/models/Team.js';
import * as notebookService from '../../js/services/notebookService.js';
import * as studentProgressService from '../../js/services/studentProgressService.js';

const SUBJECT_ID = 'subj-1';
const NOTEBOOK_TYPE_ID = 'type-1';

function buildClassroomWithStudent(studentId = 's1') {
  const classroom = createClassroom({ id: 'c1', schoolName: 'A School', gradeSection: 'Grade 8' });
  classroom.notebookConfig = {
    subjects: [{ id: SUBJECT_ID, name: 'Science' }],
    notebookTypes: [{ id: NOTEBOOK_TYPE_ID, subjectId: SUBJECT_ID, name: 'Classwork' }],
    reviewCriteria: [],
  };
  const student = createStudent({ id: studentId, name: 'Anjali' });
  classroom.teams = [createTeam({ id: 'team1', name: 'Team A', students: [student] })];
  return classroom;
}

/** Writes one day's register entry directly via the real service — `submission` defaults to 'submitted' so a bare completion value still reads as a normal, present day unless the test explicitly marks it 'absent'. */
function setDay(classroom, dateKey, { submission = 'submitted', completion = null } = {}) {
  notebookService.setEntry(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, dateKey, 's1', { submission, completion }, 'teacher1');
}

// ---------------------------------------------------------------------
// getCurrentStreak
// ---------------------------------------------------------------------

test('getCurrentStreak: an absent day does not break a streak that continues on either side of it', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });
  setDay(classroom, '2026-02-03', { completion: 'complete' });

  assert.equal(studentProgressService.getCurrentStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 2);
});

test('getCurrentStreak: an absent day alone, with nothing before it, does not manufacture a streak', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-02', { submission: 'absent' });

  assert.equal(studentProgressService.getCurrentStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 0);
});

test('getCurrentStreak: a genuine non-completion still breaks the streak, even with an absence closer to the present', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'incomplete' }); // genuine break, present but didn't complete
  setDay(classroom, '2026-02-02', { submission: 'absent' });
  setDay(classroom, '2026-02-03', { completion: 'complete' });

  // Most recent first: 02-03 complete -> 1; 02-02 absent -> skipped; 02-01 incomplete -> break.
  assert.equal(studentProgressService.getCurrentStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 1);
});

// ---------------------------------------------------------------------
// getBestStreak
// ---------------------------------------------------------------------

test('getBestStreak: an absence in the middle of a run lets the streak bridge across it rather than resetting', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { completion: 'complete' });
  setDay(classroom, '2026-02-03', { submission: 'absent' });
  setDay(classroom, '2026-02-04', { completion: 'complete' });
  setDay(classroom, '2026-02-05', { completion: 'complete' });
  setDay(classroom, '2026-02-06', { completion: 'complete' });

  assert.equal(studentProgressService.getBestStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 5);
});

test('getBestStreak: a genuine non-completion still resets the running streak exactly as before', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { completion: 'complete' });
  setDay(classroom, '2026-02-03', { completion: 'incomplete' });
  setDay(classroom, '2026-02-04', { completion: 'complete' });

  assert.equal(studentProgressService.getBestStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 2);
});

// ---------------------------------------------------------------------
// getCompletionPercent
// ---------------------------------------------------------------------

test('getCompletionPercent: absent days are excluded from the denominator -- judged only on days the student was present', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });
  setDay(classroom, '2026-02-03', { completion: 'incomplete' });
  setDay(classroom, '2026-02-04', { completion: 'complete' });

  // 2 complete out of 3 present days (the absent day excluded entirely), not 2 of 4.
  assert.equal(studentProgressService.getCompletionPercent(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 67);
});

test('getCompletionPercent: a notebook with only absent entries returns 0, never NaN or a crash', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { submission: 'absent' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });

  assert.equal(studentProgressService.getCompletionPercent(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 0);
});

// ---------------------------------------------------------------------
// getOverallNotebookCompletionInRange
// ---------------------------------------------------------------------

test('getOverallNotebookCompletionInRange: absent days within the range are excluded from both totals', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });
  setDay(classroom, '2026-02-03', { completion: 'complete' });

  const percent = studentProgressService.getOverallNotebookCompletionInRange(classroom, 's1', { start: '2026-02-01', end: '2026-02-03' });
  assert.equal(percent, 100, 'both PRESENT days were complete -- the absent day must never drag this below 100%');
});

test('getOverallNotebookCompletionInRange: a student absent for every entry in range is excluded entirely (null), never shown at a misleading 0%', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { submission: 'absent' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });

  const percent = studentProgressService.getOverallNotebookCompletionInRange(classroom, 's1', { start: '2026-02-01', end: '2026-02-02' });
  assert.equal(percent, null);
});

// ---------------------------------------------------------------------
// Consumer propagation -- the ranking/leaderboard layer is a pure,
// uncached derivation over the functions above, so fixing them fixes
// every consumer automatically. One representative check per ranking
// consumer, rather than re-deriving the whole calculation again here.
// ---------------------------------------------------------------------

test('getStreakRankInRange (Longest Streak leaderboard): reflects the absence-neutral streak, not the naive one', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });
  setDay(classroom, '2026-02-03', { completion: 'complete' });

  const ranking = studentProgressService.getStreakRankInRange(classroom, { start: '2026-02-01', end: '2026-02-03' });
  assert.equal(ranking[0].streak, 2);
});

test('getNotebookCompletionRankInRange (Notebook Completion leaderboard): reflects the absence-neutral percentage', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { submission: 'absent' });
  setDay(classroom, '2026-02-03', { completion: 'complete' });

  const ranking = studentProgressService.getNotebookCompletionRankInRange(classroom, { start: '2026-02-01', end: '2026-02-03' });
  assert.equal(ranking[0].completionPercent, 100);
});

// ---------------------------------------------------------------------
// Retrospective correction -- every function above is a pure, uncached
// read over classroom.notebooks, so a later correction (e.g. a teacher
// realizing a day was wrongly marked 'not_submitted' and correcting it
// to 'absent') is reflected immediately on the next read, with no
// separate "recalculate" step required.
// ---------------------------------------------------------------------

test('retrospective correction: changing a day from not_submitted to absent immediately repairs a previously-broken streak', () => {
  const classroom = buildClassroomWithStudent();
  setDay(classroom, '2026-02-01', { completion: 'complete' });
  setDay(classroom, '2026-02-02', { submission: 'not_submitted' }); // wrongly recorded at the time
  setDay(classroom, '2026-02-03', { completion: 'complete' });

  assert.equal(studentProgressService.getCurrentStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 1, 'before correction: a genuine non-completion still breaks the streak');

  setDay(classroom, '2026-02-02', { submission: 'absent' }); // teacher corrects it

  assert.equal(studentProgressService.getCurrentStreak(classroom, SUBJECT_ID, NOTEBOOK_TYPE_ID, 's1'), 2, 'after correction: recalculated on the next read, no separate step needed');
});
