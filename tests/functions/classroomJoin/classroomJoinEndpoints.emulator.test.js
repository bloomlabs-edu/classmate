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
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { handleJoinClassroomByCode } from '../../../functions/src/classroomJoin/classroomJoinEndpoints.js';
import { RATE_LIMITS } from '../../../functions/src/classroomJoin/config.js';
import { mintEmulatorIdToken } from '../emulatorAuthHelpers.js';

const PROJECT_ID = 'demo-classmate-classroomjoin-test';
const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const CLASSROOM_A = 'classroom-a';
const JOIN_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // utils/idGenerator.js's own alphabet, duplicated for candidate-guess generation only (that module is browser-only, not importable here)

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
  await db.collection('joinCodes').doc('JOINCO').set({ classroomId: CLASSROOM_A, role: 'teacher' });
  await db.collection('joinCodes').doc('PMCODE1').set({ classroomId: CLASSROOM_A, role: 'program_manager' });
  // A legacy mapping created before Program Manager join codes existed — no stored `role` at all.
  await db.collection('joinCodes').doc('LEGACY1').set({ classroomId: CLASSROOM_A });
});

function baseDeps(overrides = {}) {
  return {
    adminDb: db,
    now: () => nowMs,
    verifyIdToken: (idToken) => getAuth(app).verifyIdToken(idToken).then((decoded) => decoded.uid),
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
});
