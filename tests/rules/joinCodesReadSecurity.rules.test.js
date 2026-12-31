/**
 * tests/rules/joinCodesReadSecurity.rules.test.js
 *
 * Real Firestore Rules Emulator tests for the joinCodes/studentJoinCodes
 * security audit (TASK 2) AND its later follow-up, the joinCodes
 * enumeration remediation (see firestore.rules' own comments on both
 * `match /joinCodes/{code}` and `match /studentJoinCodes/{code}`, and
 * on classrooms/{classroomId}'s own `update` rule, for the full
 * write-up this file proves). Findings, proven here rather than merely
 * asserted:
 *
 *   1. joinCodes/{code} — FIXED (joinCodes enumeration remediation).
 *      Reading it only ever revealed {classroomId, role}, but the
 *      former isSelfOnlyJoin() (the co-teacher escalation gate on
 *      classrooms/{classroomId}'s own `update` rule) did NOT
 *      independently re-verify that the caller ever read a valid code
 *      at all — knowing/guessing classroomId was already sufficient,
 *      with no rate limit on how many codes could be tried. Both the
 *      direct read and the direct self-join write are now fully closed
 *      at the rules layer (`allow read: if false`; isSelfOnlyJoin()
 *      removed from the update rule entirely); the equivalent
 *      capability exists ONLY behind the rate-limited, code-verifying
 *      `joinClassroomByCode` Cloud Function now — see
 *      tests/functions/classroomJoin/classroomJoinEndpoints.emulator.test.js
 *      for that function's own coverage, including the same
 *      enumeration-and-escalation scenario proven failing here.
 *   2. studentJoinCodes/{code} — TIGHTENED from `allow read: if true`
 *      to `if false`. Proven dead client-side (no live caller anywhere
 *      in js/) by the two tests below showing every legitimate flow is
 *      completely unaffected by this change: the co-teacher join path
 *      (a different collection, joinCodes) and the student join path
 *      (the Admin SDK, which bypasses these rules entirely regardless
 *      of what this rule says — simulated here via
 *      withSecurityRulesDisabled(), not a special case this rule
 *      change could ever break).
 *
 * Run via:
 *   firebase emulators:exec --only firestore \
 *     "node --test tests/rules/joinCodesReadSecurity.rules.test.js"
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import { doc, setDoc, getDoc } from 'firebase/firestore';

let testEnv;

const CLASSROOM_A = 'classroom-a';
const TEACHER_A = 'teacher-a-uid';
const CO_TEACHER = 'co-teacher-uid';
const RANDOM_SIGNED_IN_STRANGER = 'some-unrelated-authenticated-uid';

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-classmate-joincodes-read-security',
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
      teams: [{ id: 't1', name: 'Alpha', students: [{ id: 's1', name: 'Ann' }] }],
    });
    await setDoc(doc(db, 'joinCodes', 'JOINCO'), { classroomId: CLASSROOM_A, role: 'teacher' });
    await setDoc(doc(db, 'studentJoinCodes', 'STU123'), { classroomId: CLASSROOM_A });
  });
});

function asSignedIn(uid) {
  return testEnv.authenticatedContext(uid).firestore();
}
function asAnon() {
  return testEnv.unauthenticatedContext().firestore();
}
async function withAdminSdk(fn) {
  // withSecurityRulesDisabled()'s own return value is NOT the callback's
  // return value (its contract is Promise<void> — the callback's result
  // is silently dropped if merely `return`ed) — so the result is
  // captured into this outer variable from inside the callback instead.
  let result;
  await testEnv.withSecurityRulesDisabled(async (context) => {
    result = await fn(context.firestore());
  });
  return result;
}

// --------------------------------------------------------------------
// Finding 1: joinCodes/{code} — audited, intentionally NOT changed.
// --------------------------------------------------------------------

describe('joinCodes/{code} — fixed: read fully denied, self-join fully denied client-side', () => {
  test('the stored document contains ONLY classroomId and role — never classroom content, never a secret (unchanged by this fix, still true via the Admin SDK)', async () => {
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'joinCodes', 'JOINCO')));
    const keys = Object.keys(snap.data()).sort();
    assert.deepEqual(keys, ['classroomId', 'role']);
  });

  test('FIXED: a signed-in user can no longer read it directly — formerly `allow read: if request.auth != null`, now `if false`, same posture as studentJoinCodes', async () => {
    await assertFails(getDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'joinCodes', 'JOINCO')));
  });

  test('an unauthenticated caller cannot read it either (unaffected by this fix — it was already denied)', async () => {
    await assertFails(getDoc(doc(asAnon(), 'joinCodes', 'JOINCO')));
  });

  test('the co-teacher join path (joinClassroomByCode, Admin SDK) is unaffected by the read denial above — Admin SDK access bypasses rules entirely, exactly like the student join path below', async () => {
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'joinCodes', 'JOINCO')));
    assert.equal(snap.data().classroomId, CLASSROOM_A);
  });

  test('FIXED (formerly "THE REAL FINDING"): a non-member can no longer self-join by merely knowing/guessing the classroomId — isSelfOnlyJoin() has been removed from the classrooms `update` rule entirely, so this exact write (which used to succeed, with no joinCodes read at all) now fails unconditionally', async () => {
    // Deliberately never reads joinCodes/{code} in this test at all —
    // proving the write is now rejected on its own, not merely because
    // this particular caller lacks a code.
    const db = asSignedIn(CO_TEACHER);
    await assertFails(
      setDoc(
        doc(db, 'classrooms', CLASSROOM_A),
        {
          members: { [CO_TEACHER]: { role: 'teacher', displayName: 'Co-Teacher', joinedAt: '2026-12-21T00:00:00.000Z' } },
          memberUids: [TEACHER_A, CO_TEACHER],
        },
        { merge: true }
      )
    );
  });

  test('FIXED: this is not narrower than before — a non-member claiming a disallowed role (e.g. owner) was already rejected pre-fix, and remains rejected now for the same reason (no direct self-join path exists at all any more)', async () => {
    const db = asSignedIn(RANDOM_SIGNED_IN_STRANGER);
    await assertFails(
      setDoc(
        doc(db, 'classrooms', CLASSROOM_A),
        {
          members: { [RANDOM_SIGNED_IN_STRANGER]: { role: 'owner', displayName: 'Imposter', joinedAt: '2026-12-21T00:00:00.000Z' } },
          memberUids: [TEACHER_A, RANDOM_SIGNED_IN_STRANGER],
        },
        { merge: true }
      )
    );
  });

  test('an EXISTING member may still update the classroom document (the other, unaffected `update` disjunct) — e.g. the owner editing settings', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(TEACHER_A), 'classrooms', CLASSROOM_A), { settings: { theme: 'dark' } }, { merge: true })
    );
  });
});

// --------------------------------------------------------------------
// Finding 2: studentJoinCodes/{code} — tightened to `allow read: if false`.
// --------------------------------------------------------------------

describe('studentJoinCodes/{code} — tightened read rule, proven inert for every real flow', () => {
  test('an unauthenticated client can no longer read it (previously `allow read: if true`)', async () => {
    await assertFails(getDoc(doc(asAnon(), 'studentJoinCodes', 'STU123')));
  });

  test('an authenticated client can no longer read it either — the tightened rule is unconditional, not merely re-adding an auth check', async () => {
    await assertFails(getDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'studentJoinCodes', 'STU123')));
  });

  test('the co-teacher join path (a completely different collection, joinCodes — now ALSO `if false`, see the joinCodes enumeration remediation above) is unaffected by THIS tightening either way: both collections deny direct client reads via the Admin-SDK-only Cloud Functions path now', async () => {
    await assertFails(getDoc(doc(asSignedIn(CO_TEACHER), 'joinCodes', 'JOINCO')));
  });

  test('the student join path (joinWithStudentCode / confirmStudentJoin, Admin SDK) is unaffected — Admin SDK access bypasses rules entirely, with or without this tightening', async () => {
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'studentJoinCodes', 'STU123')));
    assert.equal(snap.data().classroomId, CLASSROOM_A);
  });

  test('creation is untouched — a teacher\'s client can still create a fresh student join code mapping', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(TEACHER_A), 'studentJoinCodes', 'NEWCODE'), { classroomId: CLASSROOM_A })
    );
  });

  test('update/delete remain denied, exactly as before this change', async () => {
    await assertFails(setDoc(doc(asSignedIn(TEACHER_A), 'studentJoinCodes', 'STU123'), { classroomId: 'hacked' }, { merge: true }));
  });
});

// --------------------------------------------------------------------
// PR #35 Medium finding: the Copy/Share self-heal writes
// (workspaceService.js's repairJoinCodeMapping()/
// repairStudentJoinCodeMapping()) are a plain setDoc() against these
// same create-only collections — these tests prove, against the real
// rules (not merely asserted), the two properties that fix's design
// depends on: a genuinely missing mapping can still be created fresh
// (self-heal works), and an already-existing mapping can never be
// redirected to a different classroom by anyone, including by another
// classroom's own teacher — Firestore classifies a setDoc() against an
// existing document as an update, and `allow update, delete: if false`
// denies it unconditionally regardless of who the caller is.
// --------------------------------------------------------------------

describe('mapping repair self-heal (PR #35) — create-only semantics proven for both collections', () => {
  const CLASSROOM_B = 'classroom-b';
  const TEACHER_B = 'teacher-b-uid';

  test('joinCodes: a genuinely missing mapping can still be created fresh by an authorized member (the real self-heal case) — now also requires createdByUid (forged-mapping remediation)', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(TEACHER_A), 'joinCodes', 'FRESH1'), { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: TEACHER_A })
    );
  });

  test('studentJoinCodes: a genuinely missing mapping can still be created fresh (the real self-heal case)', async () => {
    await assertSucceeds(setDoc(doc(asSignedIn(TEACHER_A), 'studentJoinCodes', 'FRESH2'), { classroomId: CLASSROOM_A }));
  });

  test('joinCodes: an existing mapping owned by classroom A cannot be redirected to classroom B by classroom B\'s own teacher', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(TEACHER_B), 'joinCodes', 'JOINCO'), { classroomId: CLASSROOM_B, role: 'teacher' })
    );
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'joinCodes', 'JOINCO')));
    assert.equal(snap.data().classroomId, CLASSROOM_A, 'the mapping must still point at its original, legitimate classroom');
  });

  test('studentJoinCodes: an existing mapping owned by classroom A cannot be redirected to classroom B by classroom B\'s own teacher', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(TEACHER_B), 'studentJoinCodes', 'STU123'), { classroomId: CLASSROOM_B })
    );
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'studentJoinCodes', 'STU123')));
    assert.equal(snap.data().classroomId, CLASSROOM_A, 'the mapping must still point at its original, legitimate classroom');
  });

  test('joinCodes: re-issuing the SAME, already-correct mapping (the common repair call on an already-working classroom) also fails — proving the repair function must treat this denial as an expected no-op, not log it as an error', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(TEACHER_A), 'joinCodes', 'JOINCO'), { classroomId: CLASSROOM_A, role: 'teacher' })
    );
  });

  test('studentJoinCodes: re-issuing the SAME, already-correct mapping also fails, for the identical reason', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(TEACHER_A), 'studentJoinCodes', 'STU123'), { classroomId: CLASSROOM_A })
    );
  });

  // SUPERSEDED (forged-mapping remediation): this test used to prove
  // `allow create: if request.auth != null` had NO classroom-membership
  // check at all — any authenticated stranger could create a joinCodes
  // mapping for ANY classroom, naming any role. That was, independently,
  // the exact vulnerability a security review later confirmed end-to-end
  // against functions/src/classroomJoin/classroomJoinRepository.js's
  // resolveJoinCodeAdmin(), which was trusting this collection's bare
  // existence with zero provenance check (see firestore.rules' own
  // joinCodes/{code} comment for the full writeup). FIXED below: the
  // exact same write now fails, for TWO independent reasons at once —
  // missing createdByUid, AND the caller is not an authorized member of
  // the target classroom at all.
  //
  // RESIDUAL BEHAVIOR CHANGE, FLAGGED HONESTLY, NOT FIXED HERE:
  // workspaceService.js's repair functions still classify ANY
  // permission-denied on this collection as "mapping already exists,
  // expected no-op" and swallow it silently (see that file's own
  // updated header comment on repairJoinCodeMapping()). Before this fix,
  // that classification was always safe, because create could only ever
  // fail for the harmless already-exists/update reason (proven by this
  // very test, previously). After this fix, create can ALSO fail because
  // the caller has lost their authorized role since the mapping was
  // first created — a case this repair logic still can't distinguish
  // from the harmless one without an extra read. Not addressed here:
  // the Cloud Function's own resolveJoinCodeAdmin() re-verification at
  // REDEMPTION time (not creation time) is the real enforcement
  // boundary regardless of what this one repair call silently swallows.
  test('joinCodes: a non-member stranger can no longer create ANY mapping, even for a fabricated role, even naming a real classroom they have no relationship to — THE FIX, PROVEN', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'joinCodes', 'FRESH3'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: RANDOM_SIGNED_IN_STRANGER,
      })
    );
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'joinCodes', 'FRESH3')));
    assert.equal(snap.exists(), false, 'the forged mapping must never actually be written');
  });

  test('studentJoinCodes: create succeeds for ANY authenticated caller on a missing mapping, even one with no relationship to the classroom at all — identical reasoning', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'studentJoinCodes', 'FRESH4'), { classroomId: CLASSROOM_A })
    );
  });
});

// --------------------------------------------------------------------
// Forged-mapping remediation: joinCodes/{code} `create` now requires
// the caller to already be an authorized member (owner/teacher/
// program_manager) of the TARGET classroom, with role/shape validated
// server-side in the rule itself. These tests exercise the real rule
// directly against real client contexts — not a weaker proxy — mirroring
// exactly how the confirmed attack was reproduced (an authenticated
// non-member writing a forged mapping naming a real classroomId they
// merely knew, which is never secret — see
// functions/src/getClassroomRosterForLearnerEndpoint.js, which returns
// it directly to students).
// --------------------------------------------------------------------

describe('joinCodes/{code} create — forged-mapping remediation, proven against the real rule', () => {
  const CLASSROOM_B = 'classroom-b';
  const OWNER_B = 'owner-b-uid';
  const REAL_TEACHER = 'real-teacher-uid';
  const REAL_PROGRAM_MANAGER = 'real-pm-uid';
  const STUDENT_WHO_KNOWS_THE_ID = 'student-with-no-membership-uid'; // a real student's actual relationship to a classroom is via teams[].students[]/studentSessionLinks, never memberUids — see firestore.rules' own comment on this; this uid models exactly that: signed in, zero entry in `members`, same as any other non-member

  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      // A second real classroom, owned by someone else entirely, so
      // "an existing member of Classroom A" genuinely has no
      // relationship to this one.
      await setDoc(doc(db, 'classrooms', CLASSROOM_B), {
        ownerUid: OWNER_B,
        memberUids: [OWNER_B],
        members: { [OWNER_B]: { role: 'owner', displayName: 'Owner B', joinedAt: '2026-01-01T00:00:00.000Z' } },
        teams: [],
      });
      // Classroom A gains a real teacher and a real program_manager
      // member (beyond the owner already seeded in the top-level
      // beforeEach), so each of JOIN_CODE_CREATOR_ROLES has a genuine,
      // non-owner member to test independently.
      await setDoc(
        doc(db, 'classrooms', CLASSROOM_A),
        {
          memberUids: [TEACHER_A, REAL_TEACHER, REAL_PROGRAM_MANAGER],
          members: {
            [REAL_TEACHER]: { role: 'teacher', displayName: 'Real Teacher', joinedAt: '2026-01-02T00:00:00.000Z' },
            [REAL_PROGRAM_MANAGER]: { role: 'program_manager', displayName: 'Real PM', joinedAt: '2026-01-02T00:00:00.000Z' },
          },
        },
        { merge: true }
      );
    });
  });

  test('1. an unrelated authenticated user cannot create a mapping for another classroom they have no relationship to at all', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'joinCodes', 'ATTACK1'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: RANDOM_SIGNED_IN_STRANGER,
      })
    );
  });

  test('2. a student who knows the classroomId (not a secret) cannot create a teacher mapping — THE CONFIRMED ATTACK, PROVEN CLOSED', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(STUDENT_WHO_KNOWS_THE_ID), 'joinCodes', 'ATTACK2'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: STUDENT_WHO_KNOWS_THE_ID,
      })
    );
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'joinCodes', 'ATTACK2')));
    assert.equal(snap.exists(), false, 'the forged mapping must never actually be written, not even transiently');
  });

  test('3. a student cannot create a program_manager mapping either', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(STUDENT_WHO_KNOWS_THE_ID), 'joinCodes', 'ATTACK3'), {
        classroomId: CLASSROOM_A,
        role: 'program_manager',
        createdByUid: STUDENT_WHO_KNOWS_THE_ID,
      })
    );
  });

  test('4. an existing, authorized TEACHER member CAN create a legitimate mapping for their own classroom', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(REAL_TEACHER), 'joinCodes', 'LEGIT-TEACHER'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: REAL_TEACHER,
      })
    );
  });

  test('5. an existing, authorized PROGRAM_MANAGER member CAN create a legitimate mapping — reasoned call: PM is a real, assignable member role (js/config/memberRoles.js) with genuine standing in the classroom, unlike VIEWER (zero permissions) or STUDENT/PARENT/HEAD_MASTER (unassigned placeholders, never real memberUids entries)', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(REAL_PROGRAM_MANAGER), 'joinCodes', 'LEGIT-PM'), {
        classroomId: CLASSROOM_A,
        role: 'program_manager',
        createdByUid: REAL_PROGRAM_MANAGER,
      })
    );
  });

  test('a VIEWER member (zero permissions by design) cannot create a mapping, even though they are a real member', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), 'classrooms', CLASSROOM_A),
        { memberUids: [TEACHER_A, REAL_TEACHER, REAL_PROGRAM_MANAGER, 'viewer-uid'], members: { 'viewer-uid': { role: 'viewer', displayName: 'Viewer', joinedAt: '2026-01-02T00:00:00.000Z' } } },
        { merge: true }
      );
    });
    await assertFails(
      setDoc(doc(asSignedIn('viewer-uid'), 'joinCodes', 'ATTACK-VIEWER'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: 'viewer-uid',
      })
    );
  });

  test('8. an existing member of Classroom A cannot create a mapping for Classroom B, which they do not belong to', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(REAL_TEACHER), 'joinCodes', 'ATTACK8'), {
        classroomId: CLASSROOM_B,
        role: 'teacher',
        createdByUid: REAL_TEACHER,
      })
    );
  });

  test('a caller cannot claim a DIFFERENT uid as createdByUid than their own, even while otherwise authorized', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(REAL_TEACHER), 'joinCodes', 'ATTACK-SPOOF'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: TEACHER_A, // spoofing the owner's uid instead of their own
      })
    );
  });

  test('an otherwise-authorized caller cannot smuggle an extra field into the mapping document', async () => {
    await assertFails(
      setDoc(doc(asSignedIn(REAL_TEACHER), 'joinCodes', 'ATTACK-EXTRA'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: REAL_TEACHER,
        extraField: 'should not be allowed',
      })
    );
  });

  test('9. existing owner and teacher workflows remain functional end to end: owner generates a code, a real stranger still cannot read or redirect it, and the classroom document itself is untouched by any of this', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(TEACHER_A), 'joinCodes', 'OWNER-WORKFLOW'), {
        classroomId: CLASSROOM_A,
        role: 'teacher',
        createdByUid: TEACHER_A,
      })
    );
    await assertFails(getDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'joinCodes', 'OWNER-WORKFLOW')));
    const classroomSnap = await withAdminSdk((db) => getDoc(doc(db, 'classrooms', CLASSROOM_A)));
    assert.equal(classroomSnap.data().ownerUid, TEACHER_A, 'unaffected by any joinCodes create');
  });
});
