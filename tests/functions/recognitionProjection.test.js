/**
 * tests/functions/recognitionProjection.test.js
 *
 * Pure-logic parity test — no Firestore, no emulator, no network.
 * Proves functions/src/recognitionProjection.js stays behaviorally
 * identical to the real js/services/studentProgressService.js it was
 * deliberately duplicated from (deploy-boundary duplicate — see that
 * file's own header comment), covering all 5 Recognition Wall
 * categories across every period each one supports.
 *
 * If a PARITY test below ever fails unexpectedly, the real
 * js/services/studentProgressService.js is the source of truth — fix
 * functions/src/recognitionProjection.js to match it, never the other
 * way around.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rankDescending as realRankDescending,
  getStarsInRange as realGetStarsInRange,
  getRankInRange as realGetRankInRange,
  getTeamStarsInRange as realGetTeamStarsInRange,
  getTeamRankInRange as realGetTeamRankInRange,
  getBestActiveStreakAcrossNotebooksInRange as realGetBestActiveStreakAcrossNotebooksInRange,
  getStreakRankInRange as realGetStreakRankInRange,
  getOverallNotebookCompletionInRange as realGetOverallNotebookCompletionInRange,
  getNotebookCompletionRankInRange as realGetNotebookCompletionRankInRange,
  getBiggestClimber as realGetBiggestClimber,
  getLeaderboard as realGetLeaderboard,
  getRecognitionWinners as realGetRecognitionWinners,
} from '../../js/services/studentProgressService.js';
import {
  rankDescending as dupRankDescending,
  getStarsInRange as dupGetStarsInRange,
  getRankInRange as dupGetRankInRange,
  getTeamStarsInRange as dupGetTeamStarsInRange,
  getTeamRankInRange as dupGetTeamRankInRange,
  getBestActiveStreakAcrossNotebooksInRange as dupGetBestActiveStreakAcrossNotebooksInRange,
  getStreakRankInRange as dupGetStreakRankInRange,
  getOverallNotebookCompletionInRange as dupGetOverallNotebookCompletionInRange,
  getNotebookCompletionRankInRange as dupGetNotebookCompletionRankInRange,
  getBiggestClimber as dupGetBiggestClimber,
  getLeaderboard as dupGetLeaderboard,
  getRecognitionWinners as dupGetRecognitionWinners,
} from '../../functions/src/recognitionProjection.js';
import { RECOGNITION_CATEGORIES } from '../../functions/src/recognitionCategoriesData.js';
import { RECOGNITION_CATEGORIES as realRecognitionCategories } from '../../js/config/recognitionCategories.js';

// Anchor: Friday 2026-11-20 -> current week Mon 2026-11-16..Sun 2026-11-22;
// previous week Mon 2026-11-09..Sun 2026-11-15; current month Nov 2026.
const ANCHOR = '2026-11-20';
const WEEK = { start: '2026-11-16', end: '2026-11-22' };
const PREVIOUS_WEEK = { start: '2026-11-09', end: '2026-11-15' };

function buildFixtureClassroom() {
  return {
    notebookConfig: {
      subjects: [{ id: 'math', name: 'Math' }],
      notebookTypes: [{ id: 'nb1', subjectId: 'math', name: 'Classwork' }],
    },
    notebooks: {
      math: {
        nb1: {
          '2026-10-01': { s1: { submission: 'submitted', completion: 'complete' } },
          '2026-11-16': {
            s1: { submission: 'submitted', completion: 'complete' },
            s2: { submission: 'submitted', completion: 'complete' },
          },
          '2026-11-17': {
            s1: { submission: 'submitted', completion: 'complete' },
            s2: { submission: 'submitted', completion: 'incomplete' },
          },
          '2026-11-18': {
            s1: { submission: 'submitted', completion: 'complete' },
            s2: { submission: 'absent' },
          },
        },
      },
    },
    teams: [
      {
        id: 't1',
        name: 'Falcons',
        students: [
          {
            id: 's1', name: 'Ava', bucket: 'A',
            history: [
              { id: 'h1', kind: 'points', delta: 1, recordedAt: '2026-10-01T00:00:00.000Z' },
              { id: 'h2', kind: 'points', delta: 2, recordedAt: '2026-11-10T00:00:00.000Z' },
              { id: 'h3', kind: 'points', delta: 5, recordedAt: '2026-11-17T00:00:00.000Z' },
            ],
          },
          {
            id: 's2', name: 'Ben', bucket: 'B',
            history: [
              { id: 'h4', kind: 'points', delta: 1, recordedAt: '2026-10-01T00:00:00.000Z' },
              { id: 'h5', kind: 'points', delta: 5, recordedAt: '2026-11-11T00:00:00.000Z' },
              { id: 'h6', kind: 'points', delta: 1, recordedAt: '2026-11-18T00:00:00.000Z' },
            ],
          },
        ],
      },
      {
        id: 't2',
        name: 'Tigers',
        students: [
          {
            id: 's3', name: 'Cara', bucket: 'A',
            history: [
              { id: 'h7', kind: 'points', delta: 1, recordedAt: '2026-10-01T00:00:00.000Z' },
              { id: 'h8', kind: 'points', delta: 1, recordedAt: '2026-11-12T00:00:00.000Z' },
              { id: 'h9', kind: 'points', delta: 10, recordedAt: '2026-11-19T00:00:00.000Z' },
            ],
          },
        ],
      },
      {
        id: 'ungrouped', name: 'Ungrouped', isUngrouped: true,
        students: [{ id: 's4', name: 'Dev', bucket: 'A', history: [] }],
      },
    ],
  };
}

// --- Category data parity: the duplicated data file must list the exact same 5 categories ---
test('PARITY: recognitionCategoriesData mirrors js/config/recognitionCategories.js exactly', () => {
  assert.deepEqual(RECOGNITION_CATEGORIES, realRecognitionCategories);
});

// --- Low-level building blocks ---
test('PARITY: rankDescending', () => {
  const entries = () => [{ id: 'a', v: 5 }, { id: 'b', v: 10 }, { id: 'c', v: 10 }];
  assert.deepEqual(realRankDescending(entries(), 'v'), dupRankDescending(entries(), 'v'));
});

test('PARITY: getStarsInRange — positive-only within range', () => {
  const classroom = buildFixtureClassroom();
  assert.equal(realGetStarsInRange(classroom, 's1', WEEK), dupGetStarsInRange(classroom, 's1', WEEK));
  assert.equal(realGetStarsInRange(classroom, 's1', WEEK), 5);
});

test('PARITY: getRankInRange — Star Performer resolver, current week', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetRankInRange(classroom, WEEK), dupGetRankInRange(classroom, WEEK));
  const dup = dupGetRankInRange(classroom, WEEK);
  assert.equal(dup.find((e) => e.studentId === 's3').rank, 1); // Cara: 10 stars this week
});

test('PARITY: getTeamStarsInRange / getTeamRankInRange — Team Champion resolver, includes Ungrouped (no isUngrouped filter, unlike live Team Standings)', () => {
  const classroom = buildFixtureClassroom();
  assert.equal(realGetTeamStarsInRange(classroom, 't1', WEEK), dupGetTeamStarsInRange(classroom, 't1', WEEK));
  assert.deepEqual(realGetTeamRankInRange(classroom, WEEK), dupGetTeamRankInRange(classroom, WEEK));
  const dup = dupGetTeamRankInRange(classroom, WEEK);
  assert.ok(dup.some((t) => t.teamId === 'ungrouped')); // confirms no Ungrouped exclusion here
  assert.equal(dup.find((t) => t.teamId === 't2').rank, 1); // Tigers (Cara, 10) beats Falcons (Ava+Ben, 6)
});

test('PARITY: getBestActiveStreakAcrossNotebooksInRange / getStreakRankInRange — Longest Streak resolver (legacy Register, absence-neutral)', () => {
  const classroom = buildFixtureClassroom();
  assert.equal(realGetBestActiveStreakAcrossNotebooksInRange(classroom, 's1', WEEK), dupGetBestActiveStreakAcrossNotebooksInRange(classroom, 's1', WEEK));
  assert.equal(realGetBestActiveStreakAcrossNotebooksInRange(classroom, 's1', WEEK), 3); // 3 complete days in a row
  assert.deepEqual(realGetStreakRankInRange(classroom, WEEK), dupGetStreakRankInRange(classroom, WEEK));
  const dup = dupGetStreakRankInRange(classroom, WEEK);
  assert.equal(dup.find((e) => e.studentId === 's1').rank, 1);
});

test('PARITY: getOverallNotebookCompletionInRange / getNotebookCompletionRankInRange — Notebook Champion resolver, no-activity students excluded', () => {
  const classroom = buildFixtureClassroom();
  assert.equal(realGetOverallNotebookCompletionInRange(classroom, 's1', WEEK), dupGetOverallNotebookCompletionInRange(classroom, 's1', WEEK));
  assert.equal(realGetOverallNotebookCompletionInRange(classroom, 's1', WEEK), 100);
  assert.deepEqual(realGetNotebookCompletionRankInRange(classroom, WEEK), dupGetNotebookCompletionRankInRange(classroom, WEEK));
  const dup = dupGetNotebookCompletionRankInRange(classroom, WEEK);
  assert.ok(!dup.some((e) => e.studentId === 's3')); // Cara has zero notebook entries in range -> excluded, not ranked at 0
});

test('PARITY: getBiggestClimber — co-winners, zero-prior-history excludes entirely', () => {
  const classroom = buildFixtureClassroom();
  const range = { currentRange: WEEK, previousRange: PREVIOUS_WEEK };
  assert.deepEqual(realGetBiggestClimber(classroom, range), dupGetBiggestClimber(classroom, range));
  const dup = dupGetBiggestClimber(classroom, range);
  assert.equal(dup.length, 1);
  assert.equal(dup[0].studentId, 's3'); // Cara: previous rank 3 -> current rank 1
  assert.ok(!dup.some((e) => e.studentId === 's4')); // Dev has zero prior history -> excluded regardless of movement
});

// --- The single dispatch entry points every category actually goes through ---
for (const category of RECOGNITION_CATEGORIES) {
  for (const period of category.periods) {
    test(`PARITY: getLeaderboard(${category.id}, ${period})`, () => {
      const classroom = buildFixtureClassroom();
      assert.deepEqual(
        realGetLeaderboard(classroom, category.id, period, ANCHOR),
        dupGetLeaderboard(classroom, category.id, period, ANCHOR),
      );
    });

    test(`PARITY: getRecognitionWinners(${category.id}, ${period})`, () => {
      const classroom = buildFixtureClassroom();
      assert.deepEqual(
        realGetRecognitionWinners(classroom, category.id, period, ANCHOR),
        dupGetRecognitionWinners(classroom, category.id, period, ANCHOR),
      );
    });
  }
}

test('SANITY: Star Performer winner this week is Cara (10 stars, nobody else close)', () => {
  const classroom = buildFixtureClassroom();
  const winners = dupGetRecognitionWinners(classroom, 'star_performer', 'week', ANCHOR);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].studentId, 's3');
});

test('SANITY: an all-zero classroom crowns no Star Performer (winning value must be > 0)', () => {
  const classroom = { notebookConfig: { subjects: [], notebookTypes: [] }, notebooks: {}, teams: [{ id: 't1', name: 'Solo', students: [{ id: 's1', name: 'Zed', history: [] }] }] };
  assert.deepEqual(dupGetRecognitionWinners(classroom, 'star_performer', 'all_time', ANCHOR), []);
  assert.deepEqual(realGetRecognitionWinners(classroom, 'star_performer', 'all_time', ANCHOR), []);
});

test('SANITY: getLeaderboard for an unsupported category/period pair (biggest_climber + all_time) returns empty, both real and dup', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetLeaderboard(classroom, 'biggest_climber', 'all_time', ANCHOR), []);
  assert.deepEqual(dupGetLeaderboard(classroom, 'biggest_climber', 'all_time', ANCHOR), []);
});
