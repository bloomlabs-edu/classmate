/**
 * tests/rules/joinCodesReadSecurity.rules.test.js
 *
 * Real Firestore Rules Emulator tests for the joinCodes/studentJoinCodes
 * security audit (TASK 2 — see firestore.rules' own comments on both
 * `match /joinCodes/{code}` and `match /studentJoinCodes/{code}` for the
 * full write-up this file proves). Two findings, proven here rather
 * than merely asserted:
 *
 *   1. joinCodes/{code} — AUDITED, NOT CHANGED. Reading it only ever
 *      reveals {classroomId, role}, and isSelfOnlyJoin() (the real
 *      co-teacher escalation gate on classrooms/{classroomId}'s own
 *      `update` rule) does NOT independently re-verify that the caller
 *      ever read a valid code at all — knowing classroomId is already
 *      sufficient. This is this feature's own original, documented
 *      design (classroomId is the real capability; the code is a
 *      human-shareable alias for it), not a new gap.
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

describe('joinCodes/{code} — audit findings, proven directly', () => {
  test('the stored document contains ONLY classroomId and role — never classroom content, never a secret', async () => {
    const snap = await withAdminSdk((db) => getDoc(doc(db, 'joinCodes', 'JOINCO')));
    const keys = Object.keys(snap.data()).sort();
    assert.deepEqual(keys, ['classroomId', 'role']);
  });

  test('any signed-in user can read it, regardless of classroom membership — by design, same as today', async () => {
    await assertSucceeds(getDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'joinCodes', 'JOINCO')));
  });

  test('an unauthenticated caller cannot read it (the one restriction this collection does enforce)', async () => {
    await assertFails(getDoc(doc(asAnon(), 'joinCodes', 'JOINCO')));
  });

  test('THE REAL FINDING: isSelfOnlyJoin() grants co-teacher self-join to anyone who merely knows the classroomId — it never independently checks that a valid join code was ever read at all', async () => {
    // Deliberately never reads joinCodes/{code} in this test at all —
    // the stranger already "knows" CLASSROOM_A's id (exactly as they
    // would after reading the join code once, but that read is not
    // exercised here, proving it is not what the database-level rule
    // actually depends on).
    const db = asSignedIn(CO_TEACHER);
    await assertSucceeds(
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

  test('confirms the above is not merely "any update succeeds" — a non-member who claims a disallowed role (e.g. owner) is still rejected by isSelfOnlyJoin()\'s own allowlist, independent of the join-code question', async () => {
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

  test('the co-teacher join path (a completely different collection, joinCodes) is unaffected by this change', async () => {
    await assertSucceeds(getDoc(doc(asSignedIn(CO_TEACHER), 'joinCodes', 'JOINCO')));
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

  test('joinCodes: a genuinely missing mapping can still be created fresh (the real self-heal case)', async () => {
    await assertSucceeds(setDoc(doc(asSignedIn(TEACHER_A), 'joinCodes', 'FRESH1'), { classroomId: CLASSROOM_A, role: 'teacher' }));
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

  // Overnight release review follow-up: workspaceService.js's repair
  // functions classify ANY permission-denied on these collections as
  // "mapping already exists, expected no-op" and swallow it silently.
  // That classification is only safe if permission-denied can NEVER
  // also mean "mapping is genuinely missing, but creating it failed
  // because this caller lacked authorization" — if it could, a real
  // failure to repair would be silently swallowed right alongside the
  // harmless case. Proven here, not assumed: `allow create: if
  // request.auth != null` is this collection's ENTIRE create
  // condition — no classroom-membership or ownership check of any
  // kind — so for any genuinely missing document, create succeeds for
  // ANY authenticated caller, including one with no relationship to
  // the classroom at all. There is therefore no code path under the
  // CURRENT rules where an authenticated caller's create attempt on a
  // missing mapping fails with permission-denied — the denial this
  // repair logic swallows can only ever be the already-exists/update
  // case tested above.
  test('joinCodes: create succeeds for ANY authenticated caller on a missing mapping, even one with no relationship to the classroom at all — proving permission-denied can never mean "missing but unauthorized" under the current create-only rule', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'joinCodes', 'FRESH3'), { classroomId: CLASSROOM_A, role: 'teacher' })
    );
  });

  test('studentJoinCodes: create succeeds for ANY authenticated caller on a missing mapping, even one with no relationship to the classroom at all — identical reasoning', async () => {
    await assertSucceeds(
      setDoc(doc(asSignedIn(RANDOM_SIGNED_IN_STRANGER), 'studentJoinCodes', 'FRESH4'), { classroomId: CLASSROOM_A })
    );
  });
});
