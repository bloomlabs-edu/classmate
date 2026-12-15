/**
 * functions/src/recognitionProjection.js
 *
 * Deploy-boundary duplicate of exactly the pure, self-contained
 * Recognition Wall math `getRecognitionForLearnerEndpoint.js` needs from
 * js/services/studentProgressService.js (rankDescending/getStarsInRange/
 * getRankInRange/getTeamStarsInRange/getTeamRankInRange/
 * getBestActiveStreakAcrossNotebooksInRange/getStreakRankInRange/
 * getOverallNotebookCompletionInRange/getNotebookCompletionRankInRange/
 * getBiggestClimber/resolveRangeForPeriod/resolvePreviousRangeForPeriod/
 * getLeaderboard/getRecognitionWinners), js/services/notebookService.js
 * (getStudentHistory), js/services/studentService.js
 * (findStudentInClassroom), and js/utils/dateHelpers.js (getTodayDateKey/
 * getWeekRange/getPreviousWeekRange/getMonthRange/isDateKeyInRange/
 * getMondayStartOfWeek/shiftDateKey/toDateKey) — NOT a re-export, for the
 * same Cloud Functions packaging reason documented in
 * ./notebookObligationsProjection.js's own header comment, and the exact
 * continuation of the deferral ./standingsProjection.js's own header
 * comment explicitly called out: "the entire getLeaderboard()/
 * getRecognitionWinners() stack ... is real, separate, larger work this
 * slice deliberately does not attempt."
 *
 * Every function below is copied VERBATIM from its real source (only
 * JSDoc trimmed), proven byte-for-byte behaviorally identical by
 * tests/functions/recognitionProjection.test.js — a parity test for all
 * 5 categories across all applicable periods. If this file and the real
 * js/services/ originals ever disagree, the originals are the source of
 * truth; fix this file to match them, never the other way around.
 *
 * NON-OBVIOUS, LOAD-BEARING FINDING (do not "fix" this while porting):
 * Longest Streak and Notebook Champion read the LEGACY Notebook
 * REGISTER (notebookService.js's own getStudentHistory(), keyed off
 * `classroom.notebooks[subjectId][notebookTypeId][dateKey][studentId]`)
 * — a structurally different, older data model than the CHECKPOINT
 * system (`classroom.notebookChecks`-shaped) that
 * ./notebookStatusProjection.js/./notebookObligationsProjection.js
 * already duplicate for the "My Notebook" obligations endpoint. This is
 * not an oversight to reconcile here: js/services/studentProgressService.js
 * itself explicitly reads only the Register, and
 * js/services/notebookService.js's own header comment confirms this is
 * deliberate ("Star Performer should ... go through studentProgressService,
 * not query this file's data shape directly, so there's exactly one
 * calculation engine"). Recognition criteria are preserved exactly as
 * ClassMate computes them today — including this legacy data dependency
 * — never changed or "modernized" onto the Checkpoint system as a side
 * effect of this port.
 */

import { getRecognitionCategoryById } from './recognitionCategoriesData.js';

// ---------------------------------------------------------------------
// Date helpers (verbatim copy of js/utils/dateHelpers.js's own pure
// functions)
// ---------------------------------------------------------------------

function toDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getTodayDateKey() {
  return toDateKey(new Date());
}

function shiftDateKey(dateKey, deltaDays) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + deltaDays);
  return toDateKey(date);
}

function getMondayStartOfWeek(dateKey) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  const dayOfWeek = date.getDay(); // 0 = Sunday, 1 = Monday, ...
  const deltaToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  date.setDate(date.getDate() + deltaToMonday);
  return toDateKey(date);
}

function getWeekRange(dateKey = getTodayDateKey()) {
  const start = getMondayStartOfWeek(dateKey);
  const end = shiftDateKey(start, 6);
  return { start, end };
}

function getPreviousWeekRange(dateKey = getTodayDateKey()) {
  const currentStart = getMondayStartOfWeek(dateKey);
  const previousStart = shiftDateKey(currentStart, -7);
  return { start: previousStart, end: shiftDateKey(previousStart, 6) };
}

