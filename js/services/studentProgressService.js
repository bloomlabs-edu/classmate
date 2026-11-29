/**
 * services/studentProgressService.js
 *
 * The application's derived-metrics layer — the single read-only source
 * for weekly/monthly stars, ranks, recognition winners, and
 * leaderboards. Consumes services/notebookService.js's
 * getStudentHistory() and each student's own `history` log (see
 * services/timelineService.js) and nothing else about their internal
 * shape — deliberate isolation, so either can change internally without
 * this file (or anything built on it) needing to change.
 *
 * PLATFORM-WIDE RULE: every star count and ranking anywhere in
 * ClassMate uses the NET score — positive minus negative — unless a
 * screen explicitly, visibly opts out (e.g. a "Recognition Wall"
 * showing only positive recognitions, clearly labeled as such).
 * getStarsInRange() below is the canonical, range-scoped
 * implementation of this rule — every ranking function in this file
 * (getRankInRange, getTeamStarsInRange, getTeamRankInRange,
 * getBiggestClimber, getLeaderboard) is built on top of it, so fixing
 * it once here fixes all of them at once. See
 * services/timelineService.js's own getNetPoints() for the all-time
 * (not range-scoped) equivalent.
 *
 * IMPORTANT: this service is read-only. It must never write to
 * Firestore, or mutate a classroom/student object — every function here
 * takes data in and returns a computed value out, nothing more.
 *
 *   Notebook Service + Timeline -> Student Progress Service -> Dashboard /
 *   Recognition / Leaderboards / Reports / Student Profile
 *
 * This file is safe to build against real production data today because
 * of one confirmed fact: services/studentService.js's resetAllScores()
 * (called by "Reset Session") only zeroes the score CACHE — it never
 * touches `student.history`, which is append-only and permanent. That's
 * what makes "historical weekly winners remain available" true without
 * any new storage: a "week" is just a date-range filter over data that
 * was never going away.
 *
 * ---------------------------------------------------------------------
 * Documented judgment calls (each a real product decision baked into
 * the math below — flagging them here rather than letting them hide):
 *
 *   - "Stars" means positive points only (kind: 'points', delta > 0) —
 *     mirrors services/timelineService.js's existing
 *     getTotalPositivePoints(), just scoped to a date range. Negative
 *     points (deductions) never count against a student's star total,
 *     matching this app's established visual language (stars are always
 *     a positive-only metric).
 *   - Ranking is standard "competition ranking": ties share a rank, and
 *     the next distinct value skips accordingly (1, 1, 3 — not 1, 1, 2).
 *     This is what makes "do not artificially break ties, celebrate
 *     co-winners" fall out naturally rather than needing special-case
 *     logic.
 *   - getLeaderboard() always returns the FULL ranked list, including
 *     students at zero — useful for a teacher browsing "who needs
 *     encouragement." getRecognitionWinners() additionally requires the
 *     winning value to be greater than zero, so an empty/brand-new
 *     classroom doesn't crown a "Star Performer" who earned nothing.
 *   - Biggest Climber only counts students with at least one history
 *     entry dated before the previous period even started — there's no
 *     enrollment-date field on Student to detect "joined this
 *     classroom mid-period" precisely, so a student's own earliest
 *     history entry is used as the closest available proxy. A student
 *     with zero prior history is excluded from climbing consideration
 *     entirely, rather than credited with an artificial climb from a
 *     baseline of zero.
 *   - Biggest Climber returns no winner at all if nobody's rank actually
 *     improved this period, rather than crowning whoever fell the least
 *     — this category is explicitly about rewarding real upward
 *     movement.
 *   - Longest Streak, when evaluated for "week" or "month", means the
 *     longest complete-in-a-row run that occurred within that date
 *     range specifically (naturally capped at ~7 or ~31) — not a
 *     student's all-time current streak. All-time longest streak still
 *     uses the same function with an unbounded range.
 * ---------------------------------------------------------------------
 */

