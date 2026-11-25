/**
 * tests/functions/getAchievementsForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getAchievementsForLearnerEndpoint.js — mirrors
 * tests/functions/verifyLearnerConnectionEndpoint.test.js's own harness
 * conventions (same emulator project, same mintEmulatorIdToken helper,
 * same injected-resolver pattern for the not-yet-real-in-this-sandbox
 * cross-project ownership check).
 *
 * Requires the Firestore + Auth emulators running (`firebase
 * emulators:start --only firestore,auth --project
 * demo-classmate-bridge-test-endpoint`).
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { mintEmulatorIdToken } from './emulatorAuthHelpers.js';
import { handleGetAchievementsForLearnerRequest } from '../../functions/src/getAchievementsForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'achievements-endpoint-test-lh-uid';

const CLASSROOM_A = 'achievements-classroom-a';
const STUDENT_A1 = 'achievements-student-a1';
const STUDENT_A2 = 'achievements-student-a2';
const LEARNER_1 = 'achievements-learner-1';
const LEARNER_2 = 'achievements-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'achievements-endpoint-tests');
  db = getFirestore(app);
  validBearerToken = `Bearer ${await mintEmulatorIdToken({ authEmulatorHost: AUTH_EMULATOR_HOST, projectId: PROJECT_ID, uid: REAL_LEARNING_HUB_UID })}`;
});

after(async () => {
  await app.delete();
});

async function wipe(collectionPath) {
  const snap = await db.collection(collectionPath).get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
}

async function seedClassroom(classroomId, students) {
  await db.doc(`classrooms/${classroomId}`).set({
    ownerUid: 'achievements-teacher',
    memberUids: ['achievements-teacher'],
    teams: [{ id: 't1', name: 'Team', students }],
  });
}

async function seedActiveRelationship(learnerProfileId, classroomId, studentId) {
  await db.doc(`learnerClassroomRelationships/${learnerProfileId}_${classroomId}`).set({
    learnerProfileId,
    classroomId,
    studentId,
    status: 'ACTIVE',
    createdAt: 'now',
    updatedAt: 'now',
  });
}

function ownershipResolverFor(trustedUid, trustedLearnerProfileId) {
  return async (uid, learnerProfileId) => uid === trustedUid && learnerProfileId === trustedLearnerProfileId;
}

beforeEach(async () => {
  await Promise.all([wipe('classrooms'), wipe('learnerClassroomRelationships')]);
  await seedClassroom(CLASSROOM_A, [
    { id: STUDENT_A1, name: 'Student One', badges: ['Helper', 'Team Player'] },
    { id: STUDENT_A2, name: 'Student Two', badges: [] },
  ]);
});

// --------------------------------------------------------------------
// Authentication
// --------------------------------------------------------------------

test('missing Authorization header -> 401 unauthenticated', async () => {
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'unauthenticated');
});

test('malformed Authorization header (no "Bearer " prefix) -> 401', async () => {
  const { httpStatus } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: 'Basic sometoken',
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
});

test('invalid/garbage token -> 401', async () => {
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: 'Bearer garbage-not-a-real-token',
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.error, 'unauthenticated');
});

test('a valid token authenticates successfully (proven by reaching past the 401 gate into request validation)', async () => {
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { classroomId: CLASSROOM_A }, // deliberately missing learnerProfileId
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

// --------------------------------------------------------------------
// Request validation
// --------------------------------------------------------------------

test('missing learnerProfileId -> 400 invalid_request', async () => {
  const { httpStatus } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
});

test('missing classroomId -> 400 invalid_request', async () => {
  const { httpStatus } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1 },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
});

test('malformed body (array instead of object) -> 400 invalid_request', async () => {
  const { httpStatus } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: ['not', 'an', 'object'],
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
});

test('a request that includes a studentId field is rejected outright, even if every other field is valid (studentId injection attempt)', async () => {
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1 },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('an unexpected extra field -> 400 invalid_request', async () => {
  const { httpStatus } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, extra: 'nope' },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
});

// --------------------------------------------------------------------
// Identity binding
// --------------------------------------------------------------------

test('PRODUCTION DEFAULT: even a fully authenticated, well-formed request with an ACTIVE relationship cannot read achievements today — the real ownership resolver always fails closed in this sandbox', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db }, // no override — exercises the REAL functions/src/learnerProfileOwnership.js
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'achievements_unavailable');
});

test('SECURITY PROOF: Caller A cannot read Learner B\'s achievements even with an injected resolver that only trusts a DIFFERENT uid for that profile', async () => {
  await seedActiveRelationship(LEARNER_2, CLASSROOM_A, STUDENT_A1);
  const resolverThatOnlyTrustsSomeoneElse = ownershipResolverFor('a-completely-different-uid', LEARNER_2);
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken, // authenticated as REAL_LEARNING_HUB_UID
    body: { learnerProfileId: LEARNER_2, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: resolverThatOnlyTrustsSomeoneElse },
  });
  assert.equal(body.ok, false);
});

test('an ownership resolver throwing an error is treated as "not owned", not as an unhandled crash', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearnerProfileOwnership: async () => { throw new Error('simulated cross-project lookup failure'); },
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
});

// --------------------------------------------------------------------
// Relationship resolution — no relationship, no studentId input ever
// --------------------------------------------------------------------

test('no relationship document at all -> generic failure, never a distinguishable 404', async () => {
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
});

test('a PENDING (not yet ACTIVE) relationship cannot read achievements', async () => {
  await db.doc(`learnerClassroomRelationships/${LEARNER_1}_${CLASSROOM_A}`).set({
    learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: null, status: 'PENDING', createdAt: 'now',
  });
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('a REVOKED relationship cannot read achievements even though it once had a studentId', async () => {
  await db.doc(`learnerClassroomRelationships/${LEARNER_1}_${CLASSROOM_A}`).set({
    learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1, status: 'REVOKED', createdAt: 'now',
  });
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('an ACTIVE relationship recorded for a DIFFERENT classroomId than requested cannot be used cross-classroom', async () => {
  await db.doc(`learnerClassroomRelationships/${LEARNER_1}_wrong-classroom`).set({
    learnerProfileId: LEARNER_1, classroomId: 'wrong-classroom', studentId: STUDENT_A1, status: 'ACTIVE', createdAt: 'now',
  });
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

// --------------------------------------------------------------------
// The real projection — success path
// --------------------------------------------------------------------

test('with an ACTIVE relationship and a trusting resolver, the caller\'s own badges are returned, label/id only, no earnedOn', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.achievements, [
    { id: 'Helper', label: 'Helper', earnedOn: null },
    { id: 'Team Player', label: 'Team Player', earnedOn: null },
  ]);
});

test('a student with zero badges gets an empty array, not a failure', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A2);
  const { httpStatus, body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.achievements, []);
});

test('SECURITY PROOF: the response never contains any OTHER student\'s badges, even though they live in the same classroom document', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A2);
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, true);
  const labels = body.achievements.map((a) => a.label);
  assert.ok(!labels.includes('Helper'), 'Student A1\'s "Helper" badge must never appear when the caller is bound to Student A2');
  assert.ok(!labels.includes('Team Player'));
});

test('a classroom document that no longer exists -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, 'ghost-classroom', STUDENT_A1);
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: 'ghost-classroom' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('a studentId resolved from the relationship that no longer matches any student in the classroom (e.g. removed from roster) -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, 'no-longer-a-real-student');
  const { body } = await handleGetAchievementsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('adminDb is a required dependency — the endpoint refuses to guess/default a Firestore instance', async () => {
  await assert.rejects(() =>
    handleGetAchievementsForLearnerRequest({
      authorizationHeader: validBearerToken,
      body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
      deps: {},
    })
  );
});
