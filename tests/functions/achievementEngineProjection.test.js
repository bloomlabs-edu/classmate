/**
 * tests/functions/achievementEngineProjection.test.js
 *
 * Pure-logic parity test — no Firestore, no emulator, no network.
 * Proves functions/src/achievementEngineProjection.js stays behaviorally
 * identical to the real js/services/achievementEngine.js +
 * js/config/badgeDefinitions.js it was deliberately duplicated from.
 *
 * If a PARITY test below ever fails unexpectedly, the real js/ source
 * is the source of truth — fix the duplicate to match it, never the
 * other way around.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeStudentBadges as realSummarizeStudentBadges } from '../../js/services/achievementEngine.js';
import {
  BADGE_DEFINITIONS as realBadgeDefinitions,
  BADGE_THEMES as realBadgeThemes,
  getBadgeDefinition as realGetBadgeDefinition,
  getBadgeStage as realGetBadgeStage,
  getNextMilestone as realGetNextMilestone,
} from '../../js/config/badgeDefinitions.js';
import {
  summarizeStudentBadges as dupSummarizeStudentBadges,
  getBadgeDefinition as dupGetBadgeDefinition,
  getBadgeStage as dupGetBadgeStage,
  getNextMilestone as dupGetNextMilestone,
  BADGE_DEFINITIONS as dupBadgeDefinitions,
  BADGE_THEMES as dupBadgeThemes,
} from '../../functions/src/achievementEngineProjection.js';

function event(overrides) {
  return {
    id: 'evt',
    studentId: 's1',
    badgeFamily: 'weekly-standing',
    recognitionType: 'winning-team-member',
    cycleId: 'c1',
    cycleLabel: '2026-01-05',
    teamId: 't1',
    teamName: 'Falcons',
    standing: 10,
    awardedAt: '2026-01-05T00:00:00.000Z',
    ...overrides,
  };
}

test('PARITY: catalog data (BADGE_DEFINITIONS, BADGE_THEMES) is byte-identical to the real catalog', () => {
  assert.deepEqual(dupBadgeDefinitions, realBadgeDefinitions);
  assert.deepEqual(dupBadgeThemes, realBadgeThemes);
});

test('PARITY: getBadgeDefinition for every real (family, recognitionType) pair', () => {
  for (const def of realBadgeDefinitions) {
    assert.deepEqual(dupGetBadgeDefinition(def.family, def.recognitionType), realGetBadgeDefinition(def.family, def.recognitionType));
  }
  assert.equal(dupGetBadgeDefinition('nonexistent', 'nope'), realGetBadgeDefinition('nonexistent', 'nope'));
});

test('PARITY: getBadgeStage across every real threshold boundary', () => {
  for (const level of [0, 1, 2, 3, 4, 5, 9, 10, 19, 20, 21, 50, 100]) {
    assert.deepEqual(dupGetBadgeStage(level), realGetBadgeStage(level));
  }
});

test('PARITY: getNextMilestone across every real threshold boundary', () => {
  for (const level of [0, 1, 4, 5, 9, 10, 19, 20, 49, 50, 51, 1000]) {
    assert.equal(dupGetNextMilestone(level), realGetNextMilestone(level));
  }
});

test('PARITY: summarizeStudentBadges — single badge, multiple events, level = count', () => {
  const events = [
    event({ id: 'e1', awardedAt: '2026-01-05T00:00:00.000Z' }),
    event({ id: 'e2', awardedAt: '2026-01-12T00:00:00.000Z' }),
    event({ id: 'e3', awardedAt: '2026-01-19T00:00:00.000Z' }),
  ];
  assert.deepEqual(dupSummarizeStudentBadges(events), realSummarizeStudentBadges(events));
});

test('PARITY: summarizeStudentBadges — multiple distinct badge types for the same student', () => {
  const events = [
    event({ id: 'e1', recognitionType: 'winning-team-member' }),
    event({ id: 'e2', recognitionType: 'winning-team-member', awardedAt: '2026-01-12T00:00:00.000Z' }),
    event({ id: 'e3', badgeFamily: 'notebook-habits', recognitionType: 'organization', awardedAt: '2026-02-01T00:00:00.000Z' }),
  ];
  assert.deepEqual(dupSummarizeStudentBadges(events), realSummarizeStudentBadges(events));
});

test('PARITY: summarizeStudentBadges — a badge type no longer in the catalog is skipped, not rendered as unknown data', () => {
  const events = [event({ id: 'e1', badgeFamily: 'retired-family', recognitionType: 'retired-type' })];
  assert.deepEqual(dupSummarizeStudentBadges(events), realSummarizeStudentBadges(events));
  assert.deepEqual(dupSummarizeStudentBadges(events), []);
});

test('PARITY: summarizeStudentBadges — zero events returns an empty array, both real and dup', () => {
  assert.deepEqual(dupSummarizeStudentBadges([]), realSummarizeStudentBadges([]));
  assert.deepEqual(dupSummarizeStudentBadges([]), []);
});

test('SANITY: a student at level 7 sits in the "established" stage with milestone 10 next', () => {
  const events = Array.from({ length: 7 }, (_, i) => event({ id: `e${i}`, awardedAt: `2026-0${(i % 9) + 1}-01T00:00:00.000Z` }));
  const [summary] = dupSummarizeStudentBadges(events);
  assert.equal(summary.level, 7);
  assert.equal(summary.stage.id, 'established');
  assert.equal(summary.nextMilestone, 10);
});