import * as notebookService from './notebookService.js';
import * as notebookConfigService from './notebookConfigService.js';
import * as studentService from './studentService.js';
import * as assessmentService from './assessmentService.js';
import * as checkpointService from './checkpointService.js';
import * as goalService from './goalService.js';
import * as goalCompletionService from './goalCompletionService.js';
import { getMarksBucketKey } from '../config/assessmentMarksColorConfig.js';
import {
  getTodayDateKey,
  getWeekRange,
  getPreviousWeekRange,
  getMonthRange,
  isDateKeyInRange,
  getMondayStartOfWeek,
  shiftDateKey,
} from '../utils/dateHelpers.js';
import { getRecognitionCategoryById } from '../config/recognitionCategories.js';

const ALL_TIME_RANGE = Object.freeze({ start: '0000-01-01', end: '9999-12-31' });

function getAllStudentsWithTeams(classroom) {
  return classroom.teams.flatMap((team) => team.students.map((student) => ({ student, team })));
}

/** Standard competition ranking (ties share a rank; the next distinct value skips accordingly). Mutates and returns the sorted array. */
/**
 * Sorts descending by `valueKey`, assigning shared ranks for ties
 * (1, 1, 3, 4 — never 1, 1, 2, 3) — the standard competition-ranking
 * convention this app uses everywhere entities get ranked. Exported so
 * services/teamStatisticsService.js can reuse this exact logic for
 * all-time, net-score ranking rather than duplicating it — this
 * function itself has no opinion about what "value" means; callers
 * decide whether that's positive-only stars in a date range (this
 * file's own use) or net, all-time score (teamStatisticsService.js's).
 */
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

// ---------------------------------------------------------------------
// Per-notebook metrics (prior-phase functions — unchanged)
// ---------------------------------------------------------------------

/**
 * ABSENCE NEUTRALITY (2026-11-29): an 'absent' entry (`entry.submission
 * === 'absent'`, see config/notebookStatuses.js's own SUBMISSION_STATUSES)
 * is excluded from this denominator entirely — the same "neither a
 * success nor a failure" principle Checkpoints' own absence handling
 * uses (see services/checkpointService.js's own markAbsent() header
 * comment), applied here to the structurally separate Notebook Tracker
 * system. A day the student wasn't at school to submit/complete
 * anything on must not drag down a regularity score the same way a
 * genuine non-completion would. A genuine non-completion (`completion`
 * anything other than 'complete', on a day the student WAS marked
 * present) is unaffected — still counted against the percentage exactly
 * as before.
 */
export function getCompletionPercent(classroom, subjectId, notebookTypeId, studentId) {
  const history = notebookService.getStudentHistory(classroom, subjectId, notebookTypeId, studentId).filter((entry) => entry.submission !== 'absent');
  if (history.length === 0) return 0;

  const completeCount = history.filter((entry) => entry.completion === 'complete').length;
  return Math.round((completeCount / history.length) * 100);
}

/**
 * Consecutive "complete" days ending on the most recent entry — breaks
 * on anything else, including a gap in entries.
 *
 * ABSENCE NEUTRALITY (2026-11-29): an 'absent' entry is skipped
 * entirely — neither extends the streak (not a completion) nor breaks
 * it (not a genuine non-completion either) — per explicit product
 * requirement "absence does not break a submission streak... does not
 * increase a submission streak... is a neutral event." The loop
 * simply continues past it to the next-older entry, exactly as if that
 * day had no entry on this notebook at all.
 */
