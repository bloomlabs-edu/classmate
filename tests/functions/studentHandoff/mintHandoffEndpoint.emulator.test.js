/**
 * tests/functions/studentHandoff/mintHandoffEndpoint.emulator.test.js
 *
 * Full handler-level tests for `mintLearningHubHandoff` — real Firestore
 * + real Auth emulator (real ID token verification), matching
 * tests/functions/studentJoin/studentJoinEndpoints.emulator.test.js's
 * own style exactly (same scoping choice: tests the framework-agnostic
 * handler directly, not the onRequest/CORS glue in functions/index.js).
 *
 * Requires both emulators running (`firebase emulators:start --only
 * firestore,auth --project demo-classmate-studenthandoff-mint-test`).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { handleMintLearningHubHandoffRequest } from '../../../functions/src/studentHandoff/mintHandoffEndpoint.js';
import { RATE_LIMITS, LEARNING_HUB_HANDOFF_REDIRECT_BASE_URL } from '../../../functions/src/studentHandoff/config.js';
import { COLLECTION as HANDOFF_COLLECTION, redeemHandoffToken } from '../../../functions/src/studentHandoff/handoffTokenRepository.js';
import { RELATIONSHIP_STATUS } from '../../../functions/src/learnerVerification/learnerConnectionShared.js';
import { mintEmulatorIdToken } from '../emulatorAuthHelpers.js';

const PROJECT_ID = 'demo-classmate-studenthandoff-mint-test';
const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const CLASSROOM_A = 'handoff-classroom-a';

let app;
let db;
let nowMs;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'mint-handoff-endpoint-tests');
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
  await deleteCollection(db.collection('classrooms'));
  await deleteCollection(db.collection(HANDOFF_COLLECTION));
  await deleteCollection(db.collection('deviceSignInRateLimits'));
  await deleteCollection(db.collection('learnerClassroomRelationships'));
  nowMs = Date.parse('2026-12-19T10:00:00.000Z');

  await db.collection('classrooms').doc(CLASSROOM_A).set({
    ownerUid: 'teacher-a',
    memberUids: ['teacher-a'],
    // No classroomStudentJoinCode here (TASK 4) — this endpoint must
    // never read that field at all anymore, proven by every test below
    // minting successfully with it structurally absent from the fixture.
    teams: [{ id: 't1', name: 'Alpha', students: [{ id: 's1', name: 'Ann' }, { id: 's2', name: 'Ben' }] }],
  });
});

function baseDeps() {
  return {
    adminDb: db,
    now: () => nowMs,
    verifyIdToken: (idToken) => getAuth(app).verifyIdToken(idToken).then((decoded) => decoded.uid),
  };
}

async function mintStudentIdToken(uid) {
  return mintEmulatorIdToken({ authEmulatorHost: AUTH_EMULATOR_HOST, projectId: PROJECT_ID, uid });
}

async function seedSessionLink(classroomId, uid, studentId) {
  await db.collection('classrooms').doc(classroomId).collection('studentSessionLinks').doc(uid).set({ studentId, createdAt: 'now' });
}

describe('handleMintLearningHubHandoffRequest', () => {
  test('missing Authorization header -> 401 unauthenticated', async () => {
    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: undefined,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 401);
    assert.equal(result.body.error, 'unauthenticated');
  });

  test('invalid/garbage token -> 401', async () => {
    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: 'Bearer not-a-real-token',
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 401);
  });

  test('malformed/missing classroomId -> 400 invalid_request', async () => {
    const idToken = await mintStudentIdToken('device-uid-1');
    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: {},
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 400);
    assert.equal(result.body.error, 'invalid_request');
  });

  test('a device slot with no studentSessionLinks entry for this classroom is rejected (never joined)', async () => {
    const idToken = await mintStudentIdToken('device-uid-2');
    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: false, error: 'not_joined' });
  });

  test('UNLINKED case: a genuinely-joined device with no learnerClassroomRelationships at all mints a token whose context carries a null learnerProfileId and no connectionStatus field', async () => {
    const uid = 'device-uid-3';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    const idToken = await mintStudentIdToken(uid);

    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(result.httpStatus, 200);
    assert.equal(result.body.ok, true);
    assert.ok(result.body.tokenId);
    assert.equal(result.body.learningHubRedirectUrl, `${LEARNING_HUB_HANDOFF_REDIRECT_BASE_URL}/?handoff=${result.body.tokenId}`);
    // The URL itself carries ONLY the opaque tokenId — never classroomId/studentId.
    assert.ok(!result.body.learningHubRedirectUrl.includes(CLASSROOM_A));
    assert.ok(!result.body.learningHubRedirectUrl.includes('s1'));

    const redeemed = await redeemHandoffToken(db, result.body.tokenId, nowMs + 1000);
    assert.equal(redeemed.ok, true);
    assert.equal(redeemed.classroomId, CLASSROOM_A);
    assert.equal(redeemed.studentId, 's1');
    assert.equal(redeemed.learnerProfileId, null);
    assert.equal(redeemed.connectionStatus, undefined, 'the genuinely-fresh case must never carry a connectionStatus field');
    // TASK 4 — no join code of any kind travels through this path anymore.
    assert.ok(!Object.keys(redeemed).includes('joinCode'));
  });

  test('RETURNING STUDENT case: an ACTIVE learnerClassroomRelationships match for this exact (classroomId, studentId) is carried into the minted token as learnerProfileId', async () => {
    const uid = 'device-uid-4';
    await seedSessionLink(CLASSROOM_A, uid, 's2');
    await db.collection('learnerClassroomRelationships').doc('lp-returning_' + CLASSROOM_A).set({
      learnerProfileId: 'lp-returning',
      classroomId: CLASSROOM_A,
      studentId: 's2',
      status: RELATIONSHIP_STATUS.ACTIVE,
    });
    const idToken = await mintStudentIdToken(uid);

    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(result.body.ok, true);

    const redeemed = await redeemHandoffToken(db, result.body.tokenId, nowMs + 1000);
    assert.equal(redeemed.learnerProfileId, 'lp-returning');
  });

  test('a PENDING (not ACTIVE) relationship for this student is NOT treated as returning-student', async () => {
    const uid = 'device-uid-5';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    await db.collection('learnerClassroomRelationships').doc('lp-pending_' + CLASSROOM_A).set({
      learnerProfileId: 'lp-pending',
      classroomId: CLASSROOM_A,
      studentId: 's1',
      status: RELATIONSHIP_STATUS.PENDING,
    });
    const idToken = await mintStudentIdToken(uid);

    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    const redeemed = await redeemHandoffToken(db, result.body.tokenId, nowMs + 1000);
    assert.equal(redeemed.learnerProfileId, null);
  });

  // --------------------------------------------------------------------
  // TASK 3 — revoke -> handoff -> denial sequence. A REVOKED
  // relationship must be distinguishable from "never connected," and
  // must NEVER be silently reactivated by this path.
  // --------------------------------------------------------------------

  test('REVOKED case: a relationship whose status is REVOKED (and no ACTIVE one exists) mints a token with connectionStatus "revoked" and learnerProfileId still null — never the old learnerProfileId', async () => {
    const uid = 'device-uid-revoked';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    // Mirrors exactly what repositories/firestoreLearnerConnectionRepository.js's
    // own revokeRelationship() writes on the client side (status/revokedAt/
    // revokedByUid) — written directly here via the Admin SDK since that
    // function runs from a browser Firestore SDK context this Cloud
    // Functions test has no access to; the resulting document shape is
    // identical, which is all this endpoint ever reads.
    await db.collection('learnerClassroomRelationships').doc('lp-revoked_' + CLASSROOM_A).set({
      learnerProfileId: 'lp-revoked',
      classroomId: CLASSROOM_A,
      studentId: 's1',
      status: RELATIONSHIP_STATUS.REVOKED,
      revokedAt: 'earlier',
      revokedByUid: 'teacher-a',
    });
    const idToken = await mintStudentIdToken(uid);

    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(result.body.ok, true);

    const redeemed = await redeemHandoffToken(db, result.body.tokenId, nowMs + 1000);
    assert.equal(redeemed.connectionStatus, 'revoked', 'a handoff for a revoked connection must never resolve as ACTIVE/returning-student');
    assert.equal(redeemed.learnerProfileId, null, 'the revoked relationship\'s own old learnerProfileId must never be carried through — that would be a silent reactivation path');
  });

  test('REVOKED case never writes to learnerClassroomRelationships at all — minting a handoff can never itself reactivate a revoked connection', async () => {
    const uid = 'device-uid-revoked-no-write';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    const relationshipRef = db.collection('learnerClassroomRelationships').doc('lp-revoked2_' + CLASSROOM_A);
    const originalDoc = {
      learnerProfileId: 'lp-revoked2',
      classroomId: CLASSROOM_A,
      studentId: 's1',
      status: RELATIONSHIP_STATUS.REVOKED,
      revokedAt: 'earlier',
      revokedByUid: 'teacher-a',
      // A stand-in for whatever else a real relationship document might
      // carry — proves this endpoint reads, and never touches, anything
      // beyond status/learnerProfileId. Learning Hub's own personal data
      // (My Words, My Concepts, ...) lives entirely outside this
      // collection and is out of this repository's test scope — this is
      // the one assertion available from the ClassMate side: the fact
      // table this endpoint reads is provably never written to by it.
      unrelatedField: 'untouched-marker',
    };
    await relationshipRef.set(originalDoc);
    const idToken = await mintStudentIdToken(uid);

    await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });

    const snapAfter = await relationshipRef.get();
    assert.deepEqual(snapAfter.data(), originalDoc, 'handleMintLearningHubHandoffRequest must never write to learnerClassroomRelationships');
  });

  test('full sequence: ACTIVE -> revoked -> handoff denies reactivation -> teacher re-activates -> handoff resolves as returning-student again', async () => {
    const uid = 'device-uid-full-sequence';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    const relationshipRef = db.collection('learnerClassroomRelationships').doc('lp-seq_' + CLASSROOM_A);
    const idToken = await mintStudentIdToken(uid);

    // 1. Starts ACTIVE — a real returning-student handoff.
    await relationshipRef.set({ learnerProfileId: 'lp-seq', classroomId: CLASSROOM_A, studentId: 's1', status: RELATIONSHIP_STATUS.ACTIVE });
    const beforeRevoke = await handleMintLearningHubHandoffRequest({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A }, deps: baseDeps() });
    const redeemedBeforeRevoke = await redeemHandoffToken(db, beforeRevoke.body.tokenId, nowMs + 1000);
    assert.equal(redeemedBeforeRevoke.learnerProfileId, 'lp-seq');
    assert.equal(redeemedBeforeRevoke.connectionStatus, undefined);

    // 2. Teacher revokes (same shape revokeRelationship() writes).
    await relationshipRef.update({ status: RELATIONSHIP_STATUS.REVOKED, revokedAt: 'now', revokedByUid: 'teacher-a' });
    const afterRevoke = await handleMintLearningHubHandoffRequest({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A }, deps: baseDeps() });
    const redeemedAfterRevoke = await redeemHandoffToken(db, afterRevoke.body.tokenId, nowMs + 2000);
    assert.equal(redeemedAfterRevoke.connectionStatus, 'revoked', 'the handoff must deny/flag the revoked connection, never silently return it as ACTIVE');
    assert.equal(redeemedAfterRevoke.learnerProfileId, null);

    // 3. Teacher re-activates through the existing, explicit-authorized
    // workflow (repositories/firestoreLearnerConnectionRepository.js's
    // own activation path, mirrored here by the same status transition
    // it performs) — the handoff endpoint itself never performs this
    // transition; it only ever reads whatever the real, out-of-band
    // teacher decision already settled.
    await relationshipRef.update({ status: RELATIONSHIP_STATUS.ACTIVE, revokedAt: null, revokedByUid: null });
    const afterReactivate = await handleMintLearningHubHandoffRequest({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A }, deps: baseDeps() });
    const redeemedAfterReactivate = await redeemHandoffToken(db, afterReactivate.body.tokenId, nowMs + 3000);
    assert.equal(redeemedAfterReactivate.learnerProfileId, 'lp-seq', 'once genuinely re-activated by the teacher, the handoff must resolve as returning-student again');
    assert.equal(redeemedAfterReactivate.connectionStatus, undefined);
  });

  test('an ACTIVE relationship always wins over an older REVOKED one for the same (classroomId, studentId) — never reported as revoked while a real ACTIVE match exists', async () => {
    const uid = 'device-uid-mixed-history';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    // An old, revoked connection to a DIFFERENT learner profile, plus a
    // fresh ACTIVE one to a new profile — both for the same student.
    await db.collection('learnerClassroomRelationships').doc('lp-old_' + CLASSROOM_A).set({
      learnerProfileId: 'lp-old', classroomId: CLASSROOM_A, studentId: 's1', status: RELATIONSHIP_STATUS.REVOKED, revokedAt: 'earlier', revokedByUid: 'teacher-a',
    });
    await db.collection('learnerClassroomRelationships').doc('lp-new_' + CLASSROOM_A).set({
      learnerProfileId: 'lp-new', classroomId: CLASSROOM_A, studentId: 's1', status: RELATIONSHIP_STATUS.ACTIVE,
    });
    const idToken = await mintStudentIdToken(uid);

    const result = await handleMintLearningHubHandoffRequest({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A }, deps: baseDeps() });
    const redeemed = await redeemHandoffToken(db, result.body.tokenId, nowMs + 1000);
    assert.equal(redeemed.learnerProfileId, 'lp-new');
    assert.equal(redeemed.connectionStatus, undefined);
  });

  test('cross-classroom isolation: a session link in classroom A grants no handoff for classroom B', async () => {
    const uid = 'device-uid-6';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    await db.collection('classrooms').doc('handoff-classroom-b').set({ ownerUid: 't2', memberUids: ['t2'], teams: [] });
    const idToken = await mintStudentIdToken(uid);

    const result = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: 'handoff-classroom-b' },
      deps: baseDeps(),
    });
    assert.deepEqual(result.body, { ok: false, error: 'not_joined' });
  });

  test('RATE LIMIT: a single uid exhausting its mint budget gets 429, a different uid is unaffected', async () => {
    const uid = 'device-uid-ratelimited';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    const idToken = await mintStudentIdToken(uid);

    for (let i = 0; i < RATE_LIMITS.mintLearningHubHandoff.maxAttempts; i++) {
      // eslint-disable-next-line no-await-in-loop
      const r = await handleMintLearningHubHandoffRequest({
        authorizationHeader: `Bearer ${idToken}`,
        body: { classroomId: CLASSROOM_A },
        deps: baseDeps(),
      });
      assert.notEqual(r.httpStatus, 429, `attempt ${i} should not be rate limited yet`);
    }
    const overBudget = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${idToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(overBudget.httpStatus, 429);
    assert.equal(overBudget.body.error, 'rate_limited');

    const otherUid = 'device-uid-unaffected';
    await seedSessionLink(CLASSROOM_A, otherUid, 's2');
    const otherIdToken = await mintStudentIdToken(otherUid);
    const otherResult = await handleMintLearningHubHandoffRequest({
      authorizationHeader: `Bearer ${otherIdToken}`,
      body: { classroomId: CLASSROOM_A },
      deps: baseDeps(),
    });
    assert.equal(otherResult.httpStatus, 200);
    assert.equal(otherResult.body.ok, true);
  });

  test('every minted token is unique across repeated calls from the same device', async () => {
    const uid = 'device-uid-multi';
    await seedSessionLink(CLASSROOM_A, uid, 's1');
    const idToken = await mintStudentIdToken(uid);

    const first = await handleMintLearningHubHandoffRequest({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A }, deps: baseDeps() });
    const second = await handleMintLearningHubHandoffRequest({ authorizationHeader: `Bearer ${idToken}`, body: { classroomId: CLASSROOM_A }, deps: baseDeps() });
    assert.notEqual(first.body.tokenId, second.body.tokenId);
  });
});
