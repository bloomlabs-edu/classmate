/**
 * functions/src/standingsProjection.js
 *
 * Deploy-boundary duplicate of exactly the pure, self-contained
 * standings math `getStandingsForLearnerEndpoint.js` needs from
 * js/services/teamStatisticsService.js (rankDescending/
 * getLiveTeamStandings/getLiveTeamStandingsWithMovement) and
 * js/services/timelineService.js (getNetPointsInCurrentPeriod) — NOT a
 * re-export, because Cloud Functions only packages the functions/
 * directory itself at deploy time (see
 * functions/src/learnerVerification/learnerConnectionShared.js's own
 * header comment for the same constraint, and
 * functions/src/notebookObligationsProjection.js for the identical
 * precedent on a different service).
 *
 * Every function below is copied VERBATIM from its real source (only
 * JSDoc trimmed) — proven byte-for-byte behaviorally identical by
 * tests/functions/standingsProjection.test.js, the same parity-test
 * shape tests/functions/notebookObligationsProjection.test.js already
 * established. If these two ever disagree, the js/services/ originals
 * are the source of truth; fix this file to match them, never the
 * other way around.
 *
 * Deliberately NOT duplicated here: getTeamStandings/getTeamLeaderboard/
 * getClassLeaderboard/*WithMovement (period-based, "This Week/This
 * Month/All Time" standings) from js/services/teamStatisticsService.js,
 * and the entire getLeaderboard()/getRecognitionWinners() stack from
 * js/services/studentProgressService.js (Star Performer, Longest
 * Streak, Notebook Champion, Biggest Climber, Team Champion — the
 * Recognition Wall's five categories). That stack has ~15 interdependent
 * pure functions (date-range resolution, per-notebook streak scanning,
 * biggest-climber baseline comparison) spread across
 * studentProgressService.js and config/recognitionCategories.js —
 * safely porting all of it across this same packaging boundary, with a
 * parity test proving every one of the 5 categories at all 3 periods,
 * is real, separate, larger work this slice deliberately does not
 * attempt. See docs/architecture/GET_STANDINGS_ENDPOINT.md's "Known,
 * deliberate scope limitations" for the explicit call to defer it.
 *
 * This file only ever covers the LIVE scoreboard — net points since
 * `classroom.currentScoringPeriodStartedAt` — i.e. exactly the "Team /
 * Scoreboard Standings" bottom-nav tab's own live team board, which
 * (per the Student Mode capability audit) is the one standings surface
 * confirmed genuinely shared/component-identical between the teacher
 * dashboard and student portal today.
 */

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

/** Verbatim copy of timelineService.js's getNetPointsInCurrentPeriod() — net points since classroom.currentScoringPeriodStartedAt (undefined/null periodStart means "since the beginning," matching a classroom that has never reset its scoreboard). */
export function getNetPointsInCurrentPeriod(classroom, student) {
  const periodStart = classroom.currentScoringPeriodStartedAt;
  const entries = (student.history || []).filter((entry) => entry.kind === 'points' && (!periodStart || entry.recordedAt >= periodStart));
  const positive = entries.filter((entry) => entry.delta > 0).reduce((sum, entry) => sum + entry.delta, 0);
  const negative = Math.abs(entries.filter((entry) => entry.delta < 0).reduce((sum, entry) => sum + entry.delta, 0));
  return positive - negative;
}

/** Verbatim copy of teamStatisticsService.js's getRealTeams() — "Ungrouped" is never a real, rankable team. */
function getRealTeams(classroom) {
  return (classroom.teams || []).filter((team) => !team.isUngrouped);
}

/** Verbatim copy of teamStatisticsService.js's getLiveTeamStandings() — every real team, ranked by net points since the current scoring period started, highest first. */
export function getLiveTeamStandings(classroom) {
  const withScores = getRealTeams(classroom).map((team) => ({
    teamId: team.id,
    teamName: team.name,
    score: team.students.reduce((sum, student) => sum + getNetPointsInCurrentPeriod(classroom, student), 0),
  }));
  return rankDescending(withScores, 'score');
}

/** Verbatim copy of teamStatisticsService.js's attachMovement() — every team genuinely starts a new scoring period at 0, so movement is attached against a zero/rank-1 baseline. */
function attachMovement(currentEntries, baselineEntries, idKey) {
  return currentEntries.map((entry) => {
    const baselineEntry = baselineEntries.find((b) => b[idKey] === entry[idKey]);
    const previousRank = baselineEntry ? baselineEntry.rank : entry.rank;
    const movementAmount = Math.abs(previousRank - entry.rank);
    let movement = 'same';
    if (previousRank > entry.rank) movement = 'up';
    else if (previousRank < entry.rank) movement = 'down';
    return { ...entry, previousRank, movement, movementAmount };
  });
}

/** Verbatim copy of teamStatisticsService.js's getLiveTeamStandingsWithMovement(). */
export function getLiveTeamStandingsWithMovement(classroom) {
  const current = getLiveTeamStandings(classroom);
  const baseline = current.map((entry) => ({ ...entry, score: 0, rank: 1 }));
  return attachMovement(current, baseline, 'teamId');
}

/** Verbatim copy of teamStatisticsService.js's getLiveStudentStandings() — one team's own members, ranked by their own current-scoring-period net points. */
export function getLiveStudentStandings(classroom, teamId) {
  const team = (classroom.teams || []).find((t) => t.id === teamId);
  if (!team) return [];
  const withScores = team.students.map((student) => ({
    studentId: student.id,
    studentName: student.name,
    score: getNetPointsInCurrentPeriod(classroom, student),
  }));
  return rankDescending(withScores, 'score');
}
