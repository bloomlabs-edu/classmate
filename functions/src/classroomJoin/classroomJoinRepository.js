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
 *      merge/arrayUnion semantics) so moving this server-side changes
 *      WHO performs the write, not WHAT it writes. Uses the Admin SDK,
 *      which is not subject to firestore.rules at all — this is
 *      intentional and is the whole point: firestore.rules' own
 *      isSelfOnlyJoin() has been removed from the classrooms `update`
 *      rule (see that file), so a raw client `update()` can no longer
 *      grant this at all; only this trusted, rate-limited, code-
 *      verifying server path can.
 */
import { FieldValue } from 'firebase-admin/firestore';

/** @returns {Promise<{classroomId: string, role: string} | null>} */
export async function resolveJoinCodeAdmin(adminDb, code) {
  const snap = await adminDb.collection('joinCodes').doc(code).get();
  if (!snap.exists) return null;

  const { classroomId, role } = snap.data();
  if (!classroomId) return null;

  const classroomSnap = await adminDb.collection('classrooms').doc(classroomId).get();
  if (!classroomSnap.exists) return null;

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
 * addSelfAsMember() already wrote client-side, same merge/arrayUnion
 * semantics, just performed server-side via the Admin SDK now.
 */
export async function addSelfAsMemberAdmin(adminDb, classroomId, uid, memberInfo) {
  await adminDb
    .collection('classrooms')
    .doc(classroomId)
    .set(
      {
        members: { [uid]: memberInfo },
        memberUids: FieldValue.arrayUnion(uid),
      },
      { merge: true }
    );
  await adminDb.collection('users').doc(uid).collection('classroomRefs').doc(classroomId).set({
    role: memberInfo.role,
    joinedAt: memberInfo.joinedAt,
  });
}
