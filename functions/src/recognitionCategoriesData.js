/**
 * functions/src/recognitionCategoriesData.js
 *
 * Deploy-boundary duplicate of js/config/recognitionCategories.js — pure
 * data, no services-layer dependency in the original either, duplicated
 * here only because Cloud Functions packages `functions/` alone at
 * deploy time (same constraint documented in
 * ./notebookObligationsProjection.js's own header comment).
 *
 * Verbatim copy of RECOGNITION_CATEGORIES/RECOGNITION_PERIODS/
 * listRecognitionCategoriesForPeriod()/getRecognitionCategoryById().
 * FUTURE_RECOGNITION_PLACEHOLDERS and the RECOGNITION_GROUP_LABELS
 * display strings are NOT duplicated here — they are UI-only concerns
 * with no bearing on what this endpoint computes or returns; a Learning
 * Hub-side consumer is free to supply its own group headings for the
 * `group` id each category already carries below.
 *
 * If this file and js/config/recognitionCategories.js ever disagree,
 * the original is the source of truth — fix this file to match it,
 * never the other way around. Parity asserted by
 * tests/functions/recognitionProjection.test.js.
 */

export const RECOGNITION_PERIODS = Object.freeze(['week', 'month', 'all_time']);

export const RECOGNITION_CATEGORIES = Object.freeze([
  {
    id: 'star_performer',
    label: 'Star Performer',
    icon: '⭐',
    group: 'performance',
    reasonText: 'Earned the most stars',
    periods: ['week', 'month', 'all_time'],
    resolverId: 'stars',
  },
  {
    id: 'longest_streak',
    label: 'Longest Learning Streak',
    icon: '🔥',
    group: 'performance',
    reasonText: 'Longest run of complete notebooks in a row',
    periods: ['week', 'month', 'all_time'],
    resolverId: 'streak',
  },
  {
    id: 'notebook_champion',
    label: 'Notebook Champion',
    icon: '📒',
    group: 'performance',
    reasonText: 'Highest notebook completion',
    periods: ['week', 'month', 'all_time'],
    resolverId: 'notebook_completion',
  },
  {
    id: 'biggest_climber',
    label: 'Biggest Climber',
    icon: '📈',
    group: 'growth',
    reasonText: 'Climbed the most positions in rank',
    periods: ['week', 'month'],
    resolverId: 'biggest_climber',
  },
  {
    id: 'team_champion',
    label: 'Team Champion',
    icon: '🤝',
    group: 'team',
    reasonText: 'Highest team star total',
    periods: ['week', 'month', 'all_time'],
    resolverId: 'team_stars',
  },
]);

export function getRecognitionCategoryById(categoryId) {
  return RECOGNITION_CATEGORIES.find((category) => category.id === categoryId) || null;
}

export function listRecognitionCategoriesForPeriod(period) {
  return RECOGNITION_CATEGORIES.filter((category) => category.periods.includes(period));
}
