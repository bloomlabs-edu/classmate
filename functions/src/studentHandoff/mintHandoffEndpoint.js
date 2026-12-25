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
 * for every relationship matching (classroomId, studentId), regardless
 * of status (no `.where('status', ...)` filter — widened by TASK 3;
 * the old query only ever matched ACTIVE, which made a REVOKED
 * relationship indistinguishable from "never connected at all," both
 * resolving to `learnerProfileId: null`). An ACTIVE match (if present)
 * always wins and is treated exactly as before — its `learnerProfileId`
 * (Learning Hub's own opaque id) is carried into the minted token's
 * context, the one fact that lets Learning Hub recognize a RETURNING
 * student without any re-identification step. Only when NO ACTIVE
 * match exists is a REVOKED one considered, surfaced as
 * `connectionStatus: 'revoked'` with `learnerProfileId` left `null` —
 * deliberately NEVER the revoked relationship's own old
 * learnerProfileId, so this path can never, even accidentally, hand
 * Learning Hub something it could use to silently reactivate a revoked
 * connection (see ./handoffTokenRepository.js's own mintHandoffToken()
 * header comment for the exact three-shape contract this produces). No
 * relationship at all is the genuinely-fresh case — same
 * `learnerProfileId: null` the original code always returned for it,
 * with no `connectionStatus` field, unchanged. Learning Hub then routes
 * to its existing roster-claim flow for both the fresh and the revoked
 * case — this endpoint's job ends at reporting which one it is. On the
 * Learning Hub side, `connectionStatus: 'revoked'` is expected to
 * render a plain, non-alarming "classroom access requires teacher
 * approval" message, never an error — and to never silently reactivate
 * the connection itself; the only path back to ACTIVE is the teacher
 * re-approving through ui/views/ConnectLearningHubView.js's own
 * existing Activate mechanism, unaffected by anything in this file.
 *
 * This endpoint does not, and must never, touch
 * `learnerClassroomRelationships` beyond reading its own `status`/
 * `learnerProfileId` fields — no write of any kind happens here, so a
 * revoked relationship can never be reactivated (silently or
 * otherwise) merely by a student tapping "Open Learning Hub." Nothing
 * here reads or writes any Learning Hub-owned personal data (My Words,
 * My Concepts, or anything else a learner profile holds) — this
 * endpoint only ever resolves which connectionStatus applies.
 *
 * `classroomId` ALONE is carried through for Learning Hub's roster-claim
 * pre-scoping — TASK 4 removed `joinCode`/`classroomStudentJoinCode`
 * from this entire path (see ./handoffTokenRepository.js's own header
 * comment): an unlinked or revoked student must request their
 * classroom's code through its normal secure process on the Learning
 * Hub side, exactly like any other first-time joiner, never a
 * shortcut carried by this token.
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

  const [classroomSnap, relationshipsSnap] = await Promise.all([
    deps.adminDb.collection('classrooms').doc(classroomId).get(),
    // No `.where('status', ...)` filter — widened by TASK 3 to fetch
    // every relationship for this (classroomId, studentId) pair,
    // regardless of status, so a REVOKED one can be distinguished from
    // "never connected" below. See this file's own header comment.
    deps.adminDb
      .collection('learnerClassroomRelationships')
      .where('classroomId', '==', classroomId)
      .where('studentId', '==', studentId)
      .get(),
  ]);

  // Classroom having vanished between the session-link check above and
  // here is not expected in practice, but this endpoint never assumes a
  // document it is about to read fields from still exists — fails
  // closed with the same generic NOT_JOINED shape rather than throwing.
  if (!classroomSnap.exists) return { httpStatus: 200, body: NOT_JOINED };

  const relationships = relationshipsSnap.docs.map((d) => d.data());
  const activeRelationship = relationships.find((r) => r.status === RELATIONSHIP_STATUS.ACTIVE);
  // Only considered when there is NO active relationship — an ACTIVE
  // match always wins, matching the original behavior exactly.
  const revokedRelationship = !activeRelationship && relationships.find((r) => r.status === RELATIONSHIP_STATUS.REVOKED);

  const learnerProfileId = activeRelationship ? activeRelationship.learnerProfileId ?? null : null;
  const connectionStatus = revokedRelationship ? 'revoked' : undefined;

  const tokenId = await mintHandoffToken(deps.adminDb, { classroomId, studentId, learnerProfileId, connectionStatus }, deps.now());

  return {
    httpStatus: 200,
    body: {
      ok: true,
      tokenId,
      learningHubRedirectUrl: `${LEARNING_HUB_HANDOFF_REDIRECT_BASE_URL}/?handoff=${encodeURIComponent(tokenId)}`,
    },
  };
}
