/**
 * functions/src/achievementEngineProjection.js
 *
 * Deploy-boundary duplicate of js/config/badgeDefinitions.js (data,
 * verbatim) and js/services/achievementEngine.js's summarizeStudentBadges()
 * (pure logic, verbatim) — Cloud Functions only package `functions/`, not
 * `js/`, so a real import across that boundary isn't possible; this is
 * the same pattern recognitionCategoriesData.js/recognitionProjection.js
 * already use for the Recognition Wall endpoint. Parity-tested directly
 * against the real js/ source in tests/functions/achievementEngineProjection.test.js
 * — not a hand-written "expected" fixture.
 *
 * Deliberately duplicates ONLY what getAchievementEngineForLearnerEndpoint.js
 * needs to render one student's own badge summary: the catalog
 * (BADGE_DEFINITIONS/BADGE_THEMES/BADGE_STAGES/BADGE_MILESTONES) and
 * summarizeStudentBadges() itself. Does NOT duplicate buildEventsForCycle()
 * or anything that AWARDS a badge — this endpoint is strictly read-only,
 * never writes an Achievement Event, matching this bridge's established
 * "no Firestore writes anywhere" convention for every learner-facing
 * endpoint.
 */

export const BADGE_FAMILIES = Object.freeze({
  WEEKLY_STANDING: 'weekly-standing',
  NOTEBOOK_HABITS: 'notebook-habits',
});

export const BADGE_THEMES = Object.freeze({
  amber: { primary: '#C9971D', dark: '#8a6110', light: '#FBF0D9', surface: '#FFFCF5', accent: '#E4B94A' },
  blue: { primary: '#5ea6da', dark: '#2f6ea3', light: '#E6F1FB', surface: '#F7FBFE', accent: '#8DC2EA' },
  green: { primary: '#4C9A2A', dark: '#356b1d', light: '#EAF5E3', surface: '#F6FBF3', accent: '#7FBE5C' },
  purple: { primary: '#6D5AC4', dark: '#493c87', light: '#EEEBFB', surface: '#F8F7FD', accent: '#9689D6' },
});

export const BADGE_DEFINITIONS = Object.freeze([
  { family: BADGE_FAMILIES.WEEKLY_STANDING, recognitionType: 'winning-team-member', title: 'Winning Team Member', description: 'Part of the highest-scoring team when a Standing Cycle closed, with a non-negative standing of their own.', icon: 'users', theme: 'amber', assetPath: null },
  { family: BADGE_FAMILIES.WEEKLY_STANDING, recognitionType: 'team-topper', title: 'Team Topper', description: 'Highest individual standing within their own team for a Standing Cycle.', icon: 'award', theme: 'blue', assetPath: null },
  { family: BADGE_FAMILIES.WEEKLY_STANDING, recognitionType: 'climber', title: 'Climber', description: 'Strongest improvement compared with the previous Standing Cycle.', icon: 'trending-up', theme: 'green', assetPath: null },
  { family: BADGE_FAMILIES.WEEKLY_STANDING, recognitionType: 'helper', title: 'Helper', description: 'Meaningfully supported classmates.', icon: 'user-plus', theme: 'purple', assetPath: null },
  { family: BADGE_FAMILIES.NOTEBOOK_HABITS, recognitionType: 'organization', title: 'Organization', description: 'Organises notebook content neatly.', icon: 'folder', theme: 'green', assetPath: null },
  { family: BADGE_FAMILIES.NOTEBOOK_HABITS, recognitionType: 'punctuation-champion', title: 'Punctuation Champion', description: 'Correct capitalization and punctuation.', icon: 'quote', theme: 'blue', assetPath: null },
  { family: BADGE_FAMILIES.NOTEBOOK_HABITS, recognitionType: 'readiness-champion', title: 'Readiness Champion', description: 'Submits on or before the due date.', icon: 'calendar-check', theme: 'purple', assetPath: null },
]);

export function getBadgeDefinition(family, recognitionType) {
  return BADGE_DEFINITIONS.find((badge) => badge.family === family && badge.recognitionType === recognitionType) || null;
}

export const BADGE_STAGES = Object.freeze([
  { id: 'starting-out', label: 'Starting Out', min: 1 },
  { id: 'building', label: 'Building', min: 3 },
  { id: 'established', label: 'Established', min: 5 },
  { id: 'elite', label: 'Elite', min: 10 },
  { id: 'master', label: 'Master', min: 20 },
]);

export function getBadgeStage(level) {
  if (!level || level < 1) return null;
  let stage = BADGE_STAGES[0];
  for (const candidate of BADGE_STAGES) {
    if (level >= candidate.min) stage = candidate;
  }
  return stage;
}

export const BADGE_MILESTONES = Object.freeze([1, 5, 10, 20, 50]);

export function getNextMilestone(level) {
  return BADGE_MILESTONES.find((milestone) => milestone > level) ?? null;
}

/**
 * Verbatim duplicate of js/services/achievementEngine.js's own
 * summarizeStudentBadges() — same grouping-by-badge-type, same
 * level-is-a-plain-event-count derivation (never a separately-stored
 * counter), same "a badge never earned simply doesn't appear" sparse
 * convention, same skip-if-catalog-entry-removed guard.
 */
export function summarizeStudentBadges(events) {
  const byBadge = new Map();
  for (const event of events) {
    const key = `${event.badgeFamily}__${event.recognitionType}`;
    if (!byBadge.has(key)) byBadge.set(key, []);
    byBadge.get(key).push(event);
  }

  const summaries = [];
  for (const [, badgeEvents] of byBadge) {
    const sorted = [...badgeEvents].sort((a, b) => (a.awardedAt < b.awardedAt ? -1 : a.awardedAt > b.awardedAt ? 1 : 0));
    const level = sorted.length;
    const definition = getBadgeDefinition(sorted[0].badgeFamily, sorted[0].recognitionType);
    if (!definition) continue;
    summaries.push({
      definition,
      level,
      stage: getBadgeStage(level),
      nextMilestone: getNextMilestone(level),
      history: sorted,
      firstEarnedAt: sorted[0].awardedAt,
      lastEarnedAt: sorted[sorted.length - 1].awardedAt,
    });
  }

  return summaries;
}
