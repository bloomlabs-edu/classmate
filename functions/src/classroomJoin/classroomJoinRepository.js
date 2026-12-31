/**
 * functions/src/classroomJoin/classroomJoinRepository.js
 *
 * Admin-SDK-only data access for the co-teacher/program-manager "Join
 * a Classroom by Code" flow. Two trusted server operations, mirroring
 * this repo's own established split between a thin repository (pure
 * Firestore access) and the endpoint handler that validates/rate-
 * limits around it (see functions/src/studentJoin/studentJoinRepository.js).
 *
 *   1. resolveJoinCodeAdmin() — joinCodes/{code} -> {classroomId, role}.
 *      Same document shape js/repositories/firestoreClassroomRepository.js's
 *      own resolveJoinCode() used to read client-side; moved here
 *      because firestore.rules' joinCodes read rule is now `allow
 *      read: if false` (see that file's own comment on why a direct
 *      client read was never safe at this entropy).
 *
 *   2. addSelfAsMemberAdmin() — the actual membership write, mirroring
 *      js/repositories/firestoreClassroomRepository.js's own
 *      addSelfAsMember() write shape EXACTLY (same two documents, same
 *      batch-atomic semantics) so moving this server-side changes WHO
 *      performs the write, not WHAT it writes. Uses the Admin SDK,
 *      which is not subject to firestore.rules at all — this is
 *      intentional and is the whole point: firestore.rules' own
 *      isSelfOnlyJoin() has been removed from the classrooms `update`
 *      rule (see that file), so a raw client `update()` can no longer
 *      grant this at all; only this trusted, rate-limited, code-
 *      verifying server path can.
 *
 * FORGED-MAPPING REMEDIATION (found by independent security review,
 * confirmed by a real emulator attack test): resolveJoinCodeAdmin()
 * used to trust a joinCodes document's bare existence with zero
 * provenance check — a student or any authenticated non-member who
 * merely knew a classroomId (NOT a secret —
 * functions/src/getClassroomRosterForLearnerEndpoint.js returns it
 * directly to students) could write their own joinCodes/{forgedCode}
 * naming that classroomId and `role: 'teacher'`, then redeem it here
 * for persisted teacher membership. firestore.rules' own joinCodes
 * `create` rule now independently closes this at write time (see that
 * file's own comment) — but this function ALSO independently
 * re-verifies authorization at REDEMPTION time, not just relying on
 * the create-time check, specifically to close the gap where a
 * mapping's creator has since been removed as an authorized member
 * (e.g. a teacher who created a code, then was later removed from the
 * classroom) — the create-time rule alone can never catch that, since
 * it only ever runs once, at creation.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { JOIN_CODE_CREATOR_ROLES, JOIN_CODE_TRUST_CUTOFF } from './config.js';

/** Duck-typed on `.toMillis()` rather than `instanceof Timestamp` — real Firestore Timestamps (both `snap.createTime` and a production-configured JOIN_CODE_TRUST_CUTOFF) satisfy this, and so can a lightweight test double, without this module needing to import a specific Timestamp class just to validate one. Fails closed (false) for null/undefined/wrong type/NaN — never throws. */
function isValidTimestamp(value) {
  return value != null && typeof value.toMillis === 'function' && Number.isFinite(value.toMillis());
}

/**
 * @returns {Promise<{classroomId: string, role: string} | null>} null
 * covers every invalid case uniformly (anti-oracle, matching this
 * flow's own endpoint-level convention) — missing code, missing
 * classroom, a document older than the trust cutoff, AND a creator who
 * is no longer an authorized member are all indistinguishable from "no
 * such code" to the caller.
 *
 * @param {{trustCutoff?: import('firebase-admin/firestore').Timestamp | null}} [options]
 * `trustCutoff` is injectable (same `deps`-style convention this
 * codebase already uses elsewhere, e.g. `now` in
 * classroomJoinEndpoints.js's own handler) so emulator tests can set an
 * explicit, synthetic cutoff relative to a real Admin-SDK-seeded
 * document's own real `createTime` — wall-clock timing tricks are
 * neither needed nor reliable here. Defaults to the production
 * constant, config.js's own JOIN_CODE_TRUST_CUTOFF.
 */
