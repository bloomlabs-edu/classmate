/**
 * functions/src/getStandingsForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their classroom's LIVE Team / Scoreboard
 * Standings — the one standings surface the Student Mode capability
 * audit confirms is genuinely shared, component-identical code between
 * the teacher dashboard and the student portal
 * (ui/components/TeamStandingsBoard.js, "one component, two
 * consumers"). This endpoint computes NOTHING of its own: every number
 * comes from standingsProjection.js's verbatim duplicate of
 * js/services/teamStatisticsService.js's own getLiveTeamStandingsWithMovement()/
 * getLiveStudentStandings(), fed the real classroom document — never a
 * second, competing scoring engine (see
 * docs/architecture/STUDENT_MODE_TO_LEARNING_HUB_MIGRATION.md §17.5/§13,
 * "do not create a second scoring/recognition engine").
 *
 * Follows the exact same trust model as
 * getAchievementsForLearnerEndpoint.js: authenticate the caller's own
 * Learning Hub ID token, bind the claimed learnerProfileId to that
 * identity via the cross-project ownership check, resolve studentId
 * exclusively from the caller's own ACTIVE learnerClassroomRelationships
 * record (never accepted as a request input), then project only what
 * this learner is entitled to see.
 *
 * WHAT "entitled to see" MEANS HERE, reasoned explicitly (not asserted):
 *
 *   - Every REAL team's own name/score/rank/movement (the `teams`
 *     field below) is returned in full, including every other team's
 *     own name and score. This is deliberate, not an oversight: the
 *     Student Mode capability audit confirms the live "Team /
 *     Scoreboard Standings" tab already shows every student, in every
 *     classroom, this exact team-level leaderboard today — it is
 *     classroom-wide-visible by original product design, not
 *     per-student private data. Mirroring it cross-project at the
 *     identical trust level a signed-in classroom member already has
 *     in ClassMate itself does not weaken anything (the same reasoning
 *     getClassroomRosterForLearnerEndpoint.js's own header comment
 *     already applies to roster names).
 *   - Individual STUDENT-level scores are different in kind, and are
 *     deliberately NOT returned for anyone other than the caller's own
 *     studentId — even though standingsProjection.js's
 *     getLiveStudentStandings() can compute a full per-team roster.
 *     The audit is explicit that ClassMate's own live Team Detail
 *     screen is "deliberately minimal today... navigation works, not
 *     full roster/stat exploration" — i.e. ClassMate itself does not
 *     yet show a student their teammates' individual scores. Returning
 *     that here would expose MORE than the live product currently
 *     does, which is exactly the boundary this bridge's own
 *     established principle ("render-only projection of what already
 *     exists") forbids. `student` below is therefore always exactly
 *     one row: the caller's own.
 *
 * NO FIRESTORE WRITES ANYWHERE — strictly a read.
 *
 * FAILS CLOSED, uniformly, for every failure category — a caller
 * cannot distinguish any of these from one another, matching this
 * bridge's established anti-oracle convention.
 *
 * NEVER logs: the bearer token, learnerProfileId, classroomId,
 * studentId, or any score/standing.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';
import { getLiveTeamStandingsWithMovement, getLiveStudentStandings } from './standingsProjection.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'standings_unavailable' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });

const MAX_ID_LENGTH = 200;
const ALLOWED_BODY_FIELDS = ['learnerProfileId', 'classroomId'];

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

/** Field-by-field only, never a spread of anything projection-sourced. */
function projectTeamEntry(entry) {
  return {
    teamId: entry.teamId,
    teamName: entry.teamName,
    score: entry.score,
    rank: entry.rank,
    previousRank: entry.previousRank,
    movement: entry.movement,
    movementAmount: entry.movementAmount,
  };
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
export async function handleGetStandingsForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetStandingsForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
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

  // --- 2. Request shape validation: ONLY learnerProfileId + classroomId ---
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
  const { learnerProfileId, classroomId } = body;
  if (!isBoundedString(learnerProfileId, MAX_ID_LENGTH) || !isBoundedString(classroomId, MAX_ID_LENGTH)) {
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
    console.error('[getStandingsForLearner] relationship lookup failed, failing closed:', err && err.message);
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

  // --- 5. Load the classroom, compute standings ---
  let classroomSnap;
  try {
    classroomSnap = await deps.adminDb.collection('classrooms').doc(classroomId).get();
  } catch (err) {
    console.error('[getStandingsForLearner] classroom lookup failed, failing closed:', err && err.message);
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

  const teams = getLiveTeamStandingsWithMovement(classroomData)
    .map(projectTeamEntry)
    .sort((a, b) => a.rank - b.rank);

  const teamRoster = getLiveStudentStandings(classroomData, studentTeam.id);
  const ownEntry = teamRoster.find((entry) => entry.studentId === relationship.studentId);
  if (!ownEntry) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  return {
    httpStatus: 200,
    body: {
      ok: true,
      standings: {
        teams,
        student: {
          studentId: ownEntry.studentId,
          studentName: ownEntry.studentName,
          score: ownEntry.score,
          rank: ownEntry.rank,
          teamId: studentTeam.id,
          teamName: studentTeam.name,
          isUngroupedTeam: studentTeam.isUngrouped === true,
        },
      },
    },
  };
}
