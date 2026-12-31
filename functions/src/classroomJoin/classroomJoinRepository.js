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
import { JOIN_CODE_CREATOR_ROLES } from './config.js';

/**
 * @returns {Promise<{classroomId: string, role: string} | null>} null
 * covers every invalid case uniformly (anti-oracle, matching this
 * flow's own endpoint-level convention) — missing code, missing
 * classroom, AND a creator who is no longer an authorized member are
 * all indistinguishable from "no such code" to the caller.
 */
export async function resolveJoinCodeAdmin(adminDb, code) {
  const snap = await adminDb.collection('joinCodes').doc(code).get();
  if (!snap.exists) return null;

  const data = snap.data();
  const { classroomId, role } = data;
  if (!classroomId) return null;

  const classroomSnap = await adminDb.collection('classrooms').doc(classroomId).get();
  if (!classroomSnap.exists) return null;

  const members = classroomSnap.data().members || {};

  // BACKWARD COMPATIBILITY, REASONED THROUGH EXPLICITLY (not merely
  // assumed safe): `createdByUid` did not exist before the forged-
  // mapping remediation, so a mapping created before this fix deployed
  // has no value to re-verify here at all. Two populations exist:
  //   (a) legitimate mappings created through the real "Generate
  //       Classroom ID"/"Copy Code" UI by a real authorized member —
  //       the overwhelming, expected case for all existing production
  //       data, since forging one required deliberately bypassing the
  //       UI with a raw Firestore write even before this fix (the old
  //       create rule was ALSO never membership-checked — this
  //       specific escalation path predates this Cloud Function
  //       entirely, see firestore.rules' own comment).
  //   (b) a hypothetical already-forged mapping, if this exact gap was
  //       ever actually exploited in production before this fix
  //       shipped — something no code-level check can retroactively
  //       detect or disprove; only a one-time manual Firestore data
  //       audit by the project owner could rule this out, which is an
  //       IAM/data-access action outside this fix's scope.
  // GRANDFATHERED, not silently invalidated: a legacy mapping (no
  // createdByUid) is trusted exactly as much as it always was — by the
  // rules-layer create check alone, which is now itself the much
  // stronger, membership-verified gate going forward for every NEW
  // mapping. This does not retroactively validate (a) vs (b) above —
  // documented here plainly rather than overclaiming a guarantee this
  // function cannot actually make.
  //
  // EDGE CASE FIX (found by independent security review of the fix
  // above): this MUST be an existence check on the field key itself
  // (`'createdByUid' in data`), never a truthiness check on its value
  // (`if (createdByUid)`). A truthiness check treats a FORGED mapping
  // containing `createdByUid: ""` or `createdByUid: null` as if the
  // field were genuinely absent — both are falsy — silently granting
  // it the legacy-trust path and defeating the whole point of this
  // re-verification. A present-but-invalid value (empty string, null,
  // a number, any non-string) must be rejected outright, NEVER treated
  // as "absent" — only a field that is truly missing from the document
  // may take the legacy path.
  if (Object.prototype.hasOwnProperty.call(data, 'createdByUid')) {
    const creatorUid = data.createdByUid;
    if (typeof creatorUid !== 'string' || creatorUid.length === 0) return null;
    const creatorRole = members[creatorUid]?.role;
    if (!JOIN_CODE_CREATOR_ROLES.includes(creatorRole)) return null;
  }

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