export async function resolveJoinCodeAdmin(adminDb, code, { trustCutoff = JOIN_CODE_TRUST_CUTOFF } = {}) {
  const snap = await adminDb.collection('joinCodes').doc(code).get();
  if (!snap.exists) return null;

  // TRUST-CUTOFF REMEDIATION (found by independent, multi-round
  // security review): `createdByUid` re-verification below proves "the
  // document CLAIMS this uid created it" — but the OLD, now-retired
  // `joinCodes/{code}` create rule (`allow create: if request.auth !=
  // null`, see firestore.rules' own comment — replaced by the strict,
  // membership-checked rule as of the PR #37 rules deploy) used to let
  // ANY authenticated caller set `createdByUid` to ANY value they
  // liked, including a real teacher's own uid. A forger could have
  // spoofed a real member's uid and the role re-check below would have
  // wrongly trusted it. `createdByUid` only became cryptographically
  // meaningful for documents created AFTER the strict rule actually
  // went live — so this gates on Firestore's own SERVER-ASSIGNED
  // `createTime` (never a document field, never client-settable,
  // impossible to forge) FIRST, unconditionally, before ever looking
  // at `createdByUid` at all.
  //
  // FAIL CLOSED, deliberately strict: config.js's own
  // JOIN_CODE_TRUST_CUTOFF is now FINALIZED to the real production
  // deploy timestamp — see that constant's own comment for the exact
  // confirmed value and how it was established. Any caller still
  // passing an unset/null/invalid override (e.g. a misconfigured test)
  // fails closed here too — nothing is trusted without a genuinely
  // valid cutoff to compare against. Equally fails closed if
  // `createTime` itself is missing or not a valid Timestamp for any
  // reason (should be structurally impossible for a real Firestore
  // document, but never assumed).
  if (!isValidTimestamp(trustCutoff) || !isValidTimestamp(snap.createTime)) return null;

  // BOUNDARY DECISION: EXCLUSIVE. A document created in the exact same
  // instant as the cutoff is treated as PRE-cutoff (rejected) — "when
  // in doubt, reject" matches this function's fail-closed posture
  // throughout. A document must be STRICTLY AFTER the cutoff, not
  // merely at-or-after it, to be trusted.
  if (snap.createTime.toMillis() <= trustCutoff.toMillis()) return null;

  const data = snap.data();
  const { classroomId, role } = data;
  if (!classroomId) return null;

  const classroomSnap = await adminDb.collection('classrooms').doc(classroomId).get();
  if (!classroomSnap.exists) return null;

  const members = classroomSnap.data().members || {};

  // UNCONDITIONAL as of the trust-cutoff remediation — the former
  // field-absence "legacy trust" branch is REMOVED entirely. Every
  // document that survives the cutoff check above was necessarily
  // created under the NEW, strict create rule (which requires
  // `createdByUid`), so there is no longer any legitimate case where
  // `createdByUid` is genuinely absent AND the document is trustworthy
  // — an absent field past the cutoff is itself now a rejection
  // signal, not a grandfathering signal. (Genuinely pre-cutoff
  // documents, including legitimate ones predating this entire
  // feature, are already rejected above by the cutoff check alone,
  // regardless of what this field does or doesn't contain — see
  // config.js's own comment for why that one-time compatibility
  // question is a separate, out-of-scope data-audit concern, not
  // something this function can resolve.)
  //
  // Still an existence check on the field key, never a truthiness
  // check on its value (`'createdByUid' in data`, not `if
  // (createdByUid)`) — see this function's own prior fix for why: a
  // present-but-invalid value (empty string, null, a number, any
  // non-string) must be rejected outright, never mistaken for
  // "absent."
  if (!Object.prototype.hasOwnProperty.call(data, 'createdByUid')) return null;
  const creatorUid = data.createdByUid;
  if (typeof creatorUid !== 'string' || creatorUid.length === 0) return null;
  const creatorRole = members[creatorUid]?.role;
  if (!JOIN_CODE_CREATOR_ROLES.includes(creatorRole)) return null;

  // A code mapping created before Program Manager join codes existed
  // has no stored `role` at all — defaults to 'teacher', the only role
  // the co-teacher code has ever granted, matching
  // js/services/workspaceService.js's own joinClassroomByCode() default
  // exactly, so no pre-existing code's behavior changes.
  return { classroomId, role: role || 'teacher' };
}

/**
 * Narrow, additive-only write — the same two documents
 * js/repositories/firestoreClassroomRepository.js's own
 * addSelfAsMember() used to write client-side (sequentially, since
 * Firestore's client SDK offline queue made that safe-enough there).
 * Server-side, this is now a single Admin SDK WriteBatch — ATOMIC: a
 * partial failure (e.g. a transient error between the two writes)
 * leaves neither write committed, never just one, and retrying after
 * any such failure is always safe (both writes are idempotent — see
 * each test proving this directly).
 */
export async function addSelfAsMemberAdmin(adminDb, classroomId, uid, memberInfo) {
  const batch = adminDb.batch();
  batch.set(
    adminDb.collection('classrooms').doc(classroomId),
    {
      members: { [uid]: memberInfo },
      memberUids: FieldValue.arrayUnion(uid),
    },
    { merge: true }
  );
  batch.set(adminDb.collection('users').doc(uid).collection('classroomRefs').doc(classroomId), {
    role: memberInfo.role,
    joinedAt: memberInfo.joinedAt,
  });
  await batch.commit();
}
