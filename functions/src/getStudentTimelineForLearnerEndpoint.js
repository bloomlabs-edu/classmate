/**
 * functions/src/getStudentTimelineForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their own "Your Updates" timeline — see
 * models/StudentEvent.js and
 * ui/student-portal/views/StudentJourneyView.js. Computes nothing of
 * its own: every event comes from studentTimelineProjection.js's
 * verbatim duplicate of js/services/studentEventService.js's own
 * getEventsForStudent(), fed the real classroom document.
 *
 * Follows the exact same trust model as
 * getAchievementsForLearnerEndpoint.js/getStandingsForLearnerEndpoint.js:
 * authenticate the caller's own Learning Hub ID token, bind the claimed
 * learnerProfileId to that identity, resolve studentId exclusively from
 * the caller's own ACTIVE learnerClassroomRelationships record (never
 * accepted as a request input) — then return ONLY that student's own
 * slice of `classroom.studentEvents`, already filtered server-side by
 * getEventsForStudent() (`event.studentId === studentId`). The full,
 * unfiltered array is never returned, and no other student's event is
 * ever at risk of leaking: `classroom.studentEvents` entries are per-
 * student by construction (models/StudentEvent.js), not a shared feed.
 *
 * Returns only `self`-viewer copy (title/message exactly as stored) —
 * the only viewer context this endpoint can ever produce, since a
 * learner can only ever request their own timeline. `payload` (each
 * event's own internal structured data, e.g. `{ badgeName }`) is
 * deliberately NOT included in the response: nothing in this endpoint's
 * intended consumer (a simple timeline list) reads a type-aware payload
 * today, and omitting it is the smaller, safer surface — matching this
 * bridge's own field-minimization discipline (see
 * getNotebookObligationsForLearnerEndpoint.js's own header comment).
 * `readAt`/`classroomId`/`studentId` are also omitted as redundant
 * internal bookkeeping the caller already knows or doesn't need.
 *
 * NO FIRESTORE WRITES ANYWHERE — strictly a read. FAILS CLOSED,
 * uniformly, for every failure category. NEVER logs: the bearer token,
 * learnerProfileId, classroomId, studentId, or any event content.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';
import { getEventsForStudent } from './studentTimelineProjection.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'timeline_unavailable' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });

const MAX_ID_LENGTH = 200;
const ALLOWED_BODY_FIELDS = ['learnerProfileId', 'classroomId'];
const MAX_EVENTS_RETURNED = 50;

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/** Field-by-field only, never a spread of anything Firestore-sourced. */
function projectEvent(event) {
  return {
    id: event.id,
    type: event.type,
    category: event.category,
    title: event.title,
    message: event.message,
    createdAt: event.createdAt,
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
export async function handleGetStudentTimelineForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetStudentTimelineForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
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
    console.error('[getStudentTimelineForLearner] relationship lookup failed, failing closed:', err && err.message);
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

  // --- 5. Load the classroom, project this student's own events only ---
  let classroomSnap;
  try {
    classroomSnap = await deps.adminDb.collection('classrooms').doc(classroomId).get();
  } catch (err) {
    console.error('[getStudentTimelineForLearner] classroom lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!classroomSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  const events = getEventsForStudent(classroomSnap.data(), relationship.studentId)
    .slice(0, MAX_EVENTS_RETURNED)
    .map(projectEvent);

  return { httpStatus: 200, body: { ok: true, events } };
}
