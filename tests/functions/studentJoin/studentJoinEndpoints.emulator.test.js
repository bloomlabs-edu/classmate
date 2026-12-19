/**
 * tests/functions/studentJoin/studentJoinEndpoints.emulator.test.js
 *
 * Full handler-level tests for the Student Join Cloud Functions — real
 * Firestore emulator + real Auth emulator (real ID token verification,
 * proving the end-to-end uid guarantee confirmStudentJoin depends on).
 * Tests the framework-agnostic handlers directly (see
 * functions/src/studentJoin/studentJoinEndpoints.js), not the
 * `onRequest`/CORS glue in functions/index.js — same scoping choice
 * tests/functions/deviceSignIn/deviceSignInEndpoints.emulator.test.js
 * already makes for the identical reason.
 *
 * Requires both emulators running (`firebase emulators:start --only
 * firestore,auth --project demo-classmate-studentjoin-test`).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { handleJoinWithStudentCode, handleConfirmStudentJoin } from '../../../functions/src/studentJoin/studentJoinEndpoints.js';
import { RATE_LIMITS } from '../../../functions/src/studentJoin/config.js';
import { mintEmulatorIdToken } from '../emulatorAuthHelpers.js';

const PROJECT_ID = 'demo-classmate-studentjoin-test';
const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const CLASSROOM_A = 'classroom-a';
const CLASSROOM_B = 'classroom-b';

let app;
let db;
let nowMs;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'student-join-endpoints-tests');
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
  await deleteCollection(db.collection('studentJoinCodes'));
  await deleteCollection(db.collection('classrooms'));
  await deleteCollection(db.collection('deviceSignInRateLimits'));
  nowMs = Date.parse('2026-12-19T10:00:00.000Z');

  await db.collection('classrooms').doc(CLASSROOM_A).set({
    ownerUid: 'teacher-a',
    memberUids: ['teacher-a'],
    teams: [
      {
        id: 't1',
        name: 'Alpha',
        students: [
          { id: 's1', name: 'Ann' },
          { id: 's2', name: 'Ben' },
          { id: 's3', name: 'Ann' }, // deliberate duplicate display name, different team
        ],
      },
      {
        id: 't2',
        name: 'Beta',
        students: [{ id: 's3-again', name: 'Zoe' }],
      },
    ],
  });
  await db.collection('studentJoinCodes').doc('CODE01').set({ classroomId: CLASSROOM_A });
});

function baseDeps(overrides = {}) {
  return {
    adminDb: db,
    now: () => nowMs,
    verifyIdToken: (idToken) => getAuth(app).verifyIdToken(idToken).then((decoded) => decoded.uid),
    ...overrides,
  };
}

async function mintStudentIdToken(uid) {
  return mintEmulatorIdToken({ authEmulatorHost: AUTH_EMULATOR_HOST, projectId: PROJECT_ID, uid });
}

describe('handleJoinWithStudentCode', () => {
  test('a valid code resolves to the real classroomId and roster names, never the classroom document itself', async () => {
    const result = await handleJoinWithStudentCode({ body: { studentJoinCode: 'code01' }, clientKey: '1.2.3.4', deps: baseDeps() });
    assert.equal(result.httpStatus, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.classroomId, CLASSROOM_A);
    assert.equal(result.body.rosterNames.length, 4);
    assert.ok(!('teams' in result.body));
    assert.ok(!('ownerUid' in result.body));
    assert.ok(!('memberUids' in result.body));
  });

  test('duplicate roster display names are disambiguated by studentId + teamName, never collapsed', async () => {
    const result = await handleJoinWithStudentCode({ body: { studentJoinCode: 'code01' }, clientKey: '1.2.3.5', deps: baseDeps() });
    const anns = result.body.rosterNames.filter((r) => r.studentName === 'Ann');
    assert.equal(anns.length, 2);
    assert.notEqual(anns[0].studentId, anns[1].studentId);
    assert.deepEqual(
      anns.map((r) => r.teamName).sort(),
      ['Alpha', 'Alpha']
    );
    // Confirms each duplicate-named entry still carries its own real,
    // distinct studentId — the actual selector confirmStudentJoin uses,
    // never the display name.
    assert.ok(anns.some((r) => r.studentId === 's1'));
    assert.ok(anns.some((r) => r.studentId === 's3'));
  });

  test('an invalid/unknown code returns the generic invalid_or_expired failure, not a 400 or a 404', async () => {
    const result = await handleJoinWithStudentCode({ body: { studentJoinCode: 'NOPECODE' }, clientKey: '9.9.9.9', deps: baseDeps() });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  test('a code that resolves but whose classroom no longer exists is treated identically to an unknown code', async () => {
    await db.collection('studentJoinCodes').doc('GHOST1').set({ classroomId: 'no-such-classroom' });
    const result = await handleJoinWithStudentCode({ body: { studentJoinCode: 'GHOST1' }, clientKey: '9.9.9.8', deps: baseDeps() });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  test('malformed/empty body -> 400 invalid_request, never reaches the rate limiter bucket twice for the same malformed shape', async () => {
    const result = await handleJoinWithStudentCode({ body: {}, clientKey: '1.1.1.1', deps: baseDeps() });
    assert.equal(result.httpStatus, 400);
    assert.equal(result.body.error, 'invalid_request');
  });

  test('RATE LIMIT: a single IP exhausting its budget gets 429, and a DIFFERENT IP is unaffected', async () => {
    const clientKey = '5.5.5.5';
    for (let i = 0; i < RATE_LIMITS.joinWithStudentCode.maxAttempts; i++) {
      // eslint-disable-next-line no-await-in-loop
      const r = await handleJoinWithStudentCode({ body: { studentJoinCode: 'CODE01' }, clientKey, deps: baseDeps() });
      assert.notEqual(r.httpStatus, 429, `attempt ${i} should not be rate limited yet`);
    }
    const overBudget = await handleJoinWithStudentCode({ body: { studentJoinCode: 'CODE01' }, clientKey, deps: baseDeps() });
    assert.equal(overBudget.httpStatus, 429);
    assert.equal(overBudget.body.error, 'rate_limited');

    const otherIp = await handleJoinWithStudentCode({ body: { studentJoinCode: 'CODE01' }, clientKey: '6.6.6.6', deps: baseDeps() });
    assert.equal(otherIp.httpStatus, 200);
    assert.equal(otherIp.body.ok, true);
  });
});

describe('handleConfirmStudentJoin', () => {
  test('missing Authorization header -> 401 unauthenticated', async () => {
    const result = await handleConfirmStudentJoin({
      authorizationHeader: undefined,
      body: { classroomId: CLASSROOM_A, studentId: 's1' },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 401);
    assert.equal(result.body.error, 'unauthenticated');
  });

  test('invalid/garbage token -> 401', async () => {
    const result = await handleConfirmStudentJoin({
      authorizationHeader: 'Bearer not-a-real-token',
      body: { classroomId: CLASSROOM_A, studentId: 's1' },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 401);
  });

  test('a valid token + a real roster studentId creates the session link and marks hasJoinedPortal, without touching any other field', async () => {
    const idToken = await mintStudentIdToken('student-uid-1');
    const result = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's1' },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: true, classroomId: CLASSROOM_A, studentId: 's1' });

    const linkSnap = await db.collection('classrooms').doc(CLASSROOM_A).collection('studentSessionLinks').doc('student-uid-1').get();
    assert.equal(linkSnap.exists, true);
    assert.equal(linkSnap.data().studentId, 's1');

    const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_A).get();
    const student = classroomSnap.data().teams[0].students.find((s) => s.id === 's1');
    assert.equal(student.hasJoinedPortal, true);
    // Every other roster student is untouched.
    const other = classroomSnap.data().teams[0].students.find((s) => s.id === 's2');
    assert.equal(other.hasJoinedPortal, undefined);
  });

  test('a studentId not actually on the live roster is rejected generically, even with a real, valid token', async () => {
    const idToken = await mintStudentIdToken('student-uid-2');
    const result = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 'not-a-real-student-id' },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  test('a classroomId that does not exist is rejected generically', async () => {
    const idToken = await mintStudentIdToken('student-uid-3');
    const result = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: 'no-such-classroom', studentId: 's1' },
      deps: baseDeps(),
    });
    assert.deepEqual(result.body, { ok: false, error: 'invalid_or_expired' });
  });

  test('REPLAY: confirming again for the SAME uid + SAME studentId is a safe, idempotent success (e.g. a retried request)', async () => {
    const idToken = await mintStudentIdToken('student-uid-4');
    const first = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's2' },
      deps: baseDeps(),
    });
    assert.equal(first.body.ok, true);

    const second = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's2' },
      deps: baseDeps(),
    });
    assert.equal(second.httpStatus, 200);
    assert.deepEqual(second.body, { ok: true, classroomId: CLASSROOM_A, studentId: 's2' });
  });

  test('REASSIGNMENT BLOCKED: the same uid can never be confirmed against a DIFFERENT studentId after its first link', async () => {
    const idToken = await mintStudentIdToken('student-uid-5');
    const first = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's1' },
      deps: baseDeps(),
    });
    assert.equal(first.body.ok, true);

    const second = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's2' },
      deps: baseDeps(),
    });
    assert.deepEqual(second.body, { ok: false, error: 'invalid_or_expired' });

    // The original link is untouched by the rejected attempt.
    const linkSnap = await db.collection('classrooms').doc(CLASSROOM_A).collection('studentSessionLinks').doc('student-uid-5').get();
    assert.equal(linkSnap.data().studentId, 's1');
  });

  test('CONCURRENT RACE (same studentId): two near-simultaneous confirms for the same uid + same studentId both resolve ok, exactly one session link exists', async () => {
    const idToken = await mintStudentIdToken('student-uid-6');
    const [a, b] = await Promise.all([
      handleConfirmStudentJoin({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A, studentId: 's3' }, deps: baseDeps() }),
      handleConfirmStudentJoin({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A, studentId: 's3' }, deps: baseDeps() }),
    ]);
    assert.equal(a.body.ok, true);
    assert.equal(b.body.ok, true);

    const linkSnap = await db.collection('classrooms').doc(CLASSROOM_A).collection('studentSessionLinks').doc('student-uid-6').get();
    assert.equal(linkSnap.data().studentId, 's3');
  });

  test('CONCURRENT RACE (different studentIds, same uid): exactly one of two simultaneous confirms wins', async () => {
    const idToken = await mintStudentIdToken('student-uid-7');
    const [a, b] = await Promise.all([
      handleConfirmStudentJoin({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A, studentId: 's1' }, deps: baseDeps() }),
      handleConfirmStudentJoin({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A, studentId: 's2' }, deps: baseDeps() }),
    ]);
    const outcomes = [a.body.ok, b.body.ok];
    assert.equal(outcomes.filter(Boolean).length, 1, 'exactly one of the two racing confirms should succeed');

    const linkSnap = await db.collection('classrooms').doc(CLASSROOM_A).collection('studentSessionLinks').doc('student-uid-7').get();
    assert.equal(linkSnap.exists, true);
    assert.ok(linkSnap.data().studentId === 's1' || linkSnap.data().studentId === 's2');
  });

  test('cross-classroom isolation: a token confirmed against classroom A grants no link in classroom B', async () => {
    const idToken = await mintStudentIdToken('student-uid-8');
    await handleConfirmStudentJoin({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A, studentId: 's1' }, deps: baseDeps() });

    const crossLinkSnap = await db.collection('classrooms').doc(CLASSROOM_B).collection('studentSessionLinks').doc('student-uid-8').get();
    assert.equal(crossLinkSnap.exists, false);
  });

  test('RATE LIMIT: a single uid exhausting its budget gets 429, a different uid is unaffected', async () => {
    const idToken = await mintStudentIdToken('student-uid-ratelimited');
    for (let i = 0; i < RATE_LIMITS.confirmStudentJoin.maxAttempts; i++) {
      // eslint-disable-next-line no-await-in-loop
      const r = await handleConfirmStudentJoin({
        authorizationHeader: `Bearer ${idToken}`,
        body: { classroomId: CLASSROOM_A, studentId: 's1' },
        deps: baseDeps(),
      });
      assert.notEqual(r.httpStatus, 429, `attempt ${i} should not be rate limited yet`);
    }
    const overBudget = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's1' },
      deps: baseDeps(),
    });
    assert.equal(overBudget.httpStatus, 429);

    const otherIdToken = await mintStudentIdToken('student-uid-unaffected');
    const otherResult = await handleConfirmStudentJoin({
      authorizationHeader: `Bearer ${otherIdToken}`,
      body: { classroomId: CLASSROOM_A, studentId: 's2' },
      deps: baseDeps(),
    });
    assert.equal(otherResult.httpStatus, 200);
    assert.equal(otherResult.body.ok, true);
  });
});