export function getCurrentStreak(classroom, subjectId, notebookTypeId, studentId) {
  const history = notebookService.getStudentHistory(classroom, subjectId, notebookTypeId, studentId);

  let streak = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].submission === 'absent') continue;
    if (history[i].completion === 'complete') {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * The longest run of consecutive "complete" entries anywhere in this
 * student's history. Absence neutrality (2026-11-29): see
 * getCurrentStreak()'s own comment — an absent entry is skipped,
 * leaving `current` exactly as it was, rather than resetting it to 0
 * (which would wrongly treat absence as a genuine non-completion) or
 * incrementing it (which would wrongly treat absence as a completion).
 */
export function getBestStreak(classroom, subjectId, notebookTypeId, studentId) {
  const history = notebookService.getStudentHistory(classroom, subjectId, notebookTypeId, studentId);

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

/** The most recent date this student has any entry for this notebook, or null if never checked. */
export function getLastChecked(classroom, subjectId, notebookTypeId, studentId) {
  const history = notebookService.getStudentHistory(classroom, subjectId, notebookTypeId, studentId);
  return history.length > 0 ? history[history.length - 1].dateKey : null;
}

/** The longest complete-in-a-row run within {start, end} for one notebook — bounded, unlike getBestStreak. Absence neutrality (2026-11-29): see getBestStreak()'s own comment — identical skip-rather-than-break-or-extend handling, applied within the date-bounded window. */
function getBestStreakInRangeForNotebook(classroom, subjectId, notebookTypeId, studentId, { start, end }) {
  const history = notebookService
    .getStudentHistory(classroom, subjectId, notebookTypeId, studentId)
    .filter((entry) => isDateKeyInRange(entry.dateKey, { start, end }));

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

/** This student's best complete-in-a-row run, within {start, end}, across every configured notebook — used for Longest Streak recognition/leaderboard. */
export function getBestActiveStreakAcrossNotebooksInRange(classroom, studentId, { start, end }) {
  let best = 0;
  notebookConfigService.listSubjects(classroom).forEach((subject) => {
    notebookConfigService.listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      best = Math.max(best, getBestStreakInRangeForNotebook(classroom, subject.id, notebookType.id, studentId, { start, end }));
    });
  });
  return best;
}

/** This student's current active streak (right now), across every configured notebook — the highest of getCurrentStreak() over every notebook type. Used by Student Profile-style "how's this student doing right now" displays, not by period-scoped recognition. */
export function getBestActiveStreakAcrossNotebooks(classroom, studentId) {
  let best = 0;
  notebookConfigService.listSubjects(classroom).forEach((subject) => {
    notebookConfigService.listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      best = Math.max(best, getCurrentStreak(classroom, subject.id, notebookType.id, studentId));
    });
  });
  return best;
}

/**
 * Aggregate completion % across every configured notebook, within
 * {start, end} — null if this student has no entries in range at all
 * (excluded from ranking, rather than shown at a misleading 0%).
 *
 * Absence neutrality (2026-11-29): see getCompletionPercent()'s own
 * comment — 'absent' entries are excluded from both totalEntries and
 * completeEntries, so a student absent for part of the range is judged
 * only on the days they were actually present to be checked, never
 * penalized for the absence itself. A student absent for EVERY entry
 * in range now correctly returns `null` (excluded from ranking) rather
 * than a misleading 0%, matching this function's own existing "no real
 * activity in range" convention.
 */
export function getOverallNotebookCompletionInRange(classroom, studentId, { start, end }) {
  let totalEntries = 0;
  let completeEntries = 0;

  notebookConfigService.listSubjects(classroom).forEach((subject) => {
    notebookConfigService.listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      const history = notebookService
        .getStudentHistory(classroom, subject.id, notebookType.id, studentId)
        .filter((entry) => isDateKeyInRange(entry.dateKey, { start, end }))
        .filter((entry) => entry.submission !== 'absent');

      totalEntries += history.length;
      completeEntries += history.filter((entry) => entry.completion === 'complete').length;
    });
  });

  return totalEntries === 0 ? null : Math.round((completeEntries / totalEntries) * 100);
}

/** Students whose every entry within {start, end}, across every configured notebook, was 'complete' — requires at least one entry to qualify. */
export function getPerfectNotebookStudents(classroom, { start, end }) {
  return getAllStudentsWithTeams(classroom)
    .map(({ student }) => ({
      studentId: student.id,
      studentName: student.name,
      completionPercent: getOverallNotebookCompletionInRange(classroom, student.id, { start, end }),
    }))
    .filter((entry) => entry.completionPercent === 100);
}

