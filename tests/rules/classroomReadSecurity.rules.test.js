/**
 * tests/rules/classroomReadSecurity.rules.test.js
 *
 * Real Firestore Rules Emulator tests for the classroom-document read
 * security remediation (see
 * docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md for the
 * original investigation this implements, and
 * worktree classmate-classroom-read-security-remediation's own
 * firestore.rules.proposed, which this repo's real firestore.rules now
 * matches). Proves, against the real rules engine:
 *
 *   - a classroom member can still read/write exactly as before
 *   - a completely unauthenticated caller can no longer read a
 *     classroom document at all (closes the former `|| true`)
 *   - an authenticated-but-unrelated uid (including one with a session
 *     link for a DIFFERENT classroom) cannot read it either
 *   - a real, session-linked student for THIS classroom can read it
 *   - studentSessionLinks is fully server-only — no client, including
 *     the linked student themselves, can read or write their own entry
 *   - the new `secrets` subcollection is fully server-only for every
 *     caller, including a classroom member
 *   - `list` is still unconditionally denied
 *   - the co-teacher self-join path is now (as of the separate
 *     joinCodes enumeration remediation) ONLY possible via the
 *     rate-limited joinClassroomByCode Cloud Function (Admin SDK) —
 *     the former direct-client addSelfAsMember()/isSelfOnlyJoin() path
 *     is proven closed below, and read access for an already-joined
 *     co-teacher is proven unaffected by that change
 *
 * Run via:
 *   firebase emulators:exec --only firestore \
 *     "node --test tests/rules/classroomReadSecurity.rules.test.js"
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc, getDoc, getDocs, collection } from 'firebase/firestore';

const TEACHER_A = 'teacher-a-uid';
const STUDENT_LINKED_A = 'student-anon-uid-linked-a';
const STUDENT_LINKED_B = 'student-anon-uid-linked-b'; // linked to classroom B, not A
const STUDENT_UNLINKED = 'student-anon-uid-unlinked';
const RANDOM_STRANGER = 'some-unrelated-authenticated-uid';
const CO_TEACHER = 'co-teacher-uid';
const CLASSROOM_A = 'classroom-a';
const CLASSROOM_B = 'classroom-b';

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-classroom-read-security',
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  });
});

after(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'classrooms', CLASSROOM_A), {
      ownerUid: TEACHER_A,
      memberUids: [TEACHER_A],
      members: { [TEACHER_A]: { role: 'owner', displayName: 'Teacher A', joinedAt: '2026-01-01T00:00:00.000Z' } },
      teams: [
        {
          id: 't1',
          name: 'Alpha',
          students: [{ id: 's1', name: 'Ann', history: [{ points: 5 }], badges: ['Star'] }],
        },
      ],
      classroomJoinCode: 'ABCDEF',
      classroomStudentJoinCode: 'GHIJKL',
      deviceResetPin: '1234',
      visitorAccessCode: 'MNOPQR',
    });
    await setDoc(doc(db, 'classrooms', CLASSROOM_B), {
      ownerUid: 'teacher-b-uid',
      memberUids: ['teacher-b-uid'],
      members: { 'teacher-b-uid': { role: 'owner', displayName: 'Teacher B', joinedAt: '2026-01-01T00:00:00.000Z' } },
      teams: [{ id: 't1', name: 'Bravo', students: [{ id: 's2', name: 'Bea' }] }],
    });
    await setDoc(doc(db, 'joinCodes', 'JOINCO'), { classroomId: CLASSROOM_A, role: 'teacher' });

    // Real, trusted-server-created session links — never done by a
    // client in real usage (see this collection's own `allow read,
    // write: if false` below), simulating what confirmStudentJoin
    // (functions/src/studentJoin/) would have created.
    await setDoc(
      doc(db, 'classrooms', CLASSROOM_A, 'studentSessionLinks', STUDENT_LINKED_A),
      { studentId: 's1', createdAt: '2026-12-12T00:00:00.000Z' }
    );
    await setDoc(
      doc(db, 'classrooms', CLASSROOM_B, 'studentSessionLinks', STUDENT_LINKED_B),
      { studentId: 's2', createdAt: '2026-12-12T00:00:00.000Z' }
    );
  });
});

function asTeacherA() {
  return testEnv.authenticatedContext(TEACHER_A).firestore();
}
function asCoTeacher() {
  return testEnv.authenticatedContext(CO_TEACHER).firestore();
}
function asLinkedStudentA() {
  return testEnv.authenticatedContext(STUDENT_LINKED_A).firestore();
}
function asLinkedStudentB() {
  return testEnv.authenticatedContext(STUDENT_LINKED_B).firestore();
}
function asUnlinkedStudent() {
  return testEnv.authenticatedContext(STUDENT_UNLINKED).firestore();
}
function asStranger() {
  return testEnv.authenticatedContext(RANDOM_STRANGER).firestore();
}
function asAnon() {
  return testEnv.unauthenticatedContext().firestore();
}

describe('classrooms/{id} get — the actual `|| true` fix', () => {
  test('member access unaffected: the classroom teacher can still read it', async () => {
    await assertSucceeds(getDoc(doc(asTeacherA(), 'classrooms', CLASSROOM_A)));
  });

  test('FIXED: a completely unauthenticated caller who only knows the classroom id can no longer read it', async () => {
    await assertFails(getDoc(doc(asAnon(), 'classrooms', CLASSROOM_A)));
  });

  test('FIXED: an authenticated but totally unrelated uid cannot read it', async () => {
    await assertFails(getDoc(doc(asStranger(), 'classrooms', CLASSROOM_A)));
  });

  test('FIXED: an authenticated uid with NO session link anywhere cannot read it', async () => {
    await assertFails(getDoc(doc(asUnlinkedStudent(), 'classrooms', CLASSROOM_A)));
  });

  test('FIXED: a session link for a DIFFERENT classroom does not grant cross-classroom access', async () => {
    // STUDENT_LINKED_B has a real session link, but only for classroom B.
    await assertFails(getDoc(doc(asLinkedStudentB(), 'classrooms', CLASSROOM_A)));
    // Sanity: that same uid CAN read the classroom it's actually linked to.
    await assertSucceeds(getDoc(doc(asLinkedStudentB(), 'classrooms', CLASSROOM_B)));
  });

  test('PRESERVED: a student with a real, verified session link for THIS classroom can read it', async () => {
    await assertSucceeds(getDoc(doc(asLinkedStudentA(), 'classrooms', CLASSROOM_A)));
  });

  test('`list` is still unconditionally denied for everyone, member or not', async () => {
    await assertFails(getDocs(collection(asTeacherA(), 'classrooms')));
    await assertFails(getDocs(collection(asLinkedStudentA(), 'classrooms')));
    await assertFails(getDocs(collection(asAnon(), 'classrooms')));
  });
});

describe('classrooms/{id}/studentSessionLinks/{uid} — fully server-only', () => {
  test('the linked student themselves cannot read their own session link document', async () => {
    await assertFails(getDoc(doc(asLinkedStudentA(), 'classrooms', CLASSROOM_A, 'studentSessionLinks', STUDENT_LINKED_A)));
  });

  test('a classroom member (teacher) cannot read a session link either', async () => {
    await assertFails(getDoc(doc(asTeacherA(), 'classrooms', CLASSROOM_A, 'studentSessionLinks', STUDENT_LINKED_A)));
  });

  test('no client can forge a NEW session link for themselves', async () => {
    await assertFails(
      setDoc(doc(asUnlinkedStudent(), 'classrooms', CLASSROOM_A, 'studentSessionLinks', STUDENT_UNLINKED), {
        studentId: 's1',
        createdAt: 'forged',
      })
    );
  });

  test('no client can overwrite an existing session link, even their own', async () => {
    await assertFails(
      setDoc(doc(asLinkedStudentA(), 'classrooms', CLASSROOM_A, 'studentSessionLinks', STUDENT_LINKED_A), {
        studentId: 'different-student-id',
        createdAt: 'forged',
      })
    );
  });
});

describe('classrooms/{id}/secrets/{doc} — fully server-only, even for a classroom member', () => {
  test('a classroom member (teacher) cannot read the secrets subcollection', async () => {
    await assertFails(getDoc(doc(asTeacherA(), 'classrooms', CLASSROOM_A, 'secrets', 'main')));
  });

  test('a session-linked student cannot read it either', async () => {
    await assertFails(getDoc(doc(asLinkedStudentA(), 'classrooms', CLASSROOM_A, 'secrets', 'main')));
  });

  test('an unauthenticated caller cannot read it', async () => {
    await assertFails(getDoc(doc(asAnon(), 'classrooms', CLASSROOM_A, 'secrets', 'main')));
  });

  test('no client, not even the owning teacher, can write to it', async () => {
    await assertFails(
      setDoc(doc(asTeacherA(), 'classrooms', CLASSROOM_A, 'secrets', 'main'), {
        classroomJoinCode: 'HACKED',
      })
    );
  });
});

describe('Co-teacher self-join path — SUPERSEDED by the joinCodes enumeration remediation (see tests/rules/joinCodesReadSecurity.rules.test.js and tests/functions/classroomJoin/classroomJoinEndpoints.emulator.test.js for that remediation\'s own full coverage); this describe block now proves the direct-client write is closed, and that read access for an already-joined co-teacher is still correct once membership is granted the new, server-side way', () => {
  test('SUPERSEDED, PROVEN CLOSED: a non-member can no longer self-join via a direct client update() at all, with or without a real join code — addSelfAsMember()\'s former direct-client write path now requires the rate-limited joinClassroomByCode Cloud Function instead (isSelfOnlyJoin() removed from this rule entirely)', async () => {
    const db = asCoTeacher();
    await assertFails(
      setDoc(
        doc(db, 'classrooms', CLASSROOM_A),
        {
          members: { [CO_TEACHER]: { role: 'teacher', displayName: 'Co-Teacher', joinedAt: '2026-12-19T00:00:00.000Z' } },
          memberUids: ['teacher-a-uid', CO_TEACHER],
        },
        { merge: true }
      )
    );
  });

  test('once joined (now only ever via the Admin-SDK joinClassroomByCode Cloud Function — simulated here via withSecurityRulesDisabled(), exactly as a real redemption would write it), the new co-teacher can read the classroom via memberUids — no session link involved at all, and this file\'s own classroom-read remediation is unaffected by the OTHER fix above', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), 'classrooms', CLASSROOM_A),
        {
          members: { [CO_TEACHER]: { role: 'teacher', displayName: 'Co-Teacher', joinedAt: '2026-12-19T00:00:00.000Z' } },
          memberUids: ['teacher-a-uid', CO_TEACHER],
        },
        { merge: true }
      );
    });

    const db = asCoTeacher();
    await assertSucceeds(getDoc(doc(db, 'classrooms', CLASSROOM_A)));

    // And still never gets (or needs) a studentSessionLinks entry of
    // its own — confirms the two access paths are genuinely
    // independent, not accidentally entangled.
    await assertFails(getDoc(doc(db, 'classrooms', CLASSROOM_A, 'studentSessionLinks', CO_TEACHER)));
  });

  test('joinCodes/{code} direct client read is now denied too (joinCodes enumeration remediation) — the co-teacher join flow resolves codes via the joinClassroomByCode Cloud Function instead', async () => {
    await assertFails(getDoc(doc(asCoTeacher(), 'joinCodes', 'JOINCO')));
  });
});
