/**
 * functions/src/classroomJoin/classroomJoinEndpoints.js
 *
 * The framework-agnostic CORE of the new `joinClassroomByCode` Cloud
 * Function — deliberately separated from `onRequest`/CORS glue (see
 * ../../index.js), same convention as
 * functions/src/studentJoin/studentJoinEndpoints.js.
 *
 * Replaces the former flow where a co-teacher/program-manager resolved
 * a join code via a direct, un-rate-limited client Firestore read
 * (`joinCodes/{code}`, formerly `allow read: if request.auth != null`
 * — any signed-in account, no rate limit) and then performed the
 * actual membership write themselves via a raw client `update()`,
 * gated only by firestore.rules' own isSelfOnlyJoin() — which never
 * verified the caller had actually read a valid code at all, making a
 * bare, guessed/enumerated classroomId already sufficient on its own
 * (see firestore.rules' former joinCodes/{code} comment for the full
 * write-up of this gap, and tests/rules/joinCodesReadSecurity.rules.test.js
 * for the permanent regression coverage proving it is now closed).
 *
 * This single endpoint now does both steps itself, server-side: it is
 * the only trusted process that reads the code AND performs the
 * write, so returning a resolved classroomId to the client for it to
 * then write itself would simply recreate the same escalation one
 * layer later — deliberately not done.
 *
 * Every failure uses the same generic `invalid_or_expired` shape
 * (anti-oracle — matches functions/src/studentJoin/studentJoinEndpoints.js's
 * own convention): a caller can never distinguish "no such code,"
 * "code resolved but the classroom is gone," "role not self-joinable,"
 * from one another.
 */
import { checkAndRecordAttempt } from '../deviceSignIn/rateLimiter.js';
import { RATE_LIMITS, SELF_JOINABLE_ROLES, JOIN_CODE_LENGTH } from './config.js';
import { resolveJoinCodeAdmin, addSelfAsMemberAdmin } from './classroomJoinRepository.js';

const RATE_LIMITED = Object.freeze({ ok: false, error: 'rate_limited' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });
const INVALID_OR_EXPIRED = Object.freeze({ ok: false, error: 'invalid_or_expired' });

const MAX_DISPLAY_NAME_LENGTH = 200;

const JOIN_ROLE_DEFAULT_DISPLAY_NAME = Object.freeze({ teacher: 'Teacher', program_manager: 'Program Manager' });

/** Generous upper bound (not an exact-length check) — mirrors functions/src/studentJoin/studentJoinEndpoints.js's own isValidStudentJoinCodeShape() rationale: this never has to change in lockstep with utils/idGenerator.js's own JOIN_CODE_LENGTH, and tolerates a client that hasn't trimmed/uppercased yet (this module normalizes below). */
function isValidCodeShape(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= JOIN_CODE_LENGTH * 4;
}

function isValidOptionalDisplayName(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.length <= MAX_DISPLAY_NAME_LENGTH);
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
 * The co-teacher/program-manager "Join a Classroom" action, now fully
 * server-side. Requires a real Firebase ID token (this app's teacher
 * accounts are never anonymous); rate-limited per-uid (accountable,
 * see ./config.js).
 */
export async function handleJoinClassroomByCode({ authorizationHeader, body, deps }) {
  const uid = await verifyCallerIdToken(authorizationHeader, deps.verifyIdToken);
  if (!uid) return { httpStatus: 401, body: UNAUTHENTICATED };

  const allowed = await checkAndRecordAttempt(deps.adminDb, `joinClassroomByCode:${uid}`, RATE_LIMITS.joinClassroomByCode, deps.now());
  if (!allowed) return { httpStatus: 429, body: RATE_LIMITED };

  const code = body?.code;
  const displayName = body?.displayName;
  if (!isValidCodeShape(code) || !isValidOptionalDisplayName(displayName)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }

  const resolved = await resolveJoinCodeAdmin(deps.adminDb, normalizeCode(code), { trustCutoff: deps.trustCutoff });
  if (!resolved) return { httpStatus: 200, body: INVALID_OR_EXPIRED };

  const { classroomId, role } = resolved;
  if (!SELF_JOINABLE_ROLES.includes(role)) return { httpStatus: 200, body: INVALID_OR_EXPIRED };

  const memberInfo = {
    role,
    displayName: displayName || JOIN_ROLE_DEFAULT_DISPLAY_NAME[role],
    joinedAt: new Date(deps.now()).toISOString(),
  };
  await addSelfAsMemberAdmin(deps.adminDb, classroomId, uid, memberInfo);

  return { httpStatus: 200, body: { ok: true, classroomId, role } };
}