// ---------------------------------------------------------------------
// Stars (points), week/month scoped
// ---------------------------------------------------------------------

/** Sum of this student's positive points logged within {start, end} — "stars" excludes deductions by design (see file header). */
/**
 * A student's own NET star total within {start, end} — positive minus
 * negative, per the platform-wide rule that every star count and
 * ranking uses net score unless a screen explicitly, visibly opts out
 * (see this file's own module header). Previously filtered to
 * `entry.delta > 0` only — confirmed and fixed: that filter meant
 * Weekly Snapshot, Team Champion, Biggest Climber, and the Weekly
 * Leaderboard (every one of them routes through this function, via
 * getRankInRange()/getTeamStarsInRange()/getLeaderboard()) were all
 * ranking on positive-only totals, not the net score the rest of the
 * platform already uses.
 */
export function getStarsInRange(classroom, studentId, { start, end }) {
  const found = studentService.findStudentInClassroom(classroom, studentId);
  if (!found) return 0;

  return (found.student.history || [])
    .filter((entry) => entry.kind === 'points')
    .filter((entry) => isDateKeyInRange(entry.recordedAt.slice(0, 10), { start, end }))
    .reduce((sum, entry) => sum + entry.delta, 0);
}

/**
 * Five real {dayLabel, value} entries for the current school week
 * (Monday–Friday) for a given student — each `value` is that single
 * day's own NET point movement, never a running/cumulative total.
 * Built on getStarsInRange() above — the same canonical, net-score
 * function every ranking/leaderboard in this app already calls —
 * called once per day, with a single-day {start, end} range.
 *
 * Deliberately takes `classroom`/`studentId` explicitly, rather than
 * resolving the current device session itself, so this one function
 * can be shared across every profile screen that shows this graph —
 * the student's own Journey (their own session), the Teacher Portal's
 * student profile (a specific student a teacher is looking at), and
 * the Student Portal's public profile (a specific classmate) — none
 * of which share the same "who is this about" resolution.
 *
 * Uses getMondayStartOfWeek()/shiftDateKey() (the same helpers
 * getWeekRange() itself is built on) rather than getWeekRange()
 * directly, since that returns a 7-day Monday–Sunday range and this
 * needs exactly the 5 school-week days.
 *
 * `weekAnchorDateKey` (defaults to today) picks WHICH week — any date
 * within the desired week works, since it's immediately normalized to
 * that week's own Monday. Added for
 * ui/components/WeeklyNetPointsGraph.js's own week-navigation (Class
 * Mode's Student Profile): every existing caller keeps calling this
 * with no second argument and gets the exact current-week behavior
 * this function has always had — this is the one shared calculation,
 * never a second, competing one, for both "this week" and "browse an
 * older week."
 */
export function getWeeklyNetPoints(classroom, studentId, weekAnchorDateKey = getTodayDateKey()) {
  const monday = getMondayStartOfWeek(weekAnchorDateKey);
  const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

  return dayLabels.map((dayLabel, index) => {
    const dayKey = shiftDateKey(monday, index);
    const value = getStarsInRange(classroom, studentId, { start: dayKey, end: dayKey });
    return { dayLabel, value };
  });
}

/**
 * The Monday-start key of the earliest calendar week in which
 * `studentId` has any 'points' history at all — the lower bound for
 * how far back ui/components/WeeklyNetPointsGraph.js's own
 * week-navigation can go. `null` if the student has no points history
 * yet (nothing earlier to navigate to, matching this function's own
 * "history is the only source of truth" convention — see this file's
 * header comment). Cheap, one linear scan of a single student's own
 * history, not the whole classroom.
 */
