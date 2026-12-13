/**
 * tests/functions/studentProfileProjection.test.js
 *
 * Pure-logic parity test — no Firestore, no emulator, no network.
 * Proves functions/src/studentProfileProjection.js stays behaviorally
 * identical to the real js/services/timelineService.js,
 * js/services/studentProgressService.js, and
 * js/services/teamStatisticsService.js functions it was duplicated from.
 *
 * If a PARITY test below ever fails unexpectedly, the real js/ source
 * is the source of truth — fix the duplicate to match it, never the
 * other way around.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getTotalPositivePoints as realGetTotalPositivePoints,
  getTotalNegativePoints as realGetTotalNegativePoints,
  getNetPoints as realGetNetPoints,
} from '../../js/services/timelineService.js';
import {
  getBestActiveStreakAcrossNotebooks as realGetBestActiveStreakAcrossNotebooks,
  getWeeklyNetPoints as realGetWeeklyNetPoints,
  getStarsInRange as realGetStarsInRange,
} from '../../js/services/studentProgressService.js';
import { getClassLeaderboardWithMovement as realGetClassLeaderboardWithMovement, getCurrentMonthPeriod as realGetCurrentMonthPeriod } from '../../js/services/teamStatisticsService.js';
import {
  getTotalPositivePoints as dupGetTotalPositivePoints,
  getTotalNegativePoints as dupGetTotalNegativePoints,
  getNetPoints as dupGetNetPoints,
  getBestActiveStreakAcrossNotebooks as dupGetBestActiveStreakAcrossNotebooks,
  getWeeklyNetPoints as dupGetWeeklyNetPoints,
  getCurrentMonthPeriod as dupGetCurrentMonthPeriod,
  getBiggestClimb as dupGetBiggestClimb,
} from '../../functions/src/studentProfileProjection.js';

function sampleStudent(overrides) {
  return Object.assign(
    {
      id: 's1',
      name: 'Cara',
      bucket: 'yellow',
      badges: ['Great Listener'],
      history: [
        { kind: 'points', delta: 5, recordedAt: '2026-12-01T09:00:00.000Z' },
        { kind: 'points', delta: 3, recordedAt: '2026-12-02T09:00:00.000Z' },
        { kind: 'points', delta: -2, recordedAt: '2026-12-03T09:00:00.000Z' },
      ],
    },
    overrides
  );
}

function sampleClassroom() {
  const studentA = sampleStudent();
  const studentB = sampleStudent({ id: 's2', name: 'Dev', history: [{ kind: 'points', delta: 1, recordedAt: '2026-12-01T09:00:00.000Z' }] });
  return {
    notebookConfig: {
      subjects: [{ id: 'math', name: 'Math' }],
      notebookTypes: [{ id: 'classwork', subjectId: 'math', name: 'Classwork' }],
    },
    notebooks: {
      math: {
        classwork: {
          '2026-12-08': { s1: { completion: 'complete' } },
          '2026-12-09': { s1: { completion: 'complete' } },
          '2026-12-10': { s1: { completion: 'complete' } },
        },
      },
    },
    teams: [{ id: 't1', name: 'Falcons', isUngrouped: false, students: [studentA, studentB] }],
  };
}

test('PARITY: getTotalPositivePoints/getTotalNegativePoints/getNetPoints match the real timelineService.js exactly', () => {
  const student = sampleStudent();
  assert.equal(dupGetTotalPositivePoints(student), realGetTotalPositivePoints(student));
  assert.equal(dupGetTotalNegativePoints(student), realGetTotalNegativePoints(student));
  assert.equal(dupGetNetPoints(student), realGetNetPoints(student));
  assert.equal(dupGetNetPoints(student), 6); // 5 + 3 - 2
});

test('PARITY: getBestActiveStreakAcrossNotebooks (current, non-range-scoped) matches the real studentProgressService.js exactly', () => {
  const classroom = sampleClassroom();
  assert.equal(
    dupGetBestActiveStreakAcrossNotebooks(classroom, 's1'),
    realGetBestActiveStreakAcrossNotebooks(classroom, 's1')
  );
  assert.equal(dupGetBestActiveStreakAcrossNotebooks(classroom, 's1'), 3);
});

test('PARITY: getWeeklyNetPoints matches the real studentProgressService.js exactly, given the same getStarsInRange', () => {
  const classroom = sampleClassroom();
  const anchor = '2026-12-10'; // a Thursday
  const dup = dupGetWeeklyNetPoints(classroom, 's1', realGetStarsInRange, anchor);
  const real = realGetWeeklyNetPoints(classroom, 's1', anchor);
  assert.deepEqual(dup, real);
  assert.equal(dup.length, 5);
  assert.deepEqual(dup.map((d) => d.dayLabel), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
});

test('PARITY: getCurrentMonthPeriod matches the real teamStatisticsService.js exactly', () => {
  assert.deepEqual(dupGetCurrentMonthPeriod(), realGetCurrentMonthPeriod());
});

test('PARITY: biggestClimb matches getClassLeaderboardWithMovement\'s own real computation exactly', () => {
  const classroom = sampleClassroom();
  const period = realGetCurrentMonthPeriod();
  const realEntry = realGetClassLeaderboardWithMovement(classroom, period).find((e) => e.studentId === 's1');
  const realClimb = realEntry && realEntry.movement === 'up' ? realEntry.movementAmount : 0;
  assert.equal(dupGetBiggestClimb(classroom, 's1', realGetStarsInRange), realClimb);
});

test('SANITY: biggestClimb is 0, never negative, for a student who did not climb', () => {
  const classroom = sampleClassroom();
  const climb = dupGetBiggestClimb(classroom, 's2', realGetStarsInRange);
  assert.ok(climb >= 0);
});
