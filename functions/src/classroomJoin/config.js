/**
 * functions/src/classroomJoin/config.js
 *
 * Non-secret configuration for the co-teacher/program-manager "Join a
 * Classroom by Code" flow — the Admin-SDK Cloud Function that replaces
 * the former direct client read of `joinCodes/{code}` plus a raw
 * client `update()` on `classrooms/{classroomId}` gated only by
 * firestore.rules' own isSelfOnlyJoin() (see that function's removal,
 * firestore.rules' own comment on the classrooms `update` rule, and
 * tests/rules/joinCodesReadSecurity.rules.test.js for the regression
 * proof the old path is closed).
 *
 * RATE LIMITING — REQUIRED, NOT OPTIONAL, same posture as
 * functions/src/studentJoin/config.js's own header comment: this join
 * code (utils/idGenerator.js's generateJoinCode(), unchanged
 * alphabet/length here) is a 6-character string drawn from a
 * 31-character alphabet — roughly log2(31^6) ≈ 29.7 bits of
 * entropy, not sufficient as a standalone gate against an unlimited-
 * attempt caller. Unlike the student join flow, this endpoint's caller
 * already has a real Firebase Auth identity (an existing teacher
 * account — this app has no sign-up gate of its own, so "real
 * identity" is a low bar, but it IS accountable and uid-keyed), so
 * this reuses the exact same uid-keyed posture and primitive
 * confirmStudentJoin already established — see this module's own
 * handler importing functions/src/deviceSignIn/rateLimiter.js, the one
 * rate-limiter every endpoint in this codebase shares rather than each
 * inventing its own.
 */

export const RATE_LIMITS = Object.freeze({
  joinClassroomByCode: Object.freeze({ maxAttempts: 10, windowMs: 60 * 1000 }),
});

/**
 * Every role a join code is ever allowed to grant a SELF-joining user —
 * matches js/services/workspaceService.js's own SELF_JOINABLE_ROLES
 * exactly (keep both lists in sync; this module cannot import that
 * file directly, since it is written for the browser bundle, not this
 * Cloud Functions runtime). Deliberately never 'owner'/'viewer'/
 * 'student'/'parent'/'head_master' — a self-join must never escalate
 * beyond the two roles this app's own join-code UI ever grants (see
 * ui/views/StudentAccessView.js's Co-Teacher and Program Manager
 * invite tiles).
 */
export const SELF_JOINABLE_ROLES = Object.freeze(['teacher', 'program_manager']);

/** Matches utils/idGenerator.js's own JOIN_CODE_LENGTH — kept as a separate literal here (not imported), same reasoning as functions/src/studentJoin/config.js's own STUDENT_JOIN_CODE_LENGTH: that module is client-only. */
export const JOIN_CODE_LENGTH = 6;
