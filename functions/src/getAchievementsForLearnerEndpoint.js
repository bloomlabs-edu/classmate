/**
 * functions/src/getAchievementsForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their own ClassMate Behaviour Badges ("My
 * Achievements" — see ui/student-portal/views/StudentAchievementsView.js
 * and services/studentPortalDataService.js's own getAchievements(),
 * which this endpoint's response is a direct, deliberate mirror of).
 *
 * Follows the exact same trust model as
 * verifyLearnerConnectionEndpoint.js and (per the Student Dashboard
 * migration's own slice-1 architecture doc) Learning Hub's
 * getNotebookObligations.js: authenticate the caller's own Learning Hub
 * ID token (learningHubAuth.js), bind the claimed learnerProfileId to
 * that identity via the already-provisioned cross-project ownership
 * check (learnerProfileOwnership.js), then — NEW to this endpoint, not
 * present in verifyLearnerConnectionEndpoint.js — resolve the caller's
 * own studentId from their own ACTIVE learnerClassroomRelationships
 * record (never accepted as a request input; see step 2 below) and
 * project ONLY that one student's `badges` array out of the classroom
 * document. No other student's data in the classroom is ever read or
 * returned.
 *
 * `studentId` is never an accepted input, by construction: it is not in
 * the destructured field list below, never read from `body`, and is
 * resolved exclusively from the caller's own authoritative, ACTIVE
 * learnerClassroomRelationships record.
 *
 * NO FIRESTORE WRITES ANYWHERE — strictly a read, matching
 * getNotebookObligationsForLearner's own established convention for
 * this class of endpoint.
 *
 * FAILS CLOSED, uniformly, for every failure category (unowned
 * learnerProfileId, no ACTIVE relationship, classroom/student not
 * found) — a caller cannot distinguish any of these from one another,
 * matching this bridge's established anti-oracle convention.
 *
 * NEVER logs: the bearer token, learnerProfileId, classroomId,
 * studentId, or any badge name.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'achievements_unavailable' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });

const MAX_ID_LENGTH = 200;
const ALLOWED_BODY_FIELDS = ['learnerProfileId', 'classroomId'];

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/** A classroom document nests students inside each team's own `students` array (models/Team.js) — never a top-level/flat list — so finding one student means scanning every team, including an "Ungrouped" one if present. */
function findStudentInClassroom(classroomData, studentId) {
  const teams = Array.isArray(classroomData?.teams) ? classroomData.teams : [];
  for (const team of teams) {
    const students = Array.isArray(team?.students) ? team.students : [];
    const found = students.find((student) => student && student.id === studentId);
    if (found) return found;
  }
  return null;
}

/** Mirrors services/studentPortalDataService.js's own getAchievements() projection exactly — badge NAMES only, nothing else off the student record. */
function projectAchievements(student) {
  const badges = Array.isArray(student?.badges) ? student.badges : [];
  return badges
    .filter((name) => typeof name === 'string' && name.length > 0)
    .map((name) => ({ id: name, label: name, earnedOn: null }));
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
export async function handleGetAchievementsForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetAchievementsForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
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
    // Never an accepted input — rejected outright, not silently
    // stripped, matching verifyLearnerConnectionEndpoint.js's own
    // identical convention for the identical reason.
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
  // From here on, every rejection uses the identical domain-level
  // GENERIC_FAILURE, at 200 — anti-oracle, matching this bridge's
  // established convention.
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
    console.error('[getAchievementsForLearner] relationship lookup failed, failing closed:', err && err.message);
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

  // --- 5. Load the classroom, find this one student, project badges only ---
  let classroomSnap;
  try {
    classroomSnap = await deps.adminDb.collection('classrooms').doc(classroomId).get();
  } catch (err) {
    console.error('[getAchievementsForLearner] classroom lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!classroomSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const student = findStudentInClassroom(classroomSnap.data(), relationship.studentId);
  if (!student) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  return { httpStatus: 200, body: { ok: true, achievements: projectAchievements(student) } };
}
