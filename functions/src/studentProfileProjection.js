/**
 * functions/src/studentProfileProjection.js
 *
 * Deploy-boundary duplicate of exactly the pure, self-contained math
 * getStudentProfileForLearnerEndpoint.js needs from several real source
 * files (Cloud Functions only package functions/, not js/ — the same
 * constraint every prior projection file in this directory documents).
 * Nothing here is a new computation; every function is a verbatim port
 * of a specific real function, cited inline, confirmed by this slice's
 * own parity tests.
 *
 * Sources:
 * - js/services/timelineService.js (getTotalPositivePoints/
 *   getTotalNegativePoints/getNetPoints — all-time, operate directly on
 *   a student record, never student.score, which is only a derived,
 *   resettable cache).
 * - js/services/studentProgressService.js (getCurrentStreak/
 *   getBestActiveStreakAcrossNotebooks — the CURRENT, non-range-scoped
 *   streak, distinct from recognitionProjection.js's own
 *   getBestStreakInRangeForNotebook/getBestActiveStreakAcrossNotebooksInRange,
 *   which answer a different question ("best streak within a period")
 *   — and getWeeklyNetPoints, the Mon-Fri bar-chart source).
 * - js/services/notebookService.js (getStudentHistory — read-only,
 *   needed by getCurrentStreak above).
 * - js/services/notebookConfigService.js (listSubjects/
 *   listNotebookTypes — same verbatim duplicates notebookStatusProjection.js
 *   already has, repeated here rather than imported cross-file since
 *   neither file exports them).
 * - js/services/teamStatisticsService.js (getCurrentMonthPeriod/
 *   getClassLeaderboard/getStudentScoreInPeriod/MOVEMENT_BASELINES.sincePeriodStart —
 *   the STUDENT-level, current-month-anchored leaderboard
 *   getCurrentStudentProfile()'s own `biggestClimb` field reads, a
 *   different computation from standingsProjection.js's own
 *   getLiveStudentStandings(), which is team-scoped and
 *   live-since-reset rather than current-month).
 */

// --- js/utils/dateHelpers.js (verbatim duplicates; every existing
// projection file in this directory already repeats these same few
// pure date functions independently rather than exporting them
// cross-file, since none of them currently export date helpers either) ---
function getTodayDateKey() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + deltaDays);
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function getMondayStartOfWeek(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const day = date.getUTCDay(); // 0=Sun..6=Sat
  const deltaToMonday = day === 0 ? -6 : 1 - day;
  return shiftDateKey(dateKey, deltaToMonday);
}

function getMonthRange(dateKey = getTodayDateKey()) {
  const [y, m] = dateKey.split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

// --- js/services/timelineService.js verbatim duplicates ---

/** Verbatim copy of timelineService.js's own getTotalPositivePoints(). */
export function getTotalPositivePoints(student) {
  return (student.history || [])
    .filter((entry) => entry.kind === 'points' && entry.delta > 0)
    .reduce((sum, entry) => sum + entry.delta, 0);
}

/** Verbatim copy of timelineService.js's own getTotalNegativePoints() — a positive magnitude, matching the real function's own documented contract. */
export function getTotalNegativePoints(student) {
  const total = (student.history || [])
    .filter((entry) => entry.kind === 'points' && entry.delta < 0)
    .reduce((sum, entry) => sum + entry.delta, 0);
  return Math.abs(total);
}

/** Verbatim copy of timelineService.js's own getNetPoints() — all-time, never the live-since-reset variant. */
export function getNetPoints(student) {
  return getTotalPositivePoints(student) - getTotalNegativePoints(student);
}

// --- js/services/notebookConfigService.js + notebookService.js + studentProgressService.js verbatim duplicates (streak only) ---

function listSubjects(classroom) {
  return classroom.notebookConfig.subjects;
}

function listNotebookTypes(classroom, subjectId) {
  const types = classroom.notebookConfig.notebookTypes;
  return subjectId ? types.filter((type) => type.subjectId === subjectId) : types;
}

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

/** Verbatim copy of studentProgressService.js's own getCurrentStreak() (singular, non-range-scoped). */
function getCurrentStreak(classroom, subjectId, notebookTypeId, studentId) {
  const history = getStudentHistory(classroom, subjectId, notebookTypeId, studentId);
  let streak = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].completion === 'complete') streak += 1;
    else break;
  }
  return streak;
}

