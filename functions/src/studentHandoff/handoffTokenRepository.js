/**
 * functions/src/studentHandoff/handoffTokenRepository.js
 *
 * Admin-SDK-only data access for the Cross-Project Student Handoff's own
 * opaque, single-use token — `classroomHandoffTokens/{tokenId}`. No
 * firestore.rules entry exists for this collection (same convention
 * already established for `deviceSignInSessions`/`deviceSignInRateLimits`
 * — see firestore.rules' own catch-all `match /{document=**} { allow
 * read, write: if false; }` at the end of that file): every document
 * here is written and read exclusively by trusted Cloud Function code,
 * via the Admin SDK, which bypasses firestore.rules entirely — there is
 * no client-reachable path to this collection at all, by construction,
 * not merely by an explicit denial rule.
 *
 * `tokenId` IS the document id — a 256-bit CSPRNG value (see
 * ./config.js's own TOKEN_BYTE_LENGTH), never a predictable or
 * client-supplied value. This is the one and only "credential" in this
 * whole handoff: possession of this exact string is what lets Learning
 * Hub's backend redeem it, nothing else about the request matters (see
 * ./verifyStudentHandoffTokenEndpoint.js's own header comment for why no
 * further application-level auth check happens there — the real
 * boundary is IAM invoker allowlisting plus this token's own entropy).
 *
 * SINGLE-USE, ATOMIC: redeemHandoffToken() runs inside one Firestore
 * transaction that reads the token, checks every validity condition,
 * and flips `used: true` in the SAME transaction a success is returned
 * from — a concurrent second redemption attempt (the real replay case
 * this design must close) can never also see `used: false`, by the same
 * read-then-write-inside-one-transaction guarantee this codebase already
 * relies on elsewhere (see functions/src/learnerVerification/
 * activateLearnerConnection.js's own header comment on exactly this
 * pattern).
 *
 * FAILS CLOSED, uniformly, for every rejection reason — missing,
 * already-used, expired, or wrong-audience all collapse to the
 * identical `{ ok: false }`, mirroring this bridge's own established
 * anti-oracle convention (functions/src/learnerVerification/
 * verifyLearnerConnection.js's own GENERIC_FAILURE). This endpoint sits
 * behind an IAM invoker allowlist (only Learning Hub's own narrowly-
 * scoped service account can call it at all — see
 * ../../index.js's own `verifyStudentHandoffToken` export), so this is
 * belt-and-suspenders rather than the only line of defense, but costs
 * nothing to keep uniform.
 */

import { randomBytes } from 'node:crypto';
import { TOKEN_TTL_MS, HANDOFF_AUDIENCE, TOKEN_BYTE_LENGTH } from './config.js';

const COLLECTION = 'classroomHandoffTokens';

function generateTokenId() {
  return randomBytes(TOKEN_BYTE_LENGTH).toString('base64url');
}

/**
 * Mints and stores a brand-new handoff token for this exact, already-
 * verified (classroomId, studentId) pair, carrying the already-resolved
 * `learnerProfileId` if an ACTIVE `learnerClassroomRelationships` match
 * for this student already exists (null otherwise — see
 * ./mintHandoffEndpoint.js's own header comment for how that is
 * resolved; this module trusts it as already-validated input, never
 * re-derives it).
 *
 * `joinCode` — the classroom's own current `classroomStudentJoinCode`
 * (see js/models/Classroom.js, js/services/workspaceService.js's own
 * CLASSROOM_SECRET_FIELDS) — is carried through ONLY so Learning Hub's
 * redemption side can PRE-SCOPE the existing roster-claim flow
 * (getClassroomRoster -> showClassroomRosterPicker ->
 * redeemInvitation()) without asking the student to re-type a code they
 * never saw in the first place (handoff design's own "unlinked/
 * first-time" case). This is a deliberate, narrow exception to that
 * field's usual "never returned by any read endpoint" rule (see
 * studentJoin/studentJoinRepository.js's own header comment on
 * CLASSROOM_SECRET_FIELDS): the caller minting this token has ALREADY
 * independently proven (via its own studentSessionLinks entry — see
 * mintHandoffEndpoint.js) that it is a genuinely-joined device for THIS
 * exact classroom, so this grants it nothing it couldn't already have
 * asked its own teacher for, and the value only ever travels inside
 * this single-use, audience-bound, IAM-gated server-to-server token —
 * never in the handoff URL itself (that carries only the opaque
 * tokenId). `null` when the classroom has no join code set yet (should
 * not happen in practice — every classroom gets one at creation — but
 * never assumed).
 *
 * @returns {Promise<string>} the minted tokenId
 */
export async function mintHandoffToken(adminDb, { classroomId, studentId, learnerProfileId, joinCode }, nowMs) {
  const tokenId = generateTokenId();
  const nowIso = new Date(nowMs).toISOString();
  await adminDb.collection(COLLECTION).doc(tokenId).set({
    classroomId,
    studentId,
    learnerProfileId: learnerProfileId ?? null,
    joinCode: joinCode ?? null,
    audience: HANDOFF_AUDIENCE,
    used: false,
    createdAt: nowIso,
    expiresAt: nowMs + TOKEN_TTL_MS,
  });
  return tokenId;
}

/**
 * Redeems (and burns) a handoff token. Every rejection reason —
 * nonexistent, already used, expired, or a mismatched audience — returns
 * the identical `{ ok: false }`, never distinguished (see this file's
 * own header comment).
 *
 * @returns {Promise<
 *   {ok: true, classroomId: string, studentId: string, learnerProfileId: string|null, joinCode: string|null} |
 *   {ok: false}
 * >}
 */
export async function redeemHandoffToken(adminDb, tokenId, nowMs) {
  if (typeof tokenId !== 'string' || tokenId.length === 0) {
    return { ok: false };
  }
  const ref = adminDb.collection(COLLECTION).doc(tokenId);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { ok: false };

    const data = snap.data();
    if (data.used === true) return { ok: false };
    if (data.audience !== HANDOFF_AUDIENCE) return { ok: false };
    if (typeof data.expiresAt !== 'number' || data.expiresAt < nowMs) return { ok: false };

    tx.update(ref, { used: true, usedAt: new Date(nowMs).toISOString() });

    return {
      ok: true,
      classroomId: data.classroomId,
      studentId: data.studentId,
      learnerProfileId: data.learnerProfileId ?? null,
      joinCode: data.joinCode ?? null,
    };
  });
}

export { COLLECTION };
