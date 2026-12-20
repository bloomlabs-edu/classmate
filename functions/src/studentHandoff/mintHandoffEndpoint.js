/**
 * functions/src/studentHandoff/mintHandoffEndpoint.js
 *
 * The framework-agnostic CORE of `mintLearningHubHandoff` — deliberately
 * separated from any `onRequest`/CORS glue (see ../../index.js), matching
 * this repo's own established split (see
 * ../studentJoin/studentJoinEndpoints.js, ../verifyLearnerConnectionEndpoint.js).
 *
 * Reached by an already-anonymously-authenticated ClassMate Student Mode
 * device slot (services/studentAuthService.js's own
 * ensureAnonymousSignIn()/getIdTokenForSlot()) tapping "Open Learning
 * Hub." Requires a real, verified Firebase ID token — never a
 * client-supplied uid — exactly like confirmStudentJoin
 * (../studentJoin/studentJoinEndpoints.js's own verifyCallerIdToken()).
 *
 * RESOLVING "is this device slot genuinely in this classroom?": never
 * trusts a caller-supplied classroomId alone. The caller's own
 * `classrooms/{classroomId}/studentSessionLinks/{uid}` document — the
 * SAME document ../studentJoin/studentJoinRepository.js's own
 * confirmJoin() is the one and only thing that ever creates — is the
 * real, server-verified fact being checked here. A device slot that
 * never completed Student Join for this exact classroomId has no such
 * document and is rejected (generic `not_joined`, not an anti-oracle
 * shape — this caller already knows its own join state, there is
 * nothing to hide from it here, unlike the Learning-Hub-facing
 * endpoints elsewhere in this bridge).
 *
 * RETURNING-STUDENT DETECTION: queries `learnerClassroomRelationships`
 * for an ACTIVE match on (classroomId, studentId) — the exact same
 * three-field filter
 * ../learnerVerification/activateLearnerConnection.js's own
 * `conflictingActiveQuery` and
 * ../learnerVerification/verifyLearnerConnection.js's own
 * `studentAlreadyActiveForAnotherLearner()` already use against this
 * same collection, reused here rather than invented fresh. If found,
 * its `learnerProfileId` (Learning Hub's own opaque id) is carried into
 * the minted token's context — this is the one fact that lets Learning
 * Hub recognize a RETURNING student without any re-identification step.
 * `null` otherwise — Learning Hub then routes to its existing
 * roster-claim flow, pre-scoped via this token's `classroomId`/
 * `joinCode` (see ./handoffTokenRepository.js's own header comment on
 * why `joinCode` is included at all).
 *
 * RATE-LIMITED per-uid (accountable — see ./config.js's own header
 * comment for why a uid-keyed, slightly-more-generous budget than the
 * public IP-keyed endpoints is still the right posture here).
 */

import { checkAndRecordAttempt } from '../deviceSignIn/rateLimiter.js';
import { RATE_LIMITS, LEARNING_HUB_HANDOFF_REDIRECT_BASE_URL } from './config.js';
import { mintHandoffToken } from './handoffTokenRepository.js';
import { RELATIONSHIP_STATUS } from '../learnerVerification/learnerConnectionShared.js';

const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const RATE_LIMITED = Object.freeze({ ok: false, error: 'rate_limited' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });
// Deliberately NOT collapsed into the same shape as a malformed request —
// this caller (its own already-joined device slot) legitimately needs to
// know "you haven't joined this classroom yet" is why minting failed, to
// decide whether to send the student back through Student Join first.
// This is not the Learning-Hub-facing anti-oracle boundary elsewhere in
// this bridge; nothing here is hidden from a caller about its own,
// already-known join state.
const NOT_JOINED = Object.freeze({ ok: false, error: 'not_joined' });

const MAX_ID_LENGTH = 200;

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

async function verifyCallerIdToken(authorizationHeader, verifyIdToken) {
  if (typeof authorizationHeader !== 'string' || !authorizationHeader.startsWith('Bearer ')) return null;
  const idToken = authorizationHeader.slice('Bearer '.length).trim();
  if (!idToken) return null;
  try {
    return await verifyIdToken(idToken);
  } catch {
    return null;
  }
}

/**
 * @param {object} params
 * @param {string|undefined} params.authorizationHeader
 * @param {unknown} params.body - `{ classroomId: string }`
 * @param {object} params.deps
 * @param {import('firebase-admin/firestore').Firestore} params.deps.adminDb
 * @param {() => number} params.deps.now
 * @param {(idToken: string) => Promise<string>} params.deps.verifyIdToken
 * @returns {Promise<{httpStatus: number, body: object}>}
 */
export async function handleMintLearningHubHandoffRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleMintLearningHubHandoffRequest requires deps.adminDb');
  }

  const uid = await verifyCallerIdToken(authorizationHeader, deps.verifyIdToken);
  if (!uid) return { httpStatus: 401, body: UNAUTHENTICATED };

  const allowed = await checkAndRecordAttempt(deps.adminDb, `mintLearningHubHandoff:${uid}`, RATE_LIMITS.mintLearningHubHandoff, deps.now());
  if (!allowed) return { httpStatus: 429, body: RATE_LIMITED };

  const classroomId = body?.classroomId;
  if (!isBoundedString(classroomId, MAX_ID_LENGTH)) return { httpStatus: 400, body: INVALID_REQUEST };

  const sessionLinkSnap = await deps.adminDb
    .collection('classrooms')
    .doc(classroomId)
    .collection('studentSessionLinks')
    .doc(uid)
    .get();
  if (!sessionLinkSnap.exists) return { httpStatus: 200, body: NOT_JOINED };
  const { studentId } = sessionLinkSnap.data();

  const [classroomSnap, activeRelationshipSnap] = await Promise.all([
    deps.adminDb.collection('classrooms').doc(classroomId).get(),
    deps.adminDb
      .collection('learnerClassroomRelationships')
      .where('classroomId', '==', classroomId)
      .where('studentId', '==', studentId)
      .where('status', '==', RELATIONSHIP_STATUS.ACTIVE)
      .limit(1)
      .get(),
  ]);

  // Classroom having vanished between the session-link check above and
  // here is not expected in practice, but this endpoint never assumes a
  // document it is about to read fields from still exists — fails
  // closed with the same generic NOT_JOINED shape rather than throwing.
  if (!classroomSnap.exists) return { httpStatus: 200, body: NOT_JOINED };

  const learnerProfileId = activeRelationshipSnap.empty ? null : activeRelationshipSnap.docs[0].data().learnerProfileId ?? null;
  // See ./handoffTokenRepository.js's own mintHandoffToken() header
  // comment for why carrying this one secret field through this one
  // narrow, already-proven-joined path is a deliberate, documented
  // exception, not an oversight.
  const joinCode = classroomSnap.data().classroomStudentJoinCode ?? null;

  const tokenId = await mintHandoffToken(deps.adminDb, { classroomId, studentId, learnerProfileId, joinCode }, deps.now());

  return {
    httpStatus: 200,
    body: {
      ok: true,
      tokenId,
      learningHubRedirectUrl: `${LEARNING_HUB_HANDOFF_REDIRECT_BASE_URL}/?handoff=${encodeURIComponent(tokenId)}`,
    },
  };
}
