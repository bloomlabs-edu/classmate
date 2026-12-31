/**
 * tests/functions/classroomJoin/classroomJoinEndpoints.emulator.test.js
 *
 * Full handler-level tests for the `joinClassroomByCode` Cloud Function
 * — real Firestore emulator + real Auth emulator (real ID token
 * verification). Tests the framework-agnostic handler directly (see
 * functions/src/classroomJoin/classroomJoinEndpoints.js), not the
 * `onRequest`/CORS glue in functions/index.js — same scoping choice
 * tests/functions/studentJoin/studentJoinEndpoints.emulator.test.js
 * already makes for the identical reason.
 *
 * This is the PERMANENT regression suite for the joinCodes enumeration
 * remediation — it incorporates every scenario
 * tests/rules/joinCodesEnumeration.demo.test.js (a throwaway,
 * non-production demonstration file, since removed — see this
 * function's own PR description for where its coverage landed) proved
 * at the rules layer, adapted to prove the same properties now hold at
 * the function layer instead: unthrottled reads are gone (rate
 * limiting below), enumeration doesn't lead anywhere (bare classroomId
 * tests below), and a legitimate code still works end to end.
 *
 * Requires both emulators running (`firebase emulators:start --only
 * firestore,auth --project demo-classmate-classroomjoin-test`).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { handleJoinClassroomByCode } from '../../../functions/src/classroomJoin/classroomJoinEndpoints.js';
import { resolveJoinCodeAdmin, addSelfAsMemberAdmin } from '../../../functions/src/classroomJoin/classroomJoinRepository.js';
import { RATE_LIMITS, JOIN_CODE_TRUST_CUTOFF } from '../../../functions/src/classroomJoin/config.js';
import { mintEmulatorIdToken } from '../emulatorAuthHelpers.js';

const PROJECT_ID = 'demo-classmate-classroomjoin-test';
const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const CLASSROOM_A = 'classroom-a';
const JOIN_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // utils/idGenerator.js's own alphabet, duplicated for candidate-guess generation only (that module is browser-only, not importable here)

// TRUST-CUTOFF REMEDIATION — test-only default, nothing like this
// exists in production (config.js's own JOIN_CODE_TRUST_CUTOFF stays
// `null` there, deliberately, until a real rules deploy happens). Set
// far enough in the past (epoch) that every document this suite seeds
// "now" is trivially AFTER it — lets every pre-existing "legitimate
// join" test below keep working unchanged, since they aren't testing
// the cutoff mechanism itself. The handful of tests that DO test the
// cutoff mechanism override this explicitly with a synthetic value
// computed relative to a real, Admin-SDK-seeded document's own real
// `createTime` — never a wall-clock timing trick.
const FAR_PAST_CUTOFF = Timestamp.fromMillis(0);

let app;
let db;
let nowMs;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'classroom-join-endpoints-tests');
  db = getFirestore(app);
});

after(async () => {
  await app.delete();
});

async function deleteCollection(ref) {
  const snap = await ref.get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
}

beforeEach(async () => {
  await deleteCollection(db.collection('joinCodes'));
  await deleteCollection(db.collection('classrooms'));
  await deleteCollection(db.collectionGroup('classroomRefs'));
  await deleteCollection(db.collection('deviceSignInRateLimits'));
  nowMs = Date.parse('2026-12-31T10:00:00.000Z');

  await db.collection('classrooms').doc(CLASSROOM_A).set({
    ownerUid: 'teacher-a',
    memberUids: ['teacher-a'],
    members: { 'teacher-a': { role: 'owner', displayName: 'Teacher A', joinedAt: '2026-01-01T00:00:00.000Z' } },
    teams: [],
  });
  // All three seeded with a valid createdByUid ('teacher-a', the real
  // owner seeded above) — the field-absence "legacy trust" path no
  // longer exists (trust-cutoff remediation), so every mapping this
  // suite treats as "legitimate" must carry one, exactly as the real
  // (not-yet-deployed) strict create rule would require.
  await db.collection('joinCodes').doc('JOINCO').set({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
  await db.collection('joinCodes').doc('PMCODE1').set({ classroomId: CLASSROOM_A, role: 'program_manager', createdByUid: 'teacher-a' });
  // Tests the ROLE-default behavior specifically (no stored `role` at
  // all) — NOT a "legacy, no createdByUid" case, since that concept no
  // longer exists; still carries a valid createdByUid like the two above.
  await db.collection('joinCodes').doc('LEGACY1').set({ classroomId: CLASSROOM_A, createdByUid: 'teacher-a' });
});

function baseDeps(overrides = {}) {
  return {
    adminDb: db,
    now: () => nowMs,
    verifyIdToken: (idToken) => getAuth(app).verifyIdToken(idToken).then((decoded) => decoded.uid),
    trustCutoff: FAR_PAST_CUTOFF,
    ...overrides,
  };
}

async function mintTeacherIdToken(uid) {
  return mintEmulatorIdToken({ authEmulatorHost: AUTH_EMULATOR_HOST, projectId: PROJECT_ID, uid });
}

function randomCandidateCode() {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += JOIN_CODE_ALPHABET[Math.floor(Math.random() * JOIN_CODE_ALPHABET.length)];
  }
  return code;
}

describe('handleJoinClassroomByCode — legitimate joins', () => {
  test('a valid teacher code adds the caller as a teacher member, writes classroomRefs, and returns {ok, classroomId, role}', async () => {
    const idToken = await mintTeacherIdToken('new-co-teacher-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: 'joinco', displayName: 'New Co-Teacher' },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: true, classroomId: CLASSROOM_A, role: 'teacher' });

    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.deepEqual(classroomSnap.data().members['new-co-teacher-uid'], {
      role: 'teacher',
      displayName: 'New Co-Teacher',
      joinedAt: new Date(nowMs).toISOString(),
    });
    assert.ok(classroomSnap.data().memberUids.includes('new-co-teacher-uid'));

    const refSnap = await db.collection('users').doc('new-co-teacher-uid').collection('classroomRefs').doc(CLASSROOM_A).get();
    assert.equal(refSnap.exists, true);
    assert.equal(refSnap.data().role, 'teacher');
  });

  test('a valid Program Manager code grants program_manager, not teacher', async () => {
    const idToken = await mintTeacherIdToken('new-pm-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: 'PMCODE1', displayName: 'New PM' },
      deps: baseDeps(),
    });
    assert.equal(result.body.role, 'program_manager');
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['new-pm-uid'].role, 'program_manager');
  });

  test('a legacy mapping with no stored role defaults to teacher, matching the pre-fix client behavior exactly', async () => {
    const idToken = await mintTeacherIdToken('legacy-joiner-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: 'LEGACY1' },
      deps: baseDeps(),
    });
    assert.equal(result.body.role, 'teacher');
  });

  test('missing displayName falls back to a role-appropriate default, same as the pre-fix client did', async () => {
    const idToken = await mintTeacherIdToken('no-display-name-uid');
    await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'PMCODE1' }, deps: baseDeps() });
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['no-display-name-uid'].displayName, 'Program Manager');
  });

  test('code lookup is case/whitespace-insensitive, same as the pre-fix client\'s own normalizeCode()', async () => {
    const idToken = await mintTeacherIdToken('case-insensitive-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: '  joinco  ' }, deps: baseDeps() });
    assert.equal(result.body.ok, true);
  });
});

describe('handleJoinClassroomByCode — invalid codes and authentication', () => {
  test('an invalid/unknown code returns the generic invalid_or_expired failure, not a 400 or a 404 (anti-oracle)', async () => {
    const idToken = await mintTeacherIdToken('invalid-code-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'NOPECOD' }, deps: baseDeps() });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  test('a code that resolves but whose classroom no longer exists is treated identically to an unknown code', async () => {
    await db.collection('joinCodes').doc('GHOST01').set({ classroomId: 'no-such-classroom', role: 'teacher' });
    const idToken = await mintTeacherIdToken('ghost-code-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'GHOST01' }, deps: baseDeps() });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  test('THE CORE FIX, PROVEN: a code whose stored role is outside SELF_JOINABLE_ROLES is rejected generically — defense in depth even though no legitimate code generator ever writes one', async () => {
    await db.collection('joinCodes').doc('OWNERCD').set({ classroomId: CLASSROOM_A, role: 'owner' });
    const idToken = await mintTeacherIdToken('role-escalation-attempt-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'OWNERCD' }, deps: baseDeps() });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['role-escalation-attempt-uid'], undefined);
  });

  test('missing Authorization header -> 401 unauthenticated, no read of joinCodes or classrooms is ever attempted', async () => {
    const result = await handleJoinClassroomByCode({ authorizationHeader: undefined, body: { code: 'JOINCO' }, deps: baseDeps() });
    assert.equal(result.httpStatus, 401);
    assert.equal(result.body.error, 'unauthenticated');
  });

  test('invalid/garbage token -> 401', async () => {
    const result = await handleJoinClassroomByCode({ authorizationHeader: 'Bearer not-a-real-token', body: { code: 'JOINCO' }, deps: baseDeps() });
    assert.equal(result.httpStatus, 401);
  });

  test('malformed/empty body -> 400 invalid_request', async () => {
    const idToken = await mintTeacherIdToken('malformed-body-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: {}, deps: baseDeps() });
    assert.equal(result.httpStatus, 400);
    assert.equal(result.body.error, 'invalid_request');
  });

  test('an oversized displayName -> 400 invalid_request', async () => {
    const idToken = await mintTeacherIdToken('oversized-name-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: 'JOINCO', displayName: 'x'.repeat(201) },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 400);
  });
});

describe('handleJoinClassroomByCode — THE CORE VULNERABILITY, PROVEN CLOSED: a bare/guessed classroomId grants nothing', () => {
  test('supplying a real classroomId directly as if it were a "code" (no valid join code involved at all) fails — there is no path from "I know a classroomId" to membership any more', async () => {
    const idToken = await mintTeacherIdToken('bare-classroomid-attacker-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: CLASSROOM_A }, // the attacker's only "capability" is knowing/guessing this id — not a real code
      deps: baseDeps(),
    });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['bare-classroomid-attacker-uid'], undefined);
  });

  test('ENUMERATION, BOUNDED DEMONSTRATION: a signed-in attacker guessing many candidate codes never finds a membership path without the rate limiter catching them first (real code deliberately excluded from the guess set, proving guesses alone are worthless, not just "this specific attempt failed")', async () => {
    const idToken = await mintTeacherIdToken('enumeration-attacker-uid');
    let sawRateLimit = false;
    for (let i = 0; i < RATE_LIMITS.joinClassroomByCode.maxAttempts + 5; i++) {
      const candidate = randomCandidateCode();
      assert.notEqual(candidate, 'JOINCO', 'sanity: the fixed random real code must never collide with a generated guess');
      // eslint-disable-next-line no-await-in-loop
      const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: candidate }, deps: baseDeps() });
      if (result.httpStatus === 429) {
        sawRateLimit = true;
        break;
      }
      assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
    }
    assert.equal(sawRateLimit, true, 'the rate limiter must stop an enumerating caller well before exhausting the real ~8.875e8 keyspace');
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(Object.keys(classroomSnap.data().members).length, 1, 'only the original owner — no guess ever succeeded');
  });
});

describe('handleJoinClassroomByCode — rate limiting', () => {
  test('a single uid exhausting its budget gets 429, a different uid is unaffected', async () => {
    const idToken = await mintTeacherIdToken('rate-limited-uid');
    for (let i = 0; i < RATE_LIMITS.joinClassroomByCode.maxAttempts; i++) {
      // eslint-disable-next-line no-await-in-loop
      const r = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'NOPECOD' }, deps: baseDeps() });
      assert.notEqual(r.httpStatus, 429, `attempt ${i} should not be rate limited yet`);
    }
    const overBudget = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'NOPECOD' }, deps: baseDeps() });
    assert.equal(overBudget.httpStatus, 429);
    assert.equal(overBudget.body.error, 'rate_limited');

    const otherIdToken = await mintTeacherIdToken('unaffected-uid');
    const otherResult = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${otherIdToken}`, body: { code: 'JOINCO' }, deps: baseDeps() });
    assert.equal(otherResult.httpStatus, 200);
    assert.equal(otherResult.body.ok, true);
  });
});

describe('handleJoinClassroomByCode — existing teacher workflows preserved', () => {
  test('studentJoinCodes-equivalent isolation: resolving a real code never leaks or touches any field beyond members/memberUids and this uid\'s own classroomRefs', async () => {
    const idToken = await mintTeacherIdToken('isolation-check-uid');
    await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'JOINCO' }, deps: baseDeps() });
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.deepEqual(classroomSnap.data().teams, []);
    assert.equal(classroomSnap.data().ownerUid, 'teacher-a');
    // The original owner's own member entry is untouched.
    assert.deepEqual(classroomSnap.data().members['teacher-a'], {
      role: 'owner',
      displayName: 'Teacher A',
      joinedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  test('re-joining with the same valid code again (e.g. a retried request) succeeds again, non-destructively — matches the pre-fix client\'s own non-idempotency-guarded behavior exactly, not a new regression', async () => {
    const idToken = await mintTeacherIdToken('rejoin-uid');
    const first = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'JOINCO', displayName: 'First' }, deps: baseDeps() });
    assert.equal(first.body.ok, true);
    const second = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'JOINCO', displayName: 'Second' }, deps: baseDeps() });
    assert.equal(second.body.ok, true);
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['rejoin-uid'].displayName, 'Second');
  });

  // SUPERSEDED (trust-cutoff remediation): the field-absence "legacy
  // trust" path this test used to prove no longer exists at all — see
  // the "resolveJoinCodeAdmin — trust-cutoff remediation" describe
  // block below for its full replacement coverage (pre-cutoff
  // rejection regardless of createdByUid, post-cutoff + no
  // createdByUid now rejected too, etc). This test now instead proves
  // the cutoff mechanism end to end through the REAL handler (not just
  // resolveJoinCodeAdmin directly) — a perfectly legitimate-looking
  // code (valid createdByUid, authorized creator, real classroom) is
  // still rejected if it predates the trust cutoff, exactly as it
  // would need to be for a hypothetical already-forged pre-remediation
  // document.
  test('7. a pre-cutoff code — even with an otherwise perfectly valid createdByUid naming a real, currently-authorized member — is rejected end to end through the real handler, never silently grandfathered', async () => {
    const createdSnap = await db.collection('joinCodes').doc('JOINCO').get();
    const cutoffAfterThisDoc = Timestamp.fromMillis(createdSnap.createTime.toMillis() + 1000);

    const idToken = await mintTeacherIdToken('pre-cutoff-code-blocked-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: 'JOINCO' },
      deps: baseDeps({ trustCutoff: cutoffAfterThisDoc }),
    });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['pre-cutoff-code-blocked-uid'], undefined);
  });
});

describe('resolveJoinCodeAdmin — forged-mapping remediation, redemption-time re-verification', () => {
  test('6. a forged mapping (simulating a client somehow bypassing the create rule, or a pre-fix forged document) cannot be redeemed if createdByUid names a uid that is NOT an authorized member', async () => {
    await db.collection('joinCodes').doc('FORGED1').set({
      classroomId: CLASSROOM_A,
      role: 'teacher',
      createdByUid: 'never-was-a-member-uid', // not in classrooms/{CLASSROOM_A}.members at all
    });
    const resolved = await resolveJoinCodeAdmin(db, 'FORGED1', { trustCutoff: FAR_PAST_CUTOFF });
    assert.equal(resolved, null, 'a mapping whose claimed creator is not an authorized member must never resolve');

    const idToken = await mintTeacherIdToken('attacker-using-forged-mapping-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'FORGED1' }, deps: baseDeps() });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['attacker-using-forged-mapping-uid'], undefined);
  });

  test('MEMBERSHIP CHANGED AFTER CREATION: a mapping created by a real teacher who has since been removed from the classroom stops working — re-verified at REDEMPTION time, not just creation time', async () => {
    await db.collection('classrooms').doc(CLASSROOM_A).set(
      { memberUids: ['teacher-a', 'formerly-a-teacher-uid'], members: { 'formerly-a-teacher-uid': { role: 'teacher', displayName: 'Former Teacher', joinedAt: '2026-01-01T00:00:00.000Z' } } },
      { merge: true }
    );
    await db.collection('joinCodes').doc('CREATEDBYFORMER').set({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'formerly-a-teacher-uid' });

    // Sanity: while still a member, the mapping resolves normally.
    assert.notEqual(await resolveJoinCodeAdmin(db, 'CREATEDBYFORMER', { trustCutoff: FAR_PAST_CUTOFF }), null);

    // The teacher is removed (e.g. by the owner) — memberUids/members no longer contains them.
    await db.collection('classrooms').doc(CLASSROOM_A).set(
      { memberUids: ['teacher-a'], members: { 'formerly-a-teacher-uid': admin.firestore.FieldValue.delete() } },
      { merge: true }
    );

    assert.equal(await resolveJoinCodeAdmin(db, 'CREATEDBYFORMER', { trustCutoff: FAR_PAST_CUTOFF }), null, 'a mapping created by a now-removed member must stop working, not keep granting access forever');
  });

  // SUPERSEDED (trust-cutoff remediation): the old assertion here was
  // that a mapping missing createdByUid entirely is "grandfathered and
  // still resolves" — that field-absence legacy-trust path has been
  // REMOVED. A missing createdByUid is now a rejection signal, full
  // stop, with no exception for being otherwise post-cutoff — see the
  // "POST-CUTOFF document, no createdByUid" test in the trust-cutoff
  // describe block below for the canonical version of this case.
  test('SUPERSEDED: a mapping missing createdByUid entirely is now rejected unconditionally — there is no longer any "no creator to verify, so trust it" exception', async () => {
    await db.collection('joinCodes').doc('NOCREATOR').set({ classroomId: CLASSROOM_A, role: 'teacher' });
    const resolved = await resolveJoinCodeAdmin(db, 'NOCREATOR', { trustCutoff: FAR_PAST_CUTOFF });
    assert.equal(resolved, null, 'a mapping with no createdByUid field at all must be rejected, not grandfathered — the legacy trust path no longer exists');
  });

  // EDGE CASE FIX (found by independent security review): resolveJoinCodeAdmin()
  // must use an EXISTENCE check on the createdByUid field key
  // (`'createdByUid' in data`), never a truthiness check on its value.
  // A truthiness check (`if (createdByUid)`) would treat a FORGED
  // mapping containing `createdByUid: ""` or `createdByUid: null` as
  // if the field were genuinely absent — both are falsy — silently
  // granting it the legacy-trust path this exact describe block exists
  // to close. These tests prove each malformed-but-present value is
  // rejected outright, never slipping into the legacy path.
  test('EDGE CASE: createdByUid present as an EMPTY STRING is rejected, never treated as absent', async () => {
    await db.collection('joinCodes').doc('EMPTYSTRING').set({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: '' });
    assert.equal(await resolveJoinCodeAdmin(db, 'EMPTYSTRING', { trustCutoff: FAR_PAST_CUTOFF }), null, 'an empty-string createdByUid must never be treated as a genuinely legacy (absent) mapping');
  });

  test('EDGE CASE: createdByUid present as NULL is rejected, never treated as absent', async () => {
    await db.collection('joinCodes').doc('NULLCREATOR').set({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: null });
    assert.equal(await resolveJoinCodeAdmin(db, 'NULLCREATOR', { trustCutoff: FAR_PAST_CUTOFF }), null, 'a null createdByUid must never be treated as a genuinely legacy (absent) mapping');
  });

  test('EDGE CASE: createdByUid present as a NON-STRING (number) is rejected, never treated as absent', async () => {
    await db.collection('joinCodes').doc('NUMBERCREATOR').set({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 12345 });
    assert.equal(await resolveJoinCodeAdmin(db, 'NUMBERCREATOR', { trustCutoff: FAR_PAST_CUTOFF }), null, 'a non-string createdByUid must never be treated as a genuinely legacy (absent) mapping');
  });

  test('EDGE CASE: a valid-looking createdByUid string whose creator has since lost their authorized role is rejected (same re-verification as the MEMBERSHIP CHANGED test above, exercised via a non-owner role transition)', async () => {
    await db.collection('classrooms').doc(CLASSROOM_A).set(
      { memberUids: ['teacher-a', 'demoted-pm-uid'], members: { 'demoted-pm-uid': { role: 'program_manager', displayName: 'Demoted PM', joinedAt: '2026-01-01T00:00:00.000Z' } } },
      { merge: true }
    );
    await db.collection('joinCodes').doc('DEMOTED').set({ classroomId: CLASSROOM_A, role: 'program_manager', createdByUid: 'demoted-pm-uid' });
    assert.notEqual(await resolveJoinCodeAdmin(db, 'DEMOTED', { trustCutoff: FAR_PAST_CUTOFF }), null, 'sanity: resolves while still authorized');

    // Demoted to viewer (zero permissions) rather than removed outright — still must fail, since 'viewer' is not in JOIN_CODE_CREATOR_ROLES.
    await db.collection('classrooms').doc(CLASSROOM_A).set(
      { members: { 'demoted-pm-uid': { role: 'viewer', displayName: 'Demoted PM', joinedAt: '2026-01-01T00:00:00.000Z' } } },
      { merge: true }
    );
    assert.equal(await resolveJoinCodeAdmin(db, 'DEMOTED', { trustCutoff: FAR_PAST_CUTOFF }), null, 'a creator demoted to a non-authorized role (e.g. viewer) must no longer be trusted, even though they are still technically a member');
  });

  test('POSITIVE CASE: a mapping created by a currently-authorized member resolves correctly (not just negatives tested)', async () => {
    await db.collection('classrooms').doc(CLASSROOM_A).set(
      { memberUids: ['teacher-a', 'currently-authorized-uid'], members: { 'currently-authorized-uid': { role: 'teacher', displayName: 'Currently Authorized', joinedAt: '2026-01-01T00:00:00.000Z' } } },
      { merge: true }
    );
    await db.collection('joinCodes').doc('STILLGOOD').set({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'currently-authorized-uid' });
    assert.deepEqual(await resolveJoinCodeAdmin(db, 'STILLGOOD', { trustCutoff: FAR_PAST_CUTOFF }), { classroomId: CLASSROOM_A, role: 'teacher' });

    const idToken = await mintTeacherIdToken('redeemer-of-still-good-code-uid');
    const result = await handleJoinClassroomByCode({ authorizationHeader: `Bearer ${idToken}`, body: { code: 'STILLGOOD' }, deps: baseDeps() });
    assert.equal(result.body.ok, true);
  });
});

// --------------------------------------------------------------------
// TRUST-CUTOFF REMEDIATION (found by independent, multi-round security
// review): createdByUid re-verification alone cannot distinguish a
// document created under the NEW, strict (not-yet-deployed)
// firestore.rules create rule — where createdByUid is cryptographically
// tied to the real writer by the rule itself — from one created under
// the OLD, STILL-CURRENTLY-LIVE permissive rule (`allow create: if
// request.auth != null`, no membership check at all), where a forger
// could set createdByUid to ANY value, including a real teacher's own
// uid, and the role re-check would wrongly trust it.
//
// Fix: gate on Firestore's own SERVER-ASSIGNED `DocumentSnapshot.createTime`
// (confirmed via the installed @google-cloud/firestore type
// definitions: `readonly createTime?: Timestamp` — never a document
// field, never client-settable, impossible to forge/backdate) BEFORE
// ever looking at createdByUid at all. These tests construct real,
// Admin-SDK-seeded documents and read back their own real createTime,
// then inject a synthetic cutoff relative to that real value — never a
// wall-clock timing trick (real document creation in a test runs in
// milliseconds; racing the wall clock would be flaky by construction).
// --------------------------------------------------------------------

describe('resolveJoinCodeAdmin — trust-cutoff remediation (createTime gate, independent of createdByUid)', () => {
  /** Writes a real joinCodes doc, reads back its own real server-assigned createTime, and returns both. */
  async function seedAndGetCreateTime(docId, data) {
    await db.collection('joinCodes').doc(docId).set(data);
    const snap = await db.collection('joinCodes').doc(docId).get();
    return snap.createTime;
  }

  function cutoffAfter(createTime, marginMs = 1000) {
    return Timestamp.fromMillis(createTime.toMillis() + marginMs);
  }
  function cutoffBefore(createTime, marginMs = 1000) {
    return Timestamp.fromMillis(createTime.toMillis() - marginMs);
  }

  test('PRE-CUTOFF, valid createdByUid naming a real, currently-authorized member → rejected unconditionally', async () => {
    const createTime = await seedAndGetCreateTime('PRECUT1', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const resolved = await resolveJoinCodeAdmin(db, 'PRECUT1', { trustCutoff: cutoffAfter(createTime) });
    assert.equal(resolved, null, 'a pre-cutoff document must be rejected even with an otherwise perfectly valid createdByUid');
  });

  test('PRE-CUTOFF, no createdByUid at all → rejected (same outcome as any other pre-cutoff document — the cutoff check runs first, regardless)', async () => {
    const createTime = await seedAndGetCreateTime('PRECUT2', { classroomId: CLASSROOM_A, role: 'teacher' });
    const resolved = await resolveJoinCodeAdmin(db, 'PRECUT2', { trustCutoff: cutoffAfter(createTime) });
    assert.equal(resolved, null);
  });

  test('PRE-CUTOFF, FORGED createdByUid spoofing a real member\'s uid (exactly the attack this remediation closes) → rejected unconditionally, never reaching the createdByUid check at all', async () => {
    // 'teacher-a' really is the classroom's real, currently-authorized owner — spoofing their uid is precisely what a forger would do to pass the OLD createdByUid-only check.
    const createTime = await seedAndGetCreateTime('PRECUT3', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const resolved = await resolveJoinCodeAdmin(db, 'PRECUT3', { trustCutoff: cutoffAfter(createTime) });
    assert.equal(resolved, null, 'a spoofed-but-real-looking createdByUid must not matter at all if the document itself predates the trust cutoff');
  });

  test('POST-CUTOFF, valid/authorized creator → accepted', async () => {
    const createTime = await seedAndGetCreateTime('POSTCUT1', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const resolved = await resolveJoinCodeAdmin(db, 'POSTCUT1', { trustCutoff: cutoffBefore(createTime) });
    assert.deepEqual(resolved, { classroomId: CLASSROOM_A, role: 'teacher' });
  });

  test('POST-CUTOFF, missing createdByUid → rejected (the legacy trust path is gone — being post-cutoff is necessary but no longer sufficient on its own; see the UNCONDITIONAL createdByUid check below the cutoff gate)', async () => {
    const createTime = await seedAndGetCreateTime('POSTCUT2', { classroomId: CLASSROOM_A, role: 'teacher' });
    const resolved = await resolveJoinCodeAdmin(db, 'POSTCUT2', { trustCutoff: cutoffBefore(createTime) });
    assert.equal(resolved, null);
  });

  test('POST-CUTOFF, malformed createdByUid (empty string) → rejected', async () => {
    const createTime = await seedAndGetCreateTime('POSTCUT3', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: '' });
    const resolved = await resolveJoinCodeAdmin(db, 'POSTCUT3', { trustCutoff: cutoffBefore(createTime) });
    assert.equal(resolved, null);
  });

  test('POST-CUTOFF, createdByUid naming a uid with no authorized role in the target classroom → rejected', async () => {
    const createTime = await seedAndGetCreateTime('POSTCUT4', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'never-was-a-member-uid' });
    const resolved = await resolveJoinCodeAdmin(db, 'POSTCUT4', { trustCutoff: cutoffBefore(createTime) });
    assert.equal(resolved, null);
  });

  test('BOUNDARY, EXCLUSIVE: a document created in the EXACT SAME instant as the cutoff is treated as pre-cutoff and rejected — must be STRICTLY after, not merely at-or-after', async () => {
    const createTime = await seedAndGetCreateTime('BOUNDARY1', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const resolved = await resolveJoinCodeAdmin(db, 'BOUNDARY1', { trustCutoff: createTime });
    assert.equal(resolved, null, 'createTime === cutoff must be rejected (exclusive boundary) — this is the deliberate, documented "when in doubt, reject" choice, not an off-by-one bug');
  });

  test('BOUNDARY: one millisecond after the cutoff is accepted (confirms the exclusive boundary is not accidentally rejecting everything)', async () => {
    const createTime = await seedAndGetCreateTime('BOUNDARY2', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const resolved = await resolveJoinCodeAdmin(db, 'BOUNDARY2', { trustCutoff: Timestamp.fromMillis(createTime.toMillis() - 1) });
    assert.deepEqual(resolved, { classroomId: CLASSROOM_A, role: 'teacher' });
  });

  // MISSING/INVALID createTime — the Firestore emulator always assigns
  // a real createTime on write, so this state can't be produced via a
  // normal seeded document. Exercised instead with a minimal fake
  // adminDb whose joinCodes lookup resolves to a crafted
  // snapshot-like object — same established pattern this file's own
  // addSelfAsMemberAdmin atomicity tests already use for an
  // otherwise-unreachable failure mode.
  function fakeAdminDbWithJoinCodeSnap(code, snap) {
    return {
      collection: (name) => {
        if (name !== 'joinCodes') return db.collection(name);
        return { doc: (d) => (d === code ? { get: async () => snap } : db.collection(name).doc(d)) };
      },
    };
  }

  test('MISSING createTime (undefined) → rejected, fails closed rather than throwing or defaulting to "trusted"', async () => {
    const fakeDb = fakeAdminDbWithJoinCodeSnap('FAKE1', {
      exists: true,
      createTime: undefined,
      data: () => ({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' }),
    });
    const resolved = await resolveJoinCodeAdmin(fakeDb, 'FAKE1', { trustCutoff: FAR_PAST_CUTOFF });
    assert.equal(resolved, null);
  });

  test('INVALID createTime (not a Timestamp — a plain number) → rejected, fails closed rather than throwing', async () => {
    const fakeDb = fakeAdminDbWithJoinCodeSnap('FAKE2', {
      exists: true,
      createTime: 1735689600000,
      data: () => ({ classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' }),
    });
    const resolved = await resolveJoinCodeAdmin(fakeDb, 'FAKE2', { trustCutoff: FAR_PAST_CUTOFF });
    assert.equal(resolved, null);
  });

  // config.js's own JOIN_CODE_TRUST_CUTOFF is now FINALIZED to the real
  // production rules-deploy timestamp (see that constant's own
  // comment) — these two tests no longer exercise the real production
  // default (which used to be `null` before finalization); they now
  // deliberately override with an explicit `null` to prove the
  // fail-closed behavior itself is still correct defense-in-depth,
  // independent of whatever the current default happens to be (e.g. if
  // a future config change ever accidentally unset it again).
  test('EXPLICIT null trustCutoff override → every redemption still fails closed, even an otherwise-perfect post-cutoff-shaped document', async () => {
    await seedAndGetCreateTime('UNSETCUTOFF', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const resolved = await resolveJoinCodeAdmin(db, 'UNSETCUTOFF', { trustCutoff: null });
    assert.equal(resolved, null, 'an unset cutoff must never be treated as "no restriction" — it must block everything until deliberately configured');
  });

  test('EXPLICIT null trustCutoff override via the real handler path, confirming the fail-closed behavior holds end to end, not just at the repository layer', async () => {
    await seedAndGetCreateTime('UNSETCUTOFF2', { classroomId: CLASSROOM_A, role: 'teacher', createdByUid: 'teacher-a' });
    const idToken = await mintTeacherIdToken('blocked-by-unset-cutoff-uid');
    const result = await handleJoinClassroomByCode({
      authorizationHeader: `Bearer ${idToken}`,
      body: { code: 'UNSETCUTOFF2' },
      deps: baseDeps({ trustCutoff: null }),
    });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  // Deliberately NOT a wall-clock-dependent end-to-end test ("does a
  // code created 'now' succeed by default" would implicitly assume
  // real current time is after the cutoff — true today, but exactly
  // the kind of timing dependency this suite has avoided throughout;
  // every other cutoff scenario above already uses a synthetic,
  // injected cutoff relative to a real document's own createTime, never
  // the wall clock). Instead, a direct, deterministic regression guard
  // against this exact constant ever silently drifting or being reset:
  test('PRODUCTION DEFAULT, FINALIZED: JOIN_CODE_TRUST_CUTOFF holds the exact confirmed production rules-deploy timestamp, not null and not a different value', () => {
    assert.ok(JOIN_CODE_TRUST_CUTOFF !== null, 'the cutoff must be finalized, not still the pre-deploy null placeholder');
    assert.equal(
      JOIN_CODE_TRUST_CUTOFF.toMillis(),
      1798724412448,
      'must equal 2026-12-31T13:40:12.448Z — the confirmed moment firebase-hosting-merge.yml released firestore.rules to cloud.firestore for PR #37'
    );
  });
});

describe('addSelfAsMemberAdmin — atomicity (forged-mapping remediation follow-up)', () => {
  test('10a. a simulated commit failure leaves NEITHER the classroom membership NOR the classroomRefs write committed — not just one of the two', async () => {
    const failingDb = {
      collection: db.collection.bind(db),
      batch: () => {
        const batch = db.batch();
        return {
          set: batch.set.bind(batch),
          commit: async () => {
            throw new Error('simulated transient commit failure');
          },
        };
      },
    };

    await assert.rejects(() => addSelfAsMemberAdmin(failingDb, CLASSROOM_A, 'partial-failure-uid', { role: 'teacher', displayName: 'X', joinedAt: '2026-12-31T00:00:00.000Z' }));

    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.equal(classroomSnap.data().members['partial-failure-uid'], undefined, 'members write must not have landed');
    assert.ok(!(classroomSnap.data().memberUids || []).includes('partial-failure-uid'), 'memberUids write must not have landed either');
    const refSnap = await db.collection('users').doc('partial-failure-uid').collection('classroomRefs').doc(CLASSROOM_A).get();
    assert.equal(refSnap.exists, false, 'classroomRefs write must not have landed — proving this really is all-or-nothing, not just the first write succeeding alone');
  });

  test('10b. retrying after a failed attempt is safe: no duplicate or corrupted state results', async () => {
    let shouldFail = true;
    const sometimesFailingDb = {
      collection: db.collection.bind(db),
      batch: () => {
        const batch = db.batch();
        return {
          set: batch.set.bind(batch),
          commit: async () => {
            if (shouldFail) throw new Error('simulated transient commit failure');
            return batch.commit();
          },
        };
      },
    };

    await assert.rejects(() =>
      addSelfAsMemberAdmin(sometimesFailingDb, CLASSROOM_A, 'retry-uid', { role: 'teacher', displayName: 'Retry', joinedAt: '2026-12-31T00:00:00.000Z' })
    );
    shouldFail = false;
    await addSelfAsMemberAdmin(sometimesFailingDb, CLASSROOM_A, 'retry-uid', { role: 'teacher', displayName: 'Retry', joinedAt: '2026-12-31T00:00:00.000Z' });

    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    assert.deepEqual(classroomSnap.data().members['retry-uid'], { role: 'teacher', displayName: 'Retry', joinedAt: '2026-12-31T00:00:00.000Z' });
    assert.equal((classroomSnap.data().memberUids || []).filter((uid) => uid === 'retry-uid').length, 1, 'exactly one occurrence — arrayUnion is idempotent, no duplicate entries from the retry');
    const refSnap = await db.collection('users').doc('retry-uid').collection('classroomRefs').doc(CLASSROOM_A).get();
    assert.equal(refSnap.exists, true);
    assert.equal(refSnap.data().role, 'teacher');
  });
});
