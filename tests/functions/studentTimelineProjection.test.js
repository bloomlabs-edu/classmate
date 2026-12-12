/**
 * tests/functions/studentTimelineProjection.test.js
 *
 * Pure-logic parity test — no Firestore, no emulator, no network.
 * Proves functions/src/studentTimelineProjection.js's
 * getEventsForStudent() stays behaviorally identical to the real
 * js/services/studentEventService.js it was deliberately duplicated
 * from, the same shape standingsProjection.test.js/
 * notebookObligationsProjection.test.js already establish.
 *
 * If this PARITY test ever fails unexpectedly,
 * js/services/studentEventService.js is the source of truth; fix
 * functions/src/studentTimelineProjection.js to match it, never the
 * other way around.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventsForStudent as realGetEventsForStudent } from '../../js/services/studentEventService.js';
import { getEventsForStudent as dupGetEventsForStudent } from '../../functions/src/studentTimelineProjection.js';

function buildFixtureClassroom() {
  return {
    studentEvents: [
      { id: 'e1', studentId: 's1', type: 'star_awarded', category: 'Recognition', title: 'Star!', message: 'Nice.', payload: {}, createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'e2', studentId: 's2', type: 'star_awarded', category: 'Recognition', title: 'Star!', message: 'Nice.', payload: {}, createdAt: '2026-11-02T00:00:00.000Z' },
      { id: 'e3', studentId: 's1', type: 'badge_awarded', category: 'Recognition', title: 'Badge!', message: 'Helper.', payload: { badgeName: 'Helper' }, createdAt: '2026-11-05T00:00:00.000Z' },
    ],
  };
}

test('PARITY: getEventsForStudent — filters to one student, newest first', () => {
  const classroom = buildFixtureClassroom();
  const real = realGetEventsForStudent(classroom, 's1');
  const dup = dupGetEventsForStudent(classroom, 's1');
  assert.deepEqual(real, dup);
  assert.deepEqual(dup.map((e) => e.id), ['e3', 'e1']); // newest first, s2's e2 excluded
});

test('PARITY: no studentEvents field at all -> empty array on both', () => {
  const classroom = {};
  assert.deepEqual(realGetEventsForStudent(classroom, 's1'), dupGetEventsForStudent(classroom, 's1'));
  assert.deepEqual(dupGetEventsForStudent(classroom, 's1'), []);
});

test('PARITY: a student with zero matching events -> empty array on both', () => {
  const classroom = buildFixtureClassroom();
  assert.deepEqual(realGetEventsForStudent(classroom, 'no-such-student'), dupGetEventsForStudent(classroom, 'no-such-student'));
});