function getMonthRange(dateKey = getTodayDateKey()) {
  const [year, month] = dateKey.split('-').map(Number);
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const end = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

function isDateKeyInRange(dateKey, { start, end }) {
  return dateKey >= start && dateKey <= end;
}

// ---------------------------------------------------------------------
// Verbatim copy of js/services/notebookConfigService.js's pure reads
// (same defensive-guard exception already established and documented in
// ./notebookStatusProjection.js's own header comment: a classroom with
// no `notebookConfig` field returns an empty array here instead of
// throwing, which the real functions do not guard against)
// ---------------------------------------------------------------------

function listSubjects(classroom) {
  return (classroom.notebookConfig && classroom.notebookConfig.subjects) || [];
}

function listNotebookTypes(classroom, subjectId) {
  const types = (classroom.notebookConfig && classroom.notebookConfig.notebookTypes) || [];
  return subjectId ? types.filter((type) => type.subjectId === subjectId) : types;
}

// ---------------------------------------------------------------------
// Verbatim copy of js/services/notebookService.js's getStudentHistory()
// — the LEGACY Notebook Register, see this file's own header comment.
// ---------------------------------------------------------------------

function getStudentHistory(classroom, subjectId, notebookTypeId, studentId) {
  const dates = classroom.notebooks?.[subjectId]?.[notebookTypeId] || {};
  const history = [];

  Object.keys(dates).forEach((dateKey) => {
    const entry = dates[dateKey][studentId];
    if (entry) history.push({ dateKey, ...entry });
  });

  history.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  return history;
}

// ---------------------------------------------------------------------
// Verbatim copy of js/services/studentService.js's
// findStudentInClassroom()
// ---------------------------------------------------------------------

function findStudentInClassroom(classroom, studentId) {
  for (const team of classroom.teams || []) {
    const student = team.students.find((s) => s.id === studentId);
    if (student) return { student, team };
  }
  return null;
}

// ---------------------------------------------------------------------
// Verbatim copy of js/services/studentProgressService.js
// ---------------------------------------------------------------------

const ALL_TIME_RANGE = Object.freeze({ start: '0000-01-01', end: '9999-12-31' });

function getAllStudentsWithTeams(classroom) {
  return classroom.teams.flatMap((team) => team.students.map((student) => ({ student, team })));
}

/** Verbatim copy of studentProgressService.js's rankDescending() — standard competition ranking (ties share a rank; the next distinct value skips accordingly). Mutates and returns the sorted array. */
export function rankDescending(entries, valueKey) {
  const sorted = [...entries].sort((a, b) => b[valueKey] - a[valueKey]);

  let rank = 0;
  let previousValue = null;
  sorted.forEach((entry, index) => {
    if (entry[valueKey] !== previousValue) {
      rank = index + 1;
      previousValue = entry[valueKey];
    }
    entry.rank = rank;
  });

  return sorted;
}

/** Verbatim copy: the longest complete-in-a-row run within {start, end} for one notebook (legacy Register). */
function getBestStreakInRangeForNotebook(classroom, subjectId, notebookTypeId, studentId, { start, end }) {
  const history = getStudentHistory(classroom, subjectId, notebookTypeId, studentId).filter((entry) => isDateKeyInRange(entry.dateKey, { start, end }));

  let best = 0;
  let current = 0;
  history.forEach((entry) => {
    if (entry.submission === 'absent') return;
    if (entry.completion === 'complete') {
      current += 1;
      best = Math.max(best, current);
    } else {
      current = 0;
    }
  });
  return best;
}

/** Verbatim copy: this student's best complete-in-a-row run, within {start, end}, across every configured notebook — Longest Streak's own resolver. */
export function getBestActiveStreakAcrossNotebooksInRange(classroom, studentId, { start, end }) {
  let best = 0;
  listSubjects(classroom).forEach((subject) => {
    listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      best = Math.max(best, getBestStreakInRangeForNotebook(classroom, subject.id, notebookType.id, studentId, { start, end }));
    });
  });
  return best;
}

