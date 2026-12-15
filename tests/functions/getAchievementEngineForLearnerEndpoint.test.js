/**
 * tests/functions/getAchievementEngineForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getAchievementEngineForLearnerEndpoint.js — mirrors
 * tests/functions/getRecognitionForLearnerEndpoint.test.js's own harness
 * conventions exactly.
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
import { handleGetAchievementEngineForLearnerRequest } from '../../functions/src/getAchievementEngineForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'achievement-engine-endpoint-test-lh-uid';

const CLASSROOM_A = 'achievement-engine-classroom-a';
const TEAM_1 = 't1';
const STUDENT_A1 = 'achievement-engine-student-a1';
const STUDENT_A2 = 'achievement-engine-student-a2';
const LEARNER_1 = 'achievement-engine-learner-1';
const LEARNER_2 = 'achievement-engine-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'achievement-engine-endpoint-tests');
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

async function seedClassroom(classroomId) {
  await db.doc(`classrooms/${classroomId}`).set({
    ownerUid: 'achievement-engine-teacher',
    memberUids: ['achievement-engine-teacher'],
    teams: [
      { id: TEAM_1, name: 'Team Falcons', students: [{ id: STUDENT_A1, name: 'Student One' }, { id: STUDENT_A2, name: 'Student Two' }] },
    ],
  });
}

async function seedEvent(classroomId, eventId, fields) {
  await db.doc(`classrooms/${classroomId}/achievementEvents/${eventId}`).set({
    id: eventId,
    badgeFamily: 'weekly-standing',
    recognitionType: 'winning-team-member',
    cycleId: 'cycle1',
    cycleLabel: '2026-01-05',
    teamId: TEAM_1,
    teamName: 'Team Falcons',
    standing: 10,
    awardedAt: '2026-01-05T00:00:00.000Z',
    ...fields,
  });
}

async function seedActiveRelationship(learnerProfileId, classroomId, studentId) {
  await db.doc(`learnerClassroomRelationships/${learnerProfileId}_${classroomId}`).set({
    learnerProfileId, classroomId, studentId, status: 'ACTIVE', createdAt: 'now', updatedAt: 'now',
  });
}

function ownershipResolverFor(trustedUid, trustedLearnerProfileId) {
  return async (uid, learnerProfileId) => uid === trustedUid && learnerProfileId === trustedLearnerProfileId;
}

beforeEach(async () => {
  // Deleting the classrooms/{id} document does NOT delete its
  // achievementEvents subcollection in Firestore — wipe it explicitly,
  // or a prior test's seeded events leak into the next test.
  await wipe(`classrooms/${CLASSROOM_A}/achievementEvents`);
  await Promise.all([wipe('classrooms'), wipe('learnerClassroomRelationships')]);
  await seedClassroom(CLASSROOM_A);
});

// --------------------------------------------------------------------
// Authentication / request validation
// --------------------------------------------------------------------

test('missing Authorization header -> 401 unauthenticated', async () => {
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.error, 'unauthenticated');
});

test('a request that includes a studentId field is rejected outright (studentId injection attempt)', async () => {
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1 },
    deps: { adminDb: db, verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('missing learnerProfileId -> 400 invalid_request', async () => {
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('an unrecognised extra field is rejected outright', async () => {
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, somethingElse: 'x' },
    deps: { adminDb: db, verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

// --------------------------------------------------------------------
// Identity scoping / anti-oracle
// --------------------------------------------------------------------

test('a learnerProfileId the caller does not own -> generic failure, not a distinguishable error (anti-oracle)', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_2), // owns a DIFFERENT profile
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'achievement_engine_unavailable');
});

test('no ACTIVE relationship for this learnerProfileId/classroomId -> generic failure, same shape as every other rejection', async () => {
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'achievement_engine_unavailable');
});

test('a PENDING (not ACTIVE) relationship is rejected the same as no relationship at all', async () => {
  await db.doc(`learnerClassroomRelationships/${LEARNER_1}_${CLASSROOM_A}`).set({
    learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1, status: 'PENDING', createdAt: 'now', updatedAt: 'now',
  });
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
});

test('the server-resolved studentId no longer on the roster -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, 'not-on-roster');
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
});

test('a real request returns ONLY this student\'s own badges, never another student\'s — proven with two students holding different badge counts', async () => {
  await seedEvent(CLASSROOM_A, 'evt-a1-1', { studentId: STUDENT_A1, awardedAt: '2026-01-05T00:00:00.000Z' });
  await seedEvent(CLASSROOM_A, 'evt-a1-2', { studentId: STUDENT_A1, awardedAt: '2026-01-12T00:00:00.000Z' });
  await seedEvent(CLASSROOM_A, 'evt-a2-1', { studentId: STUDENT_A2, awardedAt: '2026-01-05T00:00:00.000Z' });
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);

  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });

  assert.equal(httpStatus, 200);
  assert.equal(body.ok, true);
  assert.equal(body.badges.length, 1);
  assert.equal(body.badges[0].level, 2); // student A1's own 2 events, never A2's 1
  assert.equal(body.badges[0].recognitionType, 'winning-team-member');
  assert.equal(body.badges[0].stage.id, 'starting-out');
  assert.equal(body.badges[0].nextMilestone, 5);

  // Explicit cross-student leak proof: nothing in the serialized response names the other student.
  assert.ok(!JSON.stringify(body).includes(STUDENT_A2));
});

test('a student with zero Achievement Events gets an honest empty array, not a crash', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.badges, []);
});

test('response shape is explicit field-by-field, never includes raw event internals (id, cycleId) beyond what the UI needs', async () => {
  await seedEvent(CLASSROOM_A, 'evt-a1-1', { studentId: STUDENT_A1 });
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetAchievementEngineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });
  const [badge] = body.badges;
  assert.deepEqual(Object.keys(badge).sort(), [
    'description', 'family', 'firstEarnedAt', 'historyCount', 'icon', 'lastEarnedAt', 'level', 'nextMilestone', 'recognitionType', 'stage', 'theme', 'title',
  ].sort());
});
