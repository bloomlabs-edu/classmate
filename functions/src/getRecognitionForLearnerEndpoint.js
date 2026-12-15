/**
 * functions/src/getRecognitionForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their classroom's Recognition Wall — the
 * five established categories (Star Performer, Longest Learning
 * Streak, Notebook Champion, Biggest Climber, Team Champion), for a
 * caller-selected period (This Week / This Month / All Time). This
 * endpoint computes NOTHING of its own: every number comes from
 * recognitionProjection.js's verbatim duplicate of
 * js/services/studentProgressService.js's own getLeaderboard()/
 * getRecognitionWinners() dispatch, fed the real classroom document —
 * never a second, competing recognition engine (see
 * docs/architecture/STUDENT_MODE_TO_LEARNING_HUB_MIGRATION.md §17.5/§13,
 * "do not create a second scoring/recognition engine").
 *
 * WHY A SEPARATE ENDPOINT FROM getStandingsForLearner, NOT AN EXTENSION
 * OF IT (considered explicitly, not defaulted to):
 *   - getStandingsForLearner computes the LIVE scoreboard — net points
 *     (positive AND negative) since classroom.currentScoringPeriodStartedAt
 *     — via teamStatisticsService.js. Recognition Wall's "stars" are a
 *     genuinely different metric (POSITIVE-ONLY points, see
 *     studentProgressService.js's own platform-wide-rule comment) over
 *     genuinely different, caller-selectable date ranges (This Week /
 *     This Month / All Time, independent of any scoreboard reset).
 *     Folding the two together would conflate two metrics this app's
 *     own source code deliberately keeps distinct.
 *   - The human running this migration explicitly asked that
 *     period-based leaderboards stay a screen distinct from the general
 *     standings screen — matching the live product itself (ClassMate's
 *     own Team/Scoreboard Standings tab and Recognition tab are two
 *     separate bottom-nav destinations, not one).
 *   - A third, independent, already-considered option — folding this
 *     into getAchievementsForLearner — was also rejected: that endpoint
 *     surfaces `student.badges[]` (teacher-awarded, free-text, a
 *     persisted array), a structurally unrelated feature to the
 *     dynamically-computed Recognition Wall (see this file's own
 *     "persistent vs. dynamic" note below). Reusing it would conflate
 *     two features that happen to both be called "recognition" in
 *     casual conversation but are different systems in the real code.
 *
 * PERSISTENT VS. DYNAMIC: Recognition Wall winners are NEVER stored —
 * studentProgressService.js's own module header confirms this file is
 * strictly read-only and "a week is just a date-range filter over data
 * that was never going away" (student.history is append-only and
 * survives a scoreboard reset). This endpoint recomputes from scratch
 * on every call, exactly like the real app's own Recognition screen
 * does on every render.
 *
 * Follows the exact same trust model as getStandingsForLearner/
 * getAchievementsForLearner: authenticate the caller's own Learning Hub
 * ID token, bind the claimed learnerProfileId to that identity via the
 * cross-project ownership check, resolve studentId exclusively from the
 * caller's own ACTIVE learnerClassroomRelationships record (never
 * accepted as a request input), then project only what this learner is
 * entitled to see.
 *
 * WHAT "entitled to see" MEANS HERE, reasoned explicitly (not asserted):
 * every category's full ranked leaderboard — including every OTHER
 * student's and team's own name/value/rank — is returned in full. This
 * is deliberate, confirmed directly against js/ui/views/
 * RecognitionScreenView.js (the same component the Student Mode
 * capability audit already confirms is genuinely shared,
 * component-identical code between the teacher dashboard and the
 * student portal): every student who can open Recognition today already
 * sees every classmate's name and rank, for every category, for the
 * selected period — a classroom-wide leaderboard is the feature, not an
 * incidental exposure. Mirroring it cross-project at the identical
 * trust level a signed-in classroom member already has in ClassMate
 * itself does not expose anything beyond what the live product already
 * shows (the same reasoning getStandingsForLearner's own header comment
 * already applies to the team leaderboard, extended here to the
 * individual-student leaderboards Recognition Wall itself already
 * surfaces live, unlike Team Standings' own Team Detail screen).
 *
 * `viewerStudentId` is included at the top level purely so a Learning
 * Hub-side UI can highlight "this is you" inside a shared leaderboard
 * without a second round trip — it is the caller's own already-known
 * identity, not new information.
 *
 * NO FIRESTORE WRITES ANYWHERE — strictly a read.
 *
 * FAILS CLOSED, uniformly, for every failure category — a caller cannot
 * distinguish any of these from one another, matching this bridge's
 * established anti-oracle convention.
 *
 * NEVER logs: the bearer token, learnerProfileId, classroomId,
 * studentId, or any score/rank.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';
import { RECOGNITION_PERIODS, listRecognitionCategoriesForPeriod } from './recognitionCategoriesData.js';
import { getLeaderboard, getRecognitionWinners } from './recognitionProjection.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'recognition_unavailable' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });

const MAX_ID_LENGTH = 200;
const ALLOWED_BODY_FIELDS = ['learnerProfileId', 'classroomId', 'period'];

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/** Finds which team (if any) a student belongs to — a classroom document nests students inside each team's own `students` array (models/Team.js), never a top-level/flat list. */
function findStudentTeam(classroomData, studentId) {
  const teams = Array.isArray(classroomData?.teams) ? classroomData.teams : [];
  for (const team of teams) {
    const students = Array.isArray(team?.students) ? team.students : [];
    const found = students.find((student) => student && student.id === studentId);
    if (found) return team;
  }
  return null;
}