/** Verbatim copy: aggregate completion % across every configured notebook within {start, end} — null if no entries in range (excluded from ranking). */
export function getOverallNotebookCompletionInRange(classroom, studentId, { start, end }) {
  let totalEntries = 0;
  let completeEntries = 0;

  listSubjects(classroom).forEach((subject) => {
    listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      const history = getStudentHistory(classroom, subject.id, notebookType.id, studentId)
        .filter((entry) => isDateKeyInRange(entry.dateKey, { start, end }))
        .filter((entry) => entry.submission !== 'absent');

      totalEntries += history.length;
      completeEntries += history.filter((entry) => entry.completion === 'complete').length;
    });
  });

  return totalEntries === 0 ? null : Math.round((completeEntries / totalEntries) * 100);
}

/** Verbatim copy: sum of this student's positive points logged within {start, end} — "stars" excludes deductions by design. */
export function getStarsInRange(classroom, studentId, { start, end }) {
  const found = findStudentInClassroom(classroom, studentId);
  if (!found) return 0;

  return (found.student.history || [])
    .filter((entry) => entry.kind === 'points')
    .filter((entry) => isDateKeyInRange(entry.recordedAt.slice(0, 10), { start, end }))
    .reduce((sum, entry) => sum + entry.delta, 0);
}

/** Verbatim copy: every student's star total within {start, end}, ranked. */
export function getRankInRange(classroom, { start, end }) {
  const withStars = getAllStudentsWithTeams(classroom).map(({ student, team }) => ({
    studentId: student.id,
    studentName: student.name,
    teamId: team.id,
    bucket: student.bucket,
    stars: getStarsInRange(classroom, student.id, { start, end }),
  }));

  return rankDescending(withStars, 'stars');
}

/** Verbatim copy: sum of every student's stars on one team, within {start, end} — for Team Champion. */
export function getTeamStarsInRange(classroom, teamId, { start, end }) {
  const team = classroom.teams.find((t) => t.id === teamId);
  if (!team) return 0;
  return team.students.reduce((sum, student) => sum + getStarsInRange(classroom, student.id, { start, end }), 0);
}

/** Verbatim copy: every team's star total within {start, end}, ranked — Team Champion's own resolver. */
export function getTeamRankInRange(classroom, { start, end }) {
  const withStars = classroom.teams.map((team) => ({
    teamId: team.id,
    teamName: team.name,
    stars: getTeamStarsInRange(classroom, team.id, { start, end }),
  }));

  return rankDescending(withStars, 'stars');
}

/** Verbatim copy: every student's best complete-in-a-row streak within {start, end}, ranked — Longest Streak's own resolver. */
export function getStreakRankInRange(classroom, { start, end }) {
  const withStreaks = getAllStudentsWithTeams(classroom).map(({ student, team }) => ({
    studentId: student.id,
    studentName: student.name,
    teamId: team.id,
    bucket: student.bucket,
    streak: getBestActiveStreakAcrossNotebooksInRange(classroom, student.id, { start, end }),
  }));

  return rankDescending(withStreaks, 'streak');
}

/** Verbatim copy: every student's overall notebook completion % within {start, end}, ranked — students with no notebook activity in range excluded entirely. */
export function getNotebookCompletionRankInRange(classroom, { start, end }) {
  const withCompletion = getAllStudentsWithTeams(classroom)
    .map(({ student, team }) => ({
      studentId: student.id,
      studentName: student.name,
      teamId: team.id,
      bucket: student.bucket,
      completionPercent: getOverallNotebookCompletionInRange(classroom, student.id, { start, end }),
    }))
    .filter((entry) => entry.completionPercent !== null);

  return rankDescending(withCompletion, 'completionPercent');
}

function studentHasHistoryBefore(classroom, studentId, dateKey) {
  const found = findStudentInClassroom(classroom, studentId);
  if (!found) return false;
  return (found.student.history || []).some((entry) => entry.recordedAt.slice(0, 10) < dateKey);
}

