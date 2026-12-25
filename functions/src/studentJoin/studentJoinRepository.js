/**
 * functions/src/studentJoin/studentJoinRepository.js
 *
 * Admin-SDK-only data access for the Student Join flow. Two trusted
 * server operations, mirroring this repo's own established split
 * between a thin repository (pure Firestore access) and the endpoint
 * handlers that validate/rate-limit around it (see
 * functions/src/deviceSignIn/deviceSignInRepository.js,
 * functions/src/learnerVerification/verifyLearnerConnection.js):
 *
 *   1. resolveStudentJoinCode() — `studentJoinCodes/{code}` -> classroomId,
 *      then the classroom's own current roster names. Never returns the
 *      classroom document itself, and never any of its secret fields
 *      (classroomJoinCode/classroomStudentJoinCode/deviceResetPin/
 *      visitorAccessCode) — this is the entire point of moving the
 *      fresh-join read behind a Cloud Function instead of a direct
 *      client `get` (see firestore.rules' own comment on the classrooms
 *      `get` rule for why a direct read could never be made safe for an
 *      unauthenticated caller).
 *
 *   2. confirmJoin() — re-verifies the caller's claimed studentId
 *      against the classroom's own LIVE roster (never trusts the
 *      roster-name read from step 1 as still being current — a teacher
 *      could have edited the roster in between) inside one Firestore
 *      transaction, then creates `studentSessionLinks/{uid}` (the real
 *      access-control fact the new `get` rule checks — see
 *      firestore.rules) and flips that exact student's own
 *      `hasJoinedPortal` flag to true, bundled into the SAME
 *      transaction. This is also the fix for the long-standing
 *      `markStudentJoinedPortal()` write gap (see
 *      services/workspaceService.js's own doc comment on that function,
 *      and firestore.rules' own former "NOT YET SUPPORTED" comment,
 *      now resolved) — there is no longer any client write path for
 *      this field at all; it is only ever set here, by the one trusted
 *      server process that already independently re-verified this
 *      exact student/classroom pairing in this same transaction.
 *
 * Idempotent and replay-safe: calling confirmJoin() again for a uid
 * that already has a session link for the SAME studentId is a safe
 * no-op (the device simply re-confirms what it already proved once —
 * e.g. a page reload between step 1 and step 2, or a retried request
 * after a flaky network response the client never saw the success for).
 * Calling it again for the SAME uid but a DIFFERENT studentId is
 * rejected — a single device identity can never be reassigned to a
 * different roster student after its first successful link, mirroring
 * the exact "an already-ACTIVE relationship can never be silently
 * overwritten" invariant verifyStudentCode() already enforces for the
 * Learner Identity Bridge (see
 * functions/src/learnerVerification/verifyLearnerConnection.js).
 */

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'invalid_or_expired' });

function allStudentsWithTeamName(classroom) {
  return (classroom.teams || []).flatMap((team) =>
    (team.students || []).map((student) => ({ student, teamName: team.isUngrouped ? null : team.name }))
  );
}

/**
 * Resolves a student join code to `{ classroomId, rosterNames }`, or
 * null if the code doesn't exist, doesn't resolve to a real classroom
 * any more, or that classroom has no students at all. `rosterNames`
 * includes `teamName` alongside each entry specifically so a client can
 * disambiguate two students who happen to share the same display name
 * (the real selector is always `studentId`, never the name alone — see
 * confirmJoin() below, which never trusts a name at all).
 */
export async function resolveStudentJoinCode(adminDb, code) {
  const codeSnap = await adminDb.collection('studentJoinCodes').doc(code).get();
  if (!codeSnap.exists) return null;

  const { classroomId } = codeSnap.data();
  if (!classroomId) return null;

  const classroomSnap = await adminDb.collection('classrooms').doc(classroomId).get();
  if (!classroomSnap.exists) return null;

  const classroom = classroomSnap.data();
  const rosterNames = allStudentsWithTeamName(classroom).map(({ student, teamName }) => ({
    studentId: student.id,
    studentName: student.name,
    teamName,
  }));

  return { classroomId, rosterNames };
}

/**
 * @returns {Promise<
 *   {ok: true, classroomId: string, studentId: string} |
 *   {ok: false, error: 'invalid_or_expired'}
 * >}
 */
export async function confirmJoin(adminDb, { classroomId, studentId, uid, nowIso }) {
  const classroomRef = adminDb.collection('classrooms').doc(classroomId);
  const sessionLinkRef = classroomRef.collection('studentSessionLinks').doc(uid);

  return adminDb.runTransaction(async (tx) => {
    const [classroomSnap, sessionLinkSnap] = await Promise.all([tx.get(classroomRef), tx.get(sessionLinkRef)]);

    if (!classroomSnap.exists) return GENERIC_FAILURE;
    const classroom = classroomSnap.data();

    // Replay: this exact device already has a real session link. Safe,
    // idempotent no-op if it's for the SAME student; rejected (never
    // silently reassigned) if the caller now claims a DIFFERENT one —
    // see this file's own header comment.
    if (sessionLinkSnap.exists) {
      const existing = sessionLinkSnap.data();
      if (existing.studentId === studentId) {
        return { ok: true, classroomId, studentId };
      }
      return GENERIC_FAILURE;
    }

    const teams = classroom.teams || [];
    let matchedStudent = null;
    const updatedTeams = teams.map((team) => ({
      ...team,
      students: (team.students || []).map((student) => {
        if (student.id === studentId) {
          matchedStudent = student;
          return { ...student, hasJoinedPortal: true };
        }
        return student;
      }),
    }));

    if (!matchedStudent) return GENERIC_FAILURE;

    tx.set(sessionLinkRef, { studentId, createdAt: nowIso });

    // A narrow, additive-only field update (`teams` only) — never a
    // full-document overwrite — so this write can never disturb any
    // other field on the classroom document, including the four secret
    // fields currently being migrated to the `secrets` subcollection
    // (see docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md).
    // Skipped entirely if the flag is already true (idempotent, avoids
    // a no-op write on every re-confirm of an otherwise-fresh link —
    // though this branch is only reachable pre-link today, kept for
    // clarity and future reuse).
    if (!matchedStudent.hasJoinedPortal) {
      tx.update(classroomRef, { teams: updatedTeams });
    }

    return { ok: true, classroomId, studentId };
  });
}

export { GENERIC_FAILURE };