/** Verbatim copy of studentProgressService.js's own getBestActiveStreakAcrossNotebooks() — this student's CURRENT streak right now, across every configured notebook. Distinct from the period-scoped recognition version. */
export function getBestActiveStreakAcrossNotebooks(classroom, studentId) {
  let best = 0;
  listSubjects(classroom).forEach((subject) => {
    listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      best = Math.max(best, getCurrentStreak(classroom, subject.id, notebookType.id, studentId));
    });
  });
  return best;
}

// --- js/services/studentProgressService.js (getWeeklyNetPoints) ---

/** Verbatim copy of studentProgressService.js's own getWeeklyNetPoints() — Mon-Fri daily star totals for the graph, via getStarsInRange (imported, not re-duplicated — see below). */
export function getWeeklyNetPoints(classroom, studentId, getStarsInRangeFn, weekAnchorDateKey = getTodayDateKey()) {
  const monday = getMondayStartOfWeek(weekAnchorDateKey);
  const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  return dayLabels.map((dayLabel, index) => {
    const dayKey = shiftDateKey(monday, index);
    const value = getStarsInRangeFn(classroom, studentId, { start: dayKey, end: dayKey });
    return { dayLabel, value };
  });
}

// --- js/services/teamStatisticsService.js (current-month student movement, for biggestClimb) ---

function getClassLeaderboard(classroom, period, getStarsInRangeFn) {
  const withScores = classroom.teams.flatMap((team) =>
    team.students.map((student) => ({
      studentId: student.id,
      score: getStarsInRangeFn(classroom, student.id, period),
    }))
  );
  return rankDescending(withScores, 'score');
}

/** Verbatim copy of studentProgressService.js's own rankDescending() (shared-rank-on-ties). */
function rankDescending(entries, valueKey) {
  const sorted = [...entries].sort((a, b) => b[valueKey] - a[valueKey]);
  let rank = 0;
  let previousValue = null;
  return sorted.map((entry, index) => {
    if (entry[valueKey] !== previousValue) {
      rank = index + 1;
      previousValue = entry[valueKey];
    }
    return { ...entry, rank };
  });
}

/** Verbatim copy of teamStatisticsService.js's own attachMovement(), scoped to 'studentId'. */
function attachMovement(currentEntries, baselineEntries, idKey) {
  const baselineByd = new Map(baselineEntries.map((entry) => [entry[idKey], entry]));
  return currentEntries.map((entry) => {
    const baseline = baselineByd.get(entry[idKey]);
    const previousRank = baseline ? baseline.rank : null;
    let movement = 'same';
    let movementAmount = 0;
    if (previousRank != null && previousRank !== entry.rank) {
      movement = entry.rank < previousRank ? 'up' : 'down';
      movementAmount = Math.abs(previousRank - entry.rank);
    }
    return { ...entry, previousRank, movement, movementAmount };
  });
}

/** Verbatim copy of teamStatisticsService.js's own getCurrentMonthPeriod(). */
export function getCurrentMonthPeriod() {
  return getMonthRange(getTodayDateKey());
}

/**
 * This student's own movement within the current-month class-wide
 * leaderboard — verbatim equivalent of teamStatisticsService.js's own
 * getClassLeaderboardWithMovement(classroom, getCurrentMonthPeriod())
 * .find((e) => e.studentId === studentId), matching
 * getCurrentStudentProfile()'s own exact computation (MOVEMENT_BASELINES.sincePeriodStart,
 * a fixed whole-period anchor). Returns null if this student has no
 * class leaderboard entry at all (shouldn't happen for a real roster
 * student, but never assumed).
 */
export function getStudentMonthMovement(classroom, studentId, getStarsInRangeFn) {
  const period = getCurrentMonthPeriod();
  const baselinePeriod = { start: period.start, end: period.start };
  const current = getClassLeaderboard(classroom, period, getStarsInRangeFn);
  const baseline = getClassLeaderboard(classroom, baselinePeriod, getStarsInRangeFn);
  const withMovement = attachMovement(current, baseline, 'studentId');
  return withMovement.find((entry) => entry.studentId === studentId) || null;
}

/** biggestClimb, per getCurrentStudentProfile()'s own exact rule: only a positive number when this student's own rank genuinely climbed ('up'); 0 otherwise — never a raw negative "fell" figure. */
export function getBiggestClimb(classroom, studentId, getStarsInRangeFn) {
  const entry = getStudentMonthMovement(classroom, studentId, getStarsInRangeFn);
  return entry && entry.movement === 'up' ? entry.movementAmount : 0;
}
