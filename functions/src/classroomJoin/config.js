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
import { Timestamp } from 'firebase-admin/firestore';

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

/**
 * Which EXISTING member roles may create a joinCodes/{code} mapping at
 * all (forged-mapping remediation) — a DIFFERENT list from
 * SELF_JOINABLE_ROLES above, and deliberately so: OWNER is never
 * self-joinable (an owner is only ever set at classroom creation or a
 * future transfer-ownership flow), but an owner obviously must still be
 * able to generate/share their own classroom's join codes. VIEWER is
 * excluded (js/config/memberRoles.js's own ROLE_PERMISSIONS grants it
 * zero permissions, by design). STUDENT/PARENT/HEAD_MASTER are
 * excluded because, per that same file's header comment, they are
 * reserved, provider-agnostic PLACEHOLDERS — no code path anywhere in
 * this app has ever assigned any of them to a real uid in
 * `members`/`memberUids`. Must stay in sync with firestore.rules' own
 * JOIN_CODE_CREATOR_ROLES().
 */
export const JOIN_CODE_CREATOR_ROLES = Object.freeze(['owner', 'teacher', 'program_manager']);

/** Matches utils/idGenerator.js's own JOIN_CODE_LENGTH — kept as a separate literal here (not imported), same reasoning as functions/src/studentJoin/config.js's own STUDENT_JOIN_CODE_LENGTH: that module is client-only. */
export const JOIN_CODE_LENGTH = 6;

/**
 * JOIN_CODE_TRUST_CUTOFF — closes a gap `createdByUid` re-verification
 * alone cannot: that field only proves "a document claims this uid
 * created it," which the OLD, now-retired permissive `joinCodes/{code}`
 * create rule (`allow create: if request.auth != null`, no membership
 * check at all) let ANY authenticated caller set to ANY value,
 * including a real teacher's own uid — a forger could spoof a real
 * member's uid as `createdByUid` and resolveJoinCodeAdmin()'s own role
 * re-check would have wrongly trusted it. `createdByUid` is
 * cryptographically meaningful ONLY for documents created under the
 * NEW, strict create rule (PR #37's forged-mapping remediation).
 *
 * The fix: gate every redemption on Firestore's own SERVER-ASSIGNED
 * `DocumentSnapshot.createTime` (confirmed via the installed
 * `@google-cloud/firestore` type definitions: `readonly createTime?:
 * Timestamp` — "The time the document was created" — never a document
 * FIELD, never client-settable, impossible to forge/backdate). Any
 * document created before this cutoff is rejected unconditionally,
 * regardless of what `createdByUid` claims — only documents created
 * AFTER the new strict rules actually went live can possibly have been
 * subject to them.
 *
 * FINALIZED, PRODUCTION VALUE — the strict rules are now LIVE.
 * `1798724412448` is the exact Unix-millisecond timestamp of
 * `2026-12-31T13:40:12.4481553Z`, the moment `firebase-hosting-merge.yml`
 * (PR #37's merge to `main`, commit `ab0486b`) deployed the
 * forged-mapping-remediation `firestore.rules` to `cloud.firestore` —
 * confirmed directly from that CI run's own log line (`✔  firestore:
 * released rules firestore.rules to cloud.firestore`), not guessed or
 * approximated. This value is final for THIS trust boundary: do not
 * change it for a later redeployment of the same rules content. A
 * genuinely different, future change that reopens or alters this same
 * `joinCodes` create trust boundary would need its own new cutoff at
 * that later deploy's own real timestamp — not a reason to touch this
 * one preemptively.
 */
export const JOIN_CODE_TRUST_CUTOFF = Timestamp.fromMillis(1798724412448);
