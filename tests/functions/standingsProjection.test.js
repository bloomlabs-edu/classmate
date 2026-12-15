/**
 * tests/functions/standingsProjection.test.js
 *
 * Pure-logic parity test — no Firestore, no emulator, no network.
 * Proves functions/src/standingsProjection.js stays behaviorally
 * identical to the real js/services/teamStatisticsService.js and
 * js/services/timelineService.js it was deliberately duplicated from
 * (deploy-boundary duplicate — see that file's own header comment),
 * the same shape tests/functions/notebookObligationsProjection.test.js
 * already established for a different service.
 *
 * If a PARITY test below ever fails unexpectedly, the real
 * js/services/ files are the source of truth — fix
 * functions/src/standingsProjection.js to match them, never the other
 * way around.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getLiveTeamStandings as realGetLiveTeamStandings,
  getLiveTeamStandingsWithMovement as realGetLiveTeamStandingsWithMovement,
  getLiveStudentStandings as realGetLiveStudentStandings,
} from '../../js/services/teamStatisticsService.js';
import { getNetPointsInCurrentPeriod as realGetNetPointsInCurrentPeriod } from '../../js/services/timelineService.js';
import { rankDescending as realRankDescending } from '../../js/services/studentProgressService.js';
import {
  getLiveTeamStandings as dupGetLiveTeamStandings,
  getLiveTeamStandingsWithMovement as dupGetLiveTeamStandingsWithMovement,
  getLiveStudentStandings as dupGetLiveStudentStandings,
  getNetPointsInCurrentPeriod as dupGetNetPointsInCurrentPeriod,
  rankDescending as dupRankDescending,
} from '../../functions/src/standingsProjection.js';

function buildFixtureClassroom() {
  return {
    currentScoringPeriodStartedAt: '2026-11-15T00:00:00.000Z',
    teams: [
      {
        id: 't1',
        name: 'Team Falcons',
        students: [
          { id: 's1', name: 'Ava', history: [
            { id: 'h1', kind: 'points', delta: 3, recordedAt: '2026-11-20T00:00:00.000Z' },
            { id: 'h2', kind: 'points', delta: -1, recordedAt: '2026-11-21T00:00:00.000Z' },
            { id: 'h3', kind: 'points', delta: 2, recordedAt: '2026-11-01T00:00:00.000Z' }, // before the period, excluded
          ] },
          { id: 's2', name: 'Ben', history: [{ id: 'h4', kind: 'points', delta: 1, recordedAt: '2026-11-22T00:00:00.000Z' }] },
        ],
      },
      {
        id: 't2',
        name: 'Team Tigers',
        students: [{ id: 's3', name: 'Cara', history: [{ id: 'h5', kind: 'points', delta: 10, recordedAt: '2026-11-23T00:00:00.000Z' }] }],
      },
      { id: 'ungrouped', name: 'Ungrouped', isUngrouped: true, students: [{ id: 's4', name: 'Dev', history: [] }] },
    ],
  };
}

test('PARITY: rankDescending', () => {
  const entries = () => [{ id: 'a', score: 5 }, { id: 'b', score: 10 }, { id: 'c', score: 10 }, { id: 'd', score: 0 }];
  assert.deepEqual(realRankDescending(entries(), 'score'), dupRankDescending(entries(), 'score'));
});

test('PARITY: getNetPointsInCurrentPeriod — excludes history before the period start, nets positive/negative', () => {
  const classroom = buildFixtureClassroom();
  const student = classroom.teams[0].students[0];
  const real = realGetNetPointsInCurrentPeriod(classroom, student);
  const dup = dupGetNetPointsInCurrentPeriod(classroom, student);
  assert.equal(real, dup);
  assert.equal(real, 2); // 3 - 1, the 2026-11-01 entry excluded
});

test('PARITY: getNetPointsInCurrentPeriod with no currentScoringPeriodStartedAt (since the beginning)', () => {
  const classroom = { teams: [] };
  const student = { history: [{ kind: 'points', delta: 4, recordedAt: '2020-01-01T00:00:00.000Z' }] };
  assert.equal(realGetNetPointsInCurrentPeriod(classroom, student), dupGetNetPointsInCurrentPeriod(classroom, student));
});

test('PARITY: getLiveTeamStandings — Ungrouped excluded, ranked by net score', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetLiveTeamStandings(classroom), dupGetLiveTeamStandings(classroom));
  const dup = dupGetLiveTeamStandings(classroom);
  assert.ok(!dup.some((t) => t.teamId === 'ungrouped'));
  assert.equal(dup.find((t) => t.teamId === 't2').rank, 1); // Cara's +10 beats Falcons' 2+1=3
});

test('PARITY: getLiveTeamStandingsWithMovement', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetLiveTeamStandingsWithMovement(classroom), dupGetLiveTeamStandingsWithMovement(classroom));
});

test('PARITY: getLiveStudentStandings — one team\'s own members ranked', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetLiveStudentStandings(classroom, 't1'), dupGetLiveStudentStandings(classroom, 't1'));
});

test('PARITY: getLiveStudentStandings for a team that does not exist -> empty array on both', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetLiveStudentStandings(classroom, 'no-such-team'), dupGetLiveStudentStandings(classroom, 'no-such-team'));
  assert.deepEqual(dupGetLiveStudentStandings(classroom, 'no-such-team'), []);
});