export function getEarliestActivityWeekStart(classroom, studentId) {
  const found = studentService.findStudentInClassroom(classroom, studentId);
  if (!found) return null;

  const pointEntries = (found.student.history || []).filter((entry) => entry.kind === 'points');
  if (pointEntries.length === 0) return null;

  const earliestDayKey = pointEntries.reduce((earliest, entry) => {
    const day = entry.recordedAt.slice(0, 10);
    return day < earliest ? day : earliest;
  }, pointEntries[0].recordedAt.slice(0, 10));

  return getMondayStartOfWeek(earliestDayKey);
}

/**
 * The classroom-wide equivalent of getEarliestActivityWeekStart() above
 * — the earliest calendar week in which ANY student in this classroom
 * has any points history at all. This is the lower bound for
 * services/weeklyReportService.js's own week-by-week navigation (a
 * classroom-wide Weekly Report, unlike the single-student weekly
 * chart), reusing the exact same per-student calculation rather than
 * a second copy of it. `null` only for a classroom with zero points
 * history anywhere yet.
 */
export function getEarliestClassroomActivityWeekStart(classroom) {
  const weekStarts = getAllStudentsWithTeams(classroom)
    .map(({ student }) => getEarliestActivityWeekStart(classroom, student.id))
    .filter((weekStart) => weekStart !== null);

  if (weekStarts.length === 0) return null;
  return weekStarts.reduce((earliest, weekStart) => (weekStart < earliest ? weekStart : earliest));
}

/** Every student's star total within {start, end}, ranked (ties share a rank). The full list — see getRecognitionWinners() for "who actually won." */
export function getRankInRange(classroom, { start, end }) {
  const withStars = getAllStudentsWithTeams(classroom).map(({ student, team }) => ({
    studentId: student.id,
    studentName: student.name,
    teamId: team.id,
    // Passed through purely for display (see
    // ui/components/LeaderboardList.js/WeeklySnapshotWidget.js's own
    // bucket-themed name treatment) — never read by any ranking logic
    // in this file itself.
    bucket: student.bucket,
    stars: getStarsInRange(classroom, student.id, { start, end }),
  }));

  return rankDescending(withStars, 'stars');
}

/** Sum of every student's stars on one team, within {start, end} — for Team Champion. */
export function getTeamStarsInRange(classroom, teamId, { start, end }) {
  const team = classroom.teams.find((t) => t.id === teamId);
  if (!team) return 0;
  return team.students.reduce((sum, student) => sum + getStarsInRange(classroom, student.id, { start, end }), 0);
}

/** Every team's star total within {start, end}, ranked — for the Team Champion category/leaderboard. */
export function getTeamRankInRange(classroom, { start, end }) {
  const withStars = classroom.teams.map((team) => ({
    teamId: team.id,
    teamName: team.name,
    stars: getTeamStarsInRange(classroom, team.id, { start, end }),
  }));

  return rankDescending(withStars, 'stars');
}

/** Every student's best complete-in-a-row streak within {start, end}, ranked — for the Longest Learning Streak category/leaderboard. */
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

/** Every student's overall notebook completion % within {start, end}, ranked — students with no notebook activity in range are excluded entirely (see getOverallNotebookCompletionInRange). */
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

// ---------------------------------------------------------------------
// Biggest Climber (progress, not achievement — see file header)
// ---------------------------------------------------------------------

function studentHasHistoryBefore(classroom, studentId, dateKey) {
  const found = studentService.findStudentInClassroom(classroom, studentId);
  if (!found) return false;
  return (found.student.history || []).some((entry) => entry.recordedAt.slice(0, 10) < dateKey);
}

/**
 * Whoever's star rank improved the most from {previousRange} to
 * {currentRange} — returns every student tied for the biggest
 * improvement (co-winners), or an empty array if nobody actually
 * climbed this period. Star total this period is the secondary
 * tie-breaker, per the product decision that rank movement (not raw
 * star totals) is the primary measure of improvement.
 */
