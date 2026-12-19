/**
 * functions/src/studentJoin/config.js
 *
 * Non-secret configuration for the Student Join flow — the Admin-SDK
 * Cloud Function path that replaces the direct, client-side
 * `classrooms/{id}` read a brand-new student device used to make
 * before any `studentSessionLinks` entry could exist (see
 * docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md §7 and
 * firestore.rules' own comment on the classrooms `get` rule).
 *
 * RATE LIMITING — REQUIRED, NOT OPTIONAL, same posture as
 * functions/src/deviceSignIn/config.js's own header comment: a
 * classroom's student-facing join code
 * (utils/idGenerator.js's generateJoinCode(), reused unchanged here) is
 * a 6-character string drawn from a 31-character alphabet — roughly
 * log2(31^6) ≈ 29.7 bits of entropy. That is NOT high enough to treat
 * as a sufficient standalone gate against an unauthenticated,
 * unlimited-attempt caller — exactly the same shape of problem the
 * device-signin pairing code already solves, and this module
 * deliberately reuses that EXACT rate-limiter primitive
 * (functions/src/deviceSignIn/rateLimiter.js) rather than inventing a
 * second one. `joinWithStudentCode` is the one fully-unauthenticated
 * endpoint here (a brand-new device has no identity yet — the entire
 * reason this Cloud Function exists), so it is IP-keyed, mirroring
 * `start`/`poll` in deviceSignIn/config.js. `confirmStudentJoin` runs
 * AFTER the device has a real (if freshly-created) Firebase Anonymous
 * Auth uid (see client sequencing fix in services/studentAuthService.js/
 * ui/student-portal/onboarding/StudentDeviceFlow.js), so it is uid-keyed
 * — accountable, a slightly more generous budget is fine, matching
 * deviceSignIn's own `approve`/`deny` reasoning.
 */

export const RATE_LIMITS = Object.freeze({
  joinWithStudentCode: Object.freeze({ maxAttempts: 15, windowMs: 60 * 1000 }),
  confirmStudentJoin: Object.freeze({ maxAttempts: 10, windowMs: 60 * 1000 }),
});

/** Matches utils/idGenerator.js's own JOIN_CODE_LENGTH — kept as a separate literal here (not imported) since that module is client-only (uses `crypto`/`Math.random()` conventions meant for the browser) and this file only needs the shape, never the generator itself. */
export const STUDENT_JOIN_CODE_LENGTH = 6;
