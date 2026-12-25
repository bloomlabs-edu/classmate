/**
 * functions/src/studentJoin/studentJoinEndpoints.js
 *
 * The framework-agnostic CORE of the two new Student Join Cloud
 * Functions — deliberately separated from `onRequest`/CORS glue (see
 * ../../index.js), same convention as
 * functions/src/deviceSignIn/deviceSignInEndpoints.js and
 * functions/src/verifyLearnerConnectionEndpoint.js.
 *
 * Replaces the pre-remediation flow where a brand-new student device
 * resolved its classroom code straight through a direct, unauthenticated
 * Firestore `get` on `classrooms/{id}` (see firestore.rules' former
 * `|| true`, and docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md
 * §7 for why that read could never be scoped safely any other way once
 * `|| true` is removed):
 *
 *   1. joinWithStudentCode({ studentJoinCode }) — public, no auth
 *      possible (a brand-new device has none yet). Rate-limited by
 *      caller IP — see ./config.js's own header comment for why this
 *      join code's entropy alone is not a sufficient gate. Returns
 *      ONLY `{ classroomId, rosterNames }` — never the classroom
 *      document, never any secret field.
 *
 *   2. confirmStudentJoin({ classroomId, studentId }) — requires the
 *      caller's own Firebase ID token (now available earlier in the
 *      flow than before — see services/studentAuthService.js's
 *      ensureAnonymousSignIn() client sequencing fix). Re-verifies
 *      studentId against the classroom's own LIVE roster (never trusts
 *      the rosterNames list returned by step 1 as still current) and,
 *      only on success, creates this uid's own `studentSessionLinks`
 *      entry — the actual access-control fact firestore.rules' new
 *      classrooms `get` rule checks.
 *
 * Every failure from either function uses the same generic
 * `invalid_or_expired` shape (anti-oracle — matches
 * functions/src/verifyLearnerConnectionEndpoint.js's own convention): a
 * caller can never distinguish "no such code," "code resolved but the
 * classroom is gone," "wrong studentId," "already linked to someone
 * else," from one another.
 */

import { checkAndRecordAttempt } from '../deviceSignIn/rateLimiter.js';
import { RATE_LIMITS, STUDENT_JOIN_CODE_LENGTH } from './config.js';
import { resolveStudentJoinCode, confirmJoin } from './studentJoinRepository.js';

const RATE_LIMITED = Object.freeze({ ok: false, error: 'rate_limited' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });
const INVALID_OR_EXPIRED = Object.freeze({ ok: false, error: 'invalid_or_expired' });

const MAX_ID_LENGTH = 200;

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/** Generous upper bound (not an exact-length check) — mirrors deviceSignIn/pairingSecret.js's own isValidTvSessionTokenShape() rationale: this never has to change in lockstep with utils/idGenerator.js's own JOIN_CODE_LENGTH, and tolerates a client that hasn't trimmed/uppercased yet (this module normalizes below). */
function isValidStudentJoinCodeShape(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= STUDENT_JOIN_CODE_LENGTH * 4;
}

function normalizeCode(value) {
  return value.trim().toUpperCase();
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
 * Step 1 — a brand-new (or stale-session-recovering) student device
 * resolves a classroom code to a classroomId + roster, with no identity
 * of its own yet. Public; IP-rate-limited (see this file's own header
 * comment and ./config.js).
 */
export async function handleJoinWithStudentCode({ body, clientKey, deps }) {
  const allowed = await checkAndRecordAttempt(
    deps.adminDb,
    `joinWithStudentCode:${clientKey || 'unknown'}`,
    RATE_LIMITS.joinWithStudentCode,
    deps.now()
  );
  if (!allowed) return { httpStatus: 429, body: RATE_LIMITED };

  const studentJoinCode = body?.studentJoinCode;
  if (!isValidStudentJoinCodeShape(studentJoinCode)) return { httpStatus: 400, body: INVALID_REQUEST };

  const result = await resolveStudentJoinCode(deps.adminDb, normalizeCode(studentJoinCode));
  if (!result) return { httpStatus: 200, body: INVALID_OR_EXPIRED };

  return { httpStatus: 200, body: { ok: true, classroomId: result.classroomId, rosterNames: result.rosterNames } };
}

/**
 * Step 2 — the device, now anonymously authenticated (see this file's
 * own header comment on the client sequencing fix this depends on),
 * confirms the roster name it picked. Requires a real Firebase ID
 * token; rate-limited per-uid (accountable, see ./config.js).
 */
export async function handleConfirmStudentJoin({ authorizationHeader, body, deps }) {
  const uid = await verifyCallerIdToken(authorizationHeader, deps.verifyIdToken);
  if (!uid) return { httpStatus: 401, body: UNAUTHENTICATED };

  const allowed = await checkAndRecordAttempt(deps.adminDb, `confirmStudentJoin:${uid}`, RATE_LIMITS.confirmStudentJoin, deps.now());
  if (!allowed) return { httpStatus: 429, body: RATE_LIMITED };

  const classroomId = body?.classroomId;
  const studentId = body?.studentId;
  if (!isBoundedString(classroomId, MAX_ID_LENGTH) || !isBoundedString(studentId, MAX_ID_LENGTH)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }

  const nowIso = new Date(deps.now()).toISOString();
  const result = await confirmJoin(deps.adminDb, { classroomId, studentId, uid, nowIso });
  if (!result.ok) return { httpStatus: 200, body: INVALID_OR_EXPIRED };

  return { httpStatus: 200, body: { ok: true, classroomId: result.classroomId, studentId: result.studentId } };
}