export function getBiggestClimber(classroom, { currentRange, previousRange }) {
  const currentRanks = getRankInRange(classroom, currentRange);
  const previousRanks = getRankInRange(classroom, previousRange);
  const previousRankByStudentId = new Map(previousRanks.map((entry) => [entry.studentId, entry]));

  const climbers = currentRanks
    .map((current) => {
      const previous = previousRankByStudentId.get(current.studentId);
      // Checked against currentRange.start (not previousRange.start): the
      // question is "did this student have any tracked activity before
      // THIS period began" — if their earliest-ever entry happens to
      // fall exactly on the previous period's first day, that's
      // legitimate prior history, not a brand-new student. Requiring
      // history strictly before the previous period's start would wrongly
      // exclude exactly that case.
      if (!previous || !studentHasHistoryBefore(classroom, current.studentId, currentRange.start)) return null;

      return {
        studentId: current.studentId,
        studentName: current.studentName,
        teamId: current.teamId,
        bucket: current.bucket,
        previousRank: previous.rank,
        currentRank: current.rank,
        movement: previous.rank - current.rank, // positive = climbed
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

// ---------------------------------------------------------------------
// Recognition / Leaderboard dispatch — the single entry point Phases
// 2 and 3 (Dashboard, Recognition screen) should use, rather than
// calling the metric-specific functions above directly.
// ---------------------------------------------------------------------

function resolveRangeForPeriod(period, anchorDateKey = getTodayDateKey()) {
  if (period === 'week') return getWeekRange(anchorDateKey);
  if (period === 'month') return getMonthRange(anchorDateKey);
  return ALL_TIME_RANGE;
}

function resolvePreviousRangeForPeriod(period, anchorDateKey = getTodayDateKey()) {
  if (period === 'week') return getPreviousWeekRange(anchorDateKey);
  if (period === 'month') {
    const [year, month] = anchorDateKey.split('-').map(Number);
    const previousMonthDate = new Date(year, month - 2, 1); // one calendar month before the anchor's own month
    const previousMonthKey = `${previousMonthDate.getFullYear()}-${String(previousMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    return getMonthRange(previousMonthKey);
  }
  return null; // biggest_climber never declares 'all_time' as a valid period — see config/recognitionCategories.js
}

const VALUE_KEY_BY_RESOLVER = Object.freeze({
  stars: 'stars',
  streak: 'streak',
  notebook_completion: 'completionPercent',
  team_stars: 'stars',
});

/**
 * The full ranked list for one recognition category/period — always
 * includes zero-value entries, for teachers browsing "who needs
 * encouragement."
 *
 * `anchorDateKey` (defaults to today) picks WHICH week/month "period"
 * actually means — any date within the desired period works, since
 * it's immediately normalized by getWeekRange()/getMonthRange(). Added
 * for services/weeklyReportService.js's own historical Weekly Reports
 * (browsing an older week's recognitions): every existing caller
 * (Recognition Wall, Recognition Screen) keeps calling this with no
 * fourth argument and gets the exact current-period behavior this
 * function has always had — this is the one shared dispatch, never a
 * second, competing one, for both "this week" and "an older week."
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

/**
 * Whoever actually won this category/period — rank-1 ties all included
 * (co-winners, never artificially broken), and excluded entirely if the
 * winning value is zero (an empty/brand-new classroom shouldn't crown a
 * "Star Performer" who earned nothing). Biggest Climber's leaderboard is
 * already just the winners (see getBiggestClimber), so it's returned as-is.
 *
 * `anchorDateKey` — see getLeaderboard()'s own comment above; passed
 * straight through, same backward-compatible default.
 */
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

/* ---------------------------------------------------------------------
 * Student Growth Dashboard (Phase 1) — three new read-only aggregators,
 * each spanning multiple records across a service this file didn't
 * previously depend on (assessmentService/checkpointService/
 * goalService/goalCompletionService), consumed only through their own
 * public exports, never their internal classroom.* shape — the same
 * discipline this file already applies to notebookService/
 * timelineService above. All three exist because the Student Profile
 * (already this file's own documented downstream consumer, per the
 * architecture note near the top of this file) needs a GROWTH view —
 * change over time — that none of these services' own single-record
 * CRUD scope is the right place to own.
 * ------------------------------------------------------------------- */

/**
 * This student's own percentage trajectory, one entry per Subject
 * they have at least one usable (non-absent, non-null) mark in,
 * across every live (non-deleted — see assessmentService.js's own
 * deletedAt-exclusion default on getAssessments()) Assessment on the
 * classroom — oldest point first. A Subject with zero usable marks
 * for this student is omitted entirely, never shown as an empty/zero
 * series. Each point carries its OWN assessment's passMarkPercent/
 * maximumMarks — never reuse one bucket classification across the
 * whole series, since the exact same percentage can classify
 * differently on two different Assessments (a deliberately preserved
 * comparability caveat, not an oversight).
 *
 * Single pass over assessmentService.getAssessments(classroom) —
 * O(assessments x subjectsPerAssessment), never re-scanned per
 * subject (see getSubjectTrajectory() below, which reuses this same
 * pass rather than scanning again).
 */
export function getAcademicTrajectoryForStudent(classroom, studentId) {
  const bySubject = new Map(); // subjectId -> { subjectId, subjectTitle, points: [] }

  assessmentService.getAssessments(classroom).forEach((assessment) => {
    const passMarkPercent = assessmentService.getPassMarkPercent(assessment);

    assessment.assessmentSubjects.forEach((assessmentSubject) => {
      const result = assessmentService.getStudentResult(assessmentSubject, studentId);
      if (!result || result.absent || result.marks === null || result.marks === undefined) return;

      const maximumMarks = assessmentService.getMaximumMarks(assessmentSubject);
      if (!Number.isFinite(maximumMarks) || maximumMarks <= 0) return;

      const percent = Math.round((result.marks / maximumMarks) * 10000) / 100;
      const bucketKey = getMarksBucketKey(result.marks, maximumMarks, passMarkPercent);
      const { subjectId } = assessmentSubject;

      if (!bySubject.has(subjectId)) {
        bySubject.set(subjectId, {
          subjectId,
          subjectTitle: assessmentService.getSubjectTitle(classroom, subjectId),
          points: [],
        });
      }

      bySubject.get(subjectId).points.push({
        assessmentId: assessment.id,
        assessmentTitle: assessment.title,
        date: assessment.date || assessment.createdAt,
        marks: result.marks,
        maximumMarks,
        percent,
        passMarkPercent,
        bucketKey,
      });
    });
  });

  const subjects = Array.from(bySubject.values());
  subjects.forEach((subject) => {
    subject.points.sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.assessmentId.localeCompare(b.assessmentId));
  });
  return subjects;
}

/** Convenience lookup into the same single pass getAcademicTrajectoryForStudent() above already did — never a second independent scan. Returns an empty array for a Subject with no usable marks (never an error). */
export function getSubjectTrajectory(classroom, studentId, subjectId) {
  return getAcademicTrajectoryForStudent(classroom, studentId).find((subject) => subject.subjectId === subjectId)?.points ?? [];
}

/**
 * This student's own chronological notebook-submission timeline
 * across every Checkpoint-tracked notebook, oldest due-date first.
 * Flattens checkpointService.getCheckpointsForStudentAcrossNotebooks()
 * (which groups by notebook, not time) and reuses its own isLate()
 * flag directly via that function's own return value — never a
 * second, independent lateness calculation. Deliberately excludes
 * WorkRequest-era history: that system has no due-date concept, so
 * there is no honest "on time" fact to compute for it there (see
 * workRequestService.getRecentActivityForStudent() for that system's
 * own, separate activity feed).
 *
 * `record` fields reflect checkpointService's own sparse-record
 * contract (no record yet = not_submitted/not_reviewed) rather than
 * a fabricated absence.
 */
export function getNotebookSubmissionTimelineForStudent(classroom, studentId) {
  return checkpointService
    .getCheckpointsForStudentAcrossNotebooks(classroom, studentId)
    .flatMap(({ subject, notebookType, checkpoints }) =>
      checkpoints.map(({ checkpoint, record, late }) => ({
        subjectId: subject.id,
        subjectName: subject.name,
        notebookTypeId: notebookType.id,
        notebookTypeName: notebookType.name,
        checkpointId: checkpoint.id,
        title: checkpoint.title,
        dueDate: checkpoint.dueDate || null,
        submittedDate: record?.submittedDate ?? null,
        submissionStatus: record?.submissionStatus ?? 'not_submitted',
        reviewStatus: record?.reviewStatus ?? 'not_reviewed',
        late,
      }))
    )
    .sort((a, b) => (a.dueDate || '').localeCompare(b.dueDate || '') || a.checkpointId.localeCompare(b.checkpointId));
}

/**
 * This student's own goal history across every Goal Cycle (active or
 * closed — goalService.listGoalCycles() is already unfiltered),
 * newest cycle first — one entry per goal they actually submitted,
 * carrying the RAW completed-date array from
 * goalCompletionService.getCompletionHistory(), never a derived
 * percentage/score: no "elapsed days" (or any other) denominator is
 * invented here, per the explicit product rule against inventing
 * behavioural/participation scores — a plain count of completed days
 * is for the caller to display if it wants one, not a rate this
 * function manufactures. A cycle this student submitted zero goals in
 * is omitted entirely, never shown as an empty cycle.
 *
 * KNOWN LIMITATION, discovered during Student Growth Dashboard Phase 1
 * implementation: this reads classroom.goalCycles[].goals/.completions
 * directly (via goalService.getGoalsForStudent()/
 * goalCompletionService.getCompletionHistory()) — but tracing every
 * real write path confirms actual goal submissions and completions no
 * longer flow through here. services/studentGoalsService.js's own
 * header comment states plainly: "models/Goal.js and
 * services/goalService.js's own submitGoal()/approveGoal() are
 * untouched and unused by this file — new goal data simply doesn't
 * flow through them anymore for this feature," and
 * goalCompletionService.js's own setCompletion() has zero callers
 * anywhere in this codebase today (confirmed by repo-wide search) —
 * real completions are written directly onto each goal's own document
 * in the separate `studentGoals` Firestore collection instead (see
 * repositories/firestoreStudentGoalsRepository.js's own
 * updateCompletion()). For that reason,
 * ui/views/StudentProfileView.js's own Goal History section does NOT
 * call this function — it reads live via
 * studentGoalsService.getGoalForStudent() per cycle/category instead
 * (see renderGoalHistorySection() there for the full reasoning). This
 * function is kept, not deleted, because classroom.goalCycles[].goals
 * could still hold genuine legacy data for any cycle created before
 * studentGoalsService.js's own migration — whether any real classroom
 * actually has such data is unverified and is flagged as an open
 * product question, not assumed either way.
 */
export function getGoalHistoryForStudent(classroom, studentId) {
  return goalService
    .listGoalCycles(classroom)
    .map((cycle) => {
      const categories = goalService.listCategories(cycle);
      const goals = goalService.getGoalsForStudent(cycle, studentId).map((goal) => ({
        goalId: goal.id,
        categoryId: goal.categoryId,
        categoryName: categories.find((category) => category.id === goal.categoryId)?.name ?? null,
        text: goal.text,
        status: goal.status,
        completedDates: goalCompletionService.getCompletionHistory(cycle, goal.id),
      }));

      return {
        cycleId: cycle.id,
        cycleTitle: cycle.title,
        cycleStatus: cycle.status,
        startDate: cycle.startDate,
        endDate: cycle.endDate,
        goals,
      };
    })
    .filter((cycle) => cycle.goals.length > 0)
    .sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));
}
