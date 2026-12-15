/**
 * tests/functions/assignmentsProjection.test.js
 *
 * Pure-logic parity test — no Firestore, no emulator, no network.
 * Proves functions/src/assignmentsProjection.js stays behaviorally
 * identical to the real js/services/assignmentService.js /
 * assignmentCheckpointService.js it was deliberately duplicated from.
 *
 * If a PARITY test below ever fails unexpectedly, the real js/ source
 * is the source of truth — fix the duplicate to match it, never the
 * other way around.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getAssignmentCellStatus as realGetAssignmentCellStatus,
  getCompletionStatus as realGetCompletionStatus,
  getAssignmentsForStudent as realGetAssignmentsForStudent,
  getStudentAssignmentSummary as realGetStudentAssignmentSummary,
} from '../../js/services/assignmentService.js';
import { getStudentCheckpointProgress as realGetStudentCheckpointProgress } from '../../js/services/assignmentCheckpointService.js';
import {
  getAssignmentCellStatus as dupGetAssignmentCellStatus,
  getCompletionStatus as dupGetCompletionStatus,
  getAssignmentsForStudent as dupGetAssignmentsForStudent,
  getStudentAssignmentSummary as dupGetStudentAssignmentSummary,
  getStudentCheckpointProgress as dupGetStudentCheckpointProgress,
} from '../../functions/src/assignmentsProjection.js';

function buildClassroom() {
  return {
    assignmentConfig: {
      categories: [
        { id: 'cat1', name: 'Worksheets', aspects: [{ id: 'a1', name: 'Accuracy' }, { id: 'a2', name: 'Neatness' }] },
        { id: 'cat2', name: 'Projects', aspects: [] },
      ],
    },
    assignments: [
      {
        id: 'asg1', categoryId: 'cat1', title: 'Fractions Worksheet', description: 'Practice fractions',
        givenDate: '2026-01-01', dueDate: '2026-01-08', code: 'W-001',
        records: [
          { studentId: 's1', ratings: { a1: 'met', a2: 'met' }, completionStatus: 'done', updatedAt: '2026-01-09T00:00:00.000Z' },
          { studentId: 's2', ratings: { a1: 'developing' }, completionStatus: 'not_recorded', updatedAt: '2026-01-07T00:00:00.000Z' },
        ],
      },
      {
        id: 'asg2', categoryId: 'cat2', title: 'Volcano Project', description: 'Build a model',
        givenDate: '2025-11-01', dueDate: '2025-11-15', code: 'P-001',
        records: [
          { studentId: 's1', ratings: {}, completionStatus: 'not_done', updatedAt: '2025-11-16T00:00:00.000Z' },
        ],
      },
      {
        // An assignment s1 has no record on at all — must never appear for s1.
        id: 'asg3', categoryId: 'cat1', title: 'Unseen', description: '',
        givenDate: '2026-02-01', dueDate: '2026-02-08', code: 'W-002',
        records: [],
      },
    ],
    assignmentCheckpoints: [
      { id: 'ck1', assignmentId: 'asg1', order: 0, records: [{ studentId: 's1', submissionStatus: 'submitted', reviewStatus: 'complete' }] },
      { id: 'ck2', assignmentId: 'asg1', order: 1, records: [{ studentId: 's1', submissionStatus: 'submitted', reviewStatus: 'pending' }] },
    ],
  };
}

test('PARITY: getAssignmentCellStatus across every real status derivation', () => {
  const classroom = buildClassroom();
  const category = classroom.assignmentConfig.categories[0];
  const [a1] = classroom.assignments;
  assert.equal(
    dupGetAssignmentCellStatus(category, a1.records[0]),
    realGetAssignmentCellStatus(category, a1.records[0])
  );
  assert.equal(dupGetAssignmentCellStatus(category, a1.records[0]), 'complete');
  assert.equal(
    dupGetAssignmentCellStatus(category, a1.records[1]),
    realGetAssignmentCellStatus(category, a1.records[1])
  );
  assert.equal(dupGetAssignmentCellStatus(category, a1.records[1]), 'in_progress');
  assert.equal(dupGetAssignmentCellStatus(category, null), realGetAssignmentCellStatus(category, null));
  assert.equal(dupGetAssignmentCellStatus(category, null), 'not_started');
});

test('PARITY: getCompletionStatus — done, not_done, and not_recorded (sparse default)', () => {
  const classroom = buildClassroom();
  const [a1, a2] = classroom.assignments;
  assert.equal(dupGetCompletionStatus(a1, 's1'), realGetCompletionStatus(a1, 's1'));
  assert.equal(dupGetCompletionStatus(a1, 's1'), 'done');
  assert.equal(dupGetCompletionStatus(a2, 's1'), realGetCompletionStatus(a2, 's1'));
  assert.equal(dupGetCompletionStatus(a2, 's1'), 'not_done');
  assert.equal(dupGetCompletionStatus(a1, 'nobody'), realGetCompletionStatus(a1, 'nobody'));
  assert.equal(dupGetCompletionStatus(a1, 'nobody'), 'not_recorded');
});

test('PARITY: getStudentCheckpointProgress — totals, submitted, complete counts', () => {
  const classroom = buildClassroom();
  assert.deepEqual(
    dupGetStudentCheckpointProgress(classroom, 'asg1', 's1'),
    realGetStudentCheckpointProgress(classroom, 'asg1', 's1')
  );
  assert.deepEqual(dupGetStudentCheckpointProgress(classroom, 'asg1', 's1'), { totalCount: 2, submittedCount: 2, completeCount: 1 });
});

test('PARITY: getStudentCheckpointProgress — an assignment with no checkpoints at all', () => {
  const classroom = buildClassroom();
  assert.deepEqual(
    dupGetStudentCheckpointProgress(classroom, 'asg2', 's1'),
    realGetStudentCheckpointProgress(classroom, 'asg2', 's1')
  );
  assert.deepEqual(dupGetStudentCheckpointProgress(classroom, 'asg2', 's1'), { totalCount: 0, submittedCount: null, completeCount: null });
});

test('PARITY: getAssignmentsForStudent — only assignments with an actual record, most-recently-updated first, past-due ("historical") ones included', () => {
  const classroom = buildClassroom();
  const real = realGetAssignmentsForStudent(classroom, 's1');
  const dup = dupGetAssignmentsForStudent(classroom, 's1');
  assert.deepEqual(dup.map((e) => e.assignment.id), real.map((e) => e.assignment.id));
  assert.deepEqual(dup.map((e) => e.status), real.map((e) => e.status));
  assert.deepEqual(dup.map((e) => e.assignment.id), ['asg1', 'asg2']); // asg3 (no record) correctly absent; asg2 is a past-due "historical" record, included
});

test('PARITY: getStudentAssignmentSummary — status counts roll up correctly', () => {
  const classroom = buildClassroom();
  assert.deepEqual(dupGetStudentAssignmentSummary(classroom, 's1'), realGetStudentAssignmentSummary(classroom, 's1'));
  assert.deepEqual(dupGetStudentAssignmentSummary(classroom, 's1'), { inProgressCount: 0, needsAttentionCount: 0, completeCount: 1 });
});

test('SANITY: a student with zero assignment records anywhere gets an honest empty summary, not a crash', () => {
  const classroom = buildClassroom();
  assert.deepEqual(dupGetAssignmentsForStudent(classroom, 'ghost'), []);
  assert.deepEqual(dupGetStudentAssignmentSummary(classroom, 'ghost'), { inProgressCount: 0, needsAttentionCount: 0, completeCount: 0 });
});