/** Field-by-field only, never a spread — shape varies slightly by resolver (see recognitionProjection.js), so this picks exactly the fields each entry shape actually has. */
function projectLeaderboardEntry(entry) {
  const projected = {};
  if (entry.studentId !== undefined) projected.studentId = entry.studentId;
  if (entry.studentName !== undefined) projected.studentName = entry.studentName;
  if (entry.teamId !== undefined) projected.teamId = entry.teamId;
  if (entry.teamName !== undefined) projected.teamName = entry.teamName;
  if (entry.bucket !== undefined) projected.bucket = entry.bucket;
  if (entry.stars !== undefined) projected.stars = entry.stars;
  if (entry.streak !== undefined) projected.streak = entry.streak;
  if (entry.completionPercent !== undefined) projected.completionPercent = entry.completionPercent;
  if (entry.rank !== undefined) projected.rank = entry.rank;
  if (entry.previousRank !== undefined) projected.previousRank = entry.previousRank;
  if (entry.currentRank !== undefined) projected.currentRank = entry.currentRank;
  if (entry.movement !== undefined) projected.movement = entry.movement;
  return projected;
}

/**
 * @param {object} params
 * @param {string|undefined} params.authorizationHeader
 * @param {unknown} params.body
 * @param {object} params.deps
 * @param {import('firebase-admin/firestore').Firestore} params.deps.adminDb - ClassMate's OWN Firestore Admin instance
 * @param {(idToken: string) => Promise<string|null>} [params.deps.verifyLearningHubIdToken] - TEST-ONLY override
 * @param {(uid: string, learnerProfileId: string) => Promise<boolean>} [params.deps.verifyLearnerProfileOwnership] - TEST-ONLY override
 * @returns {Promise<{httpStatus: number, body: object}>}
 */
export async function handleGetRecognitionForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetRecognitionForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
  }
  const verifyIdToken = deps.verifyLearningHubIdToken ?? defaultVerifyLearningHubIdToken;
  const verifyOwnership = deps.verifyLearnerProfileOwnership ?? defaultVerifyLearnerProfileOwnership;

  // --- 1. Authentication: a real, verified Learning Hub caller ---
  if (typeof authorizationHeader !== 'string' || !authorizationHeader.startsWith('Bearer ')) {
    return { httpStatus: 401, body: UNAUTHENTICATED };
  }
  const idToken = authorizationHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    return { httpStatus: 401, body: UNAUTHENTICATED };
  }
  let verifiedUid = null;
  try {
    verifiedUid = await verifyIdToken(idToken);
  } catch {
    verifiedUid = null;
  }
  if (!verifiedUid) {
    return { httpStatus: 401, body: UNAUTHENTICATED };
  }

  // --- 2. Request shape validation: ONLY learnerProfileId + classroomId + period ---
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  if (Object.prototype.hasOwnProperty.call(body, 'studentId')) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  const hasOnlyAllowedFields = Object.keys(body).every((key) => ALLOWED_BODY_FIELDS.includes(key));
  if (!hasOnlyAllowedFields) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  const { learnerProfileId, classroomId, period } = body;
  if (!isBoundedString(learnerProfileId, MAX_ID_LENGTH) || !isBoundedString(classroomId, MAX_ID_LENGTH)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  if (!RECOGNITION_PERIODS.includes(period)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }

  // --- 3. Identity binding: does learnerProfileId actually belong to verifiedUid? ---
  let ownsProfile = false;
  try {
    ownsProfile = await verifyOwnership(verifiedUid, learnerProfileId);
  } catch {
    ownsProfile = false;
  }
  if (!ownsProfile) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  // --- 4. Resolve studentId from the caller's own ACTIVE relationship ---
  let relationshipSnap;
  try {
    relationshipSnap = await deps.adminDb
      .collection('learnerClassroomRelationships')
      .doc(buildRelationshipId(learnerProfileId, classroomId))
      .get();
  } catch (err) {
    console.error('[getRecognitionForLearner] relationship lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!relationshipSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const relationship = relationshipSnap.data();
  if (
    relationship.status !== RELATIONSHIP_STATUS.ACTIVE ||
    !relationship.studentId ||
    relationship.classroomId !== classroomId
  ) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  // --- 5. Load the classroom, confirm the student is still really on the roster ---
  let classroomSnap;
  try {
    classroomSnap = await deps.adminDb.collection('classrooms').doc(classroomId).get();
  } catch (err) {
    console.error('[getRecognitionForLearner] classroom lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!classroomSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const classroomData = classroomSnap.data();

  const studentTeam = findStudentTeam(classroomData, relationship.studentId);
  if (!studentTeam) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  // --- 6. Compute every category available for this period — never a stored record, always fresh (see this file's own "persistent vs. dynamic" note) ---
  const categories = listRecognitionCategoriesForPeriod(period).map((category) => ({
    categoryId: category.id,
    label: category.label,
    icon: category.icon,
    group: category.group,
    reasonText: category.reasonText,
    winners: getRecognitionWinners(classroomData, category.id, period).map(projectLeaderboardEntry),
    leaderboard: getLeaderboard(classroomData, category.id, period).map(projectLeaderboardEntry),
  }));

  return {
    httpStatus: 200,
    body: {
      ok: true,
      period,
      viewerStudentId: relationship.studentId,
      categories,
    },
  };
}
