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
 * `connectionStatus` — TASK 3's own addition, distinguishing a
 * REVOKED relationship from a genuinely-fresh (never connected) one;
 * both otherwise look identical (`learnerProfileId: null`) to a naive
 * reader. Exactly two shapes, chosen for minimum disruption to every
 * existing reader of this token's context:
 *   - ACTIVE match found: `learnerProfileId` is the real id;
 *     `connectionStatus` is OMITTED entirely (not stored at all — the
 *     original, pre-existing shape, unchanged).
 *   - REVOKED match found (and no ACTIVE one — an ACTIVE relationship,
 *     if one exists, always wins): `learnerProfileId` stays `null`
 *     (see ./mintHandoffEndpoint.js's own header comment on why the
 *     revoked relationship's old learnerProfileId is deliberately
 *     NEVER carried through here — a revoked connection must never be
 *     silently reactivated by this path) and `connectionStatus:
 *     'revoked'` is stored.
 *   - No relationship at all (genuinely fresh/never connected):
 *     `learnerProfileId: null`, `connectionStatus` OMITTED — same
 *     shape as the original "returning student not found" case, left
 *     untouched rather than introducing a third explicit value this
 *     token's existing readers were never built to expect.
 *
 * `joinCode` — REMOVED (TASK 4). This token never stores or carries a
 * join/invitation code of any kind, in any field, under any name — not
 * even as an explicit `null` (confirmed by
 * tests/functions/studentHandoff/handoffTokenRepository.emulator.test.js's
 * own "structurally absent" assertion, which reads the raw stored
 * document and checks for the KEY's absence, not merely a falsy
 * value). Previously this field carried the classroom's own
 * `classroomStudentJoinCode` through to Learning Hub's roster-claim
 * flow as a pre-scoping convenience; per this release's explicit
 * design decision, an unlinked/first-time student must instead request
 * their classroom's code through its normal secure process on the
 * Learning Hub side (manual entry), exactly like any other first-time
 * joiner — `classroomId` alone (never a secret; it's a document id,
 * and Learning Hub already needs it for identity resolution) is carried
 * through instead, with no shortcut around the code requirement.
 *
 * @returns {Promise<string>} the minted tokenId
 */
export async function mintHandoffToken(adminDb, { classroomId, studentId, learnerProfileId, connectionStatus }, nowMs) {
  const tokenId = generateTokenId();
  const nowIso = new Date(nowMs).toISOString();
  const tokenData = {
    classroomId,
    studentId,
    learnerProfileId: learnerProfileId ?? null,
    audience: HANDOFF_AUDIENCE,
    used: false,
    createdAt: nowIso,
    expiresAt: nowMs + TOKEN_TTL_MS,
  };
  // Only ever set when truthy ('revoked') — see this function's own
  // header comment on why the ACTIVE/fresh cases leave this field out
  // entirely rather than storing an explicit 'active'/'none'.
  if (connectionStatus) {
    tokenData.connectionStatus = connectionStatus;
  }
  await adminDb.collection(COLLECTION).doc(tokenId).set(tokenData);
  return tokenId;
}

/**
 * Redeems (and burns) a handoff token. Every rejection reason —
 * nonexistent, already used, expired, or a mismatched audience — returns
 * the identical `{ ok: false }`, never distinguished (see this file's
 * own header comment).
 *
 * @returns {Promise<
 *   {ok: true, classroomId: string, studentId: string, learnerProfileId: string|null, connectionStatus?: 'revoked'} |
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

    const result = {
      ok: true,
      classroomId: data.classroomId,
      studentId: data.studentId,
      learnerProfileId: data.learnerProfileId ?? null,
    };
    if (data.connectionStatus) {
      result.connectionStatus = data.connectionStatus;
    }
    return result;
  });
}

export { COLLECTION };
