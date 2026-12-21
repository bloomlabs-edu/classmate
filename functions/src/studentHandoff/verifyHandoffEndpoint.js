/**
 * functions/src/studentHandoff/verifyHandoffEndpoint.js
 *
 * The framework-agnostic CORE of `verifyStudentHandoffToken` — the
 * server-to-server endpoint Learning Hub's own backend calls to redeem
 * (and burn) a ClassMate-minted handoff token. Mirrors
 * ../learnerProfileOwnership.js's documented IAM-private pattern
 * EXACTLY, direction-reversed: there (ClassMate calling Learning Hub),
 * ClassMate impersonates a narrow service account IAM-bound to
 * Learning Hub's function; HERE (Learning Hub calling ClassMate), the
 * roles are reversed — Learning Hub impersonates its own narrow service
 * account, IAM-bound (`roles/run.invoker`, nothing else) to THIS
 * function, and this function performs NO application-level auth check
 * of its own at all — see ../../index.js's own `verifyStudentHandoffToken`
 * export for the `invoker` allowlist that is the real (and only)
 * security boundary.
 *
 * This core module is deliberately tiny: it exists only so the
 * onRequest/JSON-body glue in ../../index.js is itself testable without
 * an HTTP server, matching this repo's "extract pure/testable logic"
 * convention — all real redemption logic (atomicity, single-use,
 * expiry, audience check) already lives in, and is already tested in,
 * ./handoffTokenRepository.js. This file adds nothing beyond request
 * shape validation and the uniform fail-closed response shape.
 */

import { redeemHandoffToken } from './handoffTokenRepository.js';

/** Every rejection reason — missing, malformed, already-used, expired, or wrong-audience — collapses to this identical shape, mirroring handoffTokenRepository.js's own anti-oracle convention (see that file's own header comment): the caller here is a trusted cross-project backend, not an untrusted public one, but there is still no legitimate reason for it to ever distinguish WHY a given tokenId failed to redeem. */
const GENERIC_FAILURE = Object.freeze({ ok: false });

const MAX_TOKEN_ID_LENGTH = 512; // generous upper bound for a base64url-encoded 256-bit value (see ./config.js's own TOKEN_BYTE_LENGTH) — never an exact-length check, same rationale as studentJoinEndpoints.js's own isValidStudentJoinCodeShape()

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/**
 * @param {object} params
 * @param {unknown} params.body - `{ tokenId: string }`
 * @param {object} params.deps
 * @param {import('firebase-admin/firestore').Firestore} params.deps.adminDb
 * @param {() => number} params.deps.now
 * @returns {Promise<{httpStatus: number, body: object}>}
 */
export async function handleVerifyStudentHandoffTokenRequest({ body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleVerifyStudentHandoffTokenRequest requires deps.adminDb');
  }

  const tokenId = body?.tokenId;
  if (!isBoundedString(tokenId, MAX_TOKEN_ID_LENGTH)) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  let result;
  try {
    result = await redeemHandoffToken(deps.adminDb, tokenId, deps.now());
  } catch (err) {
    // Belt-and-suspenders, matching verifyLearnerConnectionEndpoint.js's
    // own outer-catch discipline around its own delegated call — a
    // defect here must still fail closed, never surface a 500/stack
    // trace to a cross-project caller.
    console.error('[verifyHandoffEndpoint] redeemHandoffToken threw unexpectedly, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  if (!result || result.ok !== true) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  const responseBody = {
    ok: true,
    classroomId: result.classroomId,
    studentId: result.studentId,
    learnerProfileId: result.learnerProfileId,
  };
  // Structurally absent unless the resolved relationship was REVOKED —
  // see ./handoffTokenRepository.js's own redeemHandoffToken() header
  // comment. TASK 4 removed `joinCode` from this response entirely (not
  // even as `null`) — see that same file's own mintHandoffToken()
  // header comment.
  if (result.connectionStatus) {
    responseBody.connectionStatus = result.connectionStatus;
  }

  return { httpStatus: 200, body: responseBody };
}