/** Verbatim copy: whoever's star rank improved the most from previousRange to currentRange — co-winners included, empty array if nobody climbed. */
export function getBiggestClimber(classroom, { currentRange, previousRange }) {
  const currentRanks = getRankInRange(classroom, currentRange);
  const previousRanks = getRankInRange(classroom, previousRange);
  const previousRankByStudentId = new Map(previousRanks.map((entry) => [entry.studentId, entry]));

  const climbers = currentRanks
    .map((current) => {
      const previous = previousRankByStudentId.get(current.studentId);
      if (!previous || !studentHasHistoryBefore(classroom, current.studentId, currentRange.start)) return null;

      return {
        studentId: current.studentId,
        studentName: current.studentName,
        teamId: current.teamId,
        bucket: current.bucket,
        previousRank: previous.rank,
        currentRank: current.rank,
        movement: previous.rank - current.rank,
        stars: current.stars,
      };
    })
    .filter(Boolean)
    .filter((entry) => entry.movement > 0);

  if (climbers.length === 0) return [];

  const maxMovement = Math.max(...climbers.map((entry) => entry.movement));
  const topMovers = climbers.filter((entry) => entry.movement === maxMovement);

  if (topMovers.length === 1) return topMovers;

  const maxStars = Math.max(...topMovers.map((entry) => entry.stars));
  return topMovers.filter((entry) => entry.stars === maxStars);
}

function resolveRangeForPeriod(period, anchorDateKey = getTodayDateKey()) {
  if (period === 'week') return getWeekRange(anchorDateKey);
  if (period === 'month') return getMonthRange(anchorDateKey);
  return ALL_TIME_RANGE;
}

function resolvePreviousRangeForPeriod(period, anchorDateKey = getTodayDateKey()) {
  if (period === 'week') return getPreviousWeekRange(anchorDateKey);
  if (period === 'month') {
    const [year, month] = anchorDateKey.split('-').map(Number);
    const previousMonthDate = new Date(year, month - 2, 1);
    const previousMonthKey = `${previousMonthDate.getFullYear()}-${String(previousMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    return getMonthRange(previousMonthKey);
  }
  return null;
}

const VALUE_KEY_BY_RESOLVER = Object.freeze({
  stars: 'stars',
  streak: 'streak',
  notebook_completion: 'completionPercent',
  team_stars: 'stars',
});

/**
 * Verbatim copy of studentProgressService.js's getLeaderboard() —
 * signature intentionally kept identical to the real function
 * (categoryId string, not a category object) so this stays a true
 * verbatim port, not a reshaped adaptation: the real function also
 * resolves categoryId -> category via getRecognitionCategoryById()
 * internally. The full ranked list for one recognition category/period.
 */
export function getLeaderboard(classroom, categoryId, period, anchorDateKey = getTodayDateKey()) {
  const category = getRecognitionCategoryById(categoryId);
  if (!category || !category.periods.includes(period)) return [];

  const range = resolveRangeForPeriod(period, anchorDateKey);

  switch (category.resolverId) {
    case 'stars':
      return getRankInRange(classroom, range);
    case 'streak':
      return getStreakRankInRange(classroom, range);
    case 'notebook_completion':
      return getNotebookCompletionRankInRange(classroom, range);
    case 'team_stars':
      return getTeamRankInRange(classroom, range);
    case 'biggest_climber': {
      const previousRange = resolvePreviousRangeForPeriod(period, anchorDateKey);
      return previousRange ? getBiggestClimber(classroom, { currentRange: range, previousRange }) : [];
    }
    default:
      return [];
  }
}

/** Verbatim copy: whoever actually won this category/period — rank-1 ties included, excluded entirely if the winning value is zero. Biggest Climber's leaderboard is already just the winners. */
export function getRecognitionWinners(classroom, categoryId, period, anchorDateKey = getTodayDateKey()) {
  const category = getRecognitionCategoryById(categoryId);
  if (!category) return [];

  if (category.resolverId === 'biggest_climber') {
    return getLeaderboard(classroom, categoryId, period, anchorDateKey);
  }

  const leaderboard = getLeaderboard(classroom, categoryId, period, anchorDateKey);
  const valueKey = VALUE_KEY_BY_RESOLVER[category.resolverId];

  return leaderboard.filter((entry) => entry.rank === 1 && (!valueKey || entry[valueKey] > 0));
}
