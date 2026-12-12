/**
 * tests/functions/getStudentTimelineForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getStudentTimelineForLearnerEndpoint.js — same harness
 * conventions as getStandingsForLearnerEndpoint.test.js /
 * getAchievementsForLearnerEndpoint.test.js.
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
import { handleGetStudentTimelineForLearnerRequest } from '../../functions/src/getStudentTimelineForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'timeline-endpoint-test-lh-uid';

const CLASSROOM_A = 'timeline-classroom-a';
const STUDENT_A1 = 'timeline-student-a1';
const STUDENT_A2 = 'timeline-student-a2';
const LEARNER_1 = 'timeline-learner-1';
const LEARNER_2 = 'timeline-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'timeline-endpoint-tests');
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
    ownerUid: 'timeline-teacher',
    memberUids: ['timeline-teacher'],
    teams: [{ id: 't1', name: 'Team', students: [{ id: STUDENT_A1, name: 'Student One' }, { id: STUDENT_A2, name: 'Student Two' }] }],
    studentEvents: [
      { id: 'evt-a1-old', studentId: STUDENT_A1, classroomId, type: 'star_awarded', category: 'Recognition', title: 'You earned a star!', message: 'Great job.', payload: {}, createdAt: '2026-11-01T00:00:00.000Z', readAt: null },
      { id: 'evt-a1-new', studentId: STUDENT_A1, classroomId, type: 'badge_awarded', category: 'Recognition', title: 'You earned a badge!', message: 'Helper badge.', payload: { badgeName: 'Helper' }, createdAt: '2026-12-01T00:00:00.000Z', readAt: null },
      { id: 'evt-a2', studentId: STUDENT_A2, classroomId, type: 'star_awarded', category: 'Recognition', title: 'You earned a star!', message: 'Nice work.', payload: {}, createdAt: '2026-11-15T00:00:00.000Z', readAt: null },
    ],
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
  await Promise.all([wipe('classrooms'), wipe('learnerClassroomRelationships')]);
  await seedClassroom(CLASSROOM_A);
});

test('missing Authorization header -> 401 unauthenticated', async () => {
  const { httpStatus, body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.error, 'unauthenticated');
});

test('a studentId injection attempt is rejected outright', async () => {
  const { httpStatus, body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1 },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('PRODUCTION DEFAULT: the real ownership resolver always fails closed in this sandbox', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(body.ok, false);
  assert.equal(body.error, 'timeline_unavailable');
});

test('returns the caller\'s own events, newest first, with title/message unchanged ("self" viewer copy)', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, true);
  assert.equal(body.events.length, 2);
  assert.equal(body.events[0].id, 'evt-a1-new'); // newest first
  assert.equal(body.events[0].title, 'You earned a badge!');
  assert.equal(body.events[1].id, 'evt-a1-old');
  // Field minimization: no payload/readAt/studentId/classroomId leak.
  assert.deepEqual(Object.keys(body.events[0]).sort(), ['category', 'createdAt', 'id', 'message', 'title', 'type']);
});

test('SECURITY PROOF: a different student\'s events never appear, even though they live in the same studentEvents array', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  const ids = body.events.map((e) => e.id);
  assert.ok(!ids.includes('evt-a2'), 'Student A2\'s own event must never appear when the caller is bound to Student A1');
});

test('a student with zero events gets an empty array, not a failure', async () => {
  await db.doc(`classrooms/${CLASSROOM_A}`).update({ studentEvents: [] });
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, true);
  assert.deepEqual(body.events, []);
});

test('a classroom document that no longer exists -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, 'ghost-classroom', STUDENT_A1);
  const { body } = await handleGetStudentTimelineForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: 'ghost-classroom' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('adminDb is a required dependency', async () => {
  await assert.rejects(() =>
    handleGetStudentTimelineForLearnerRequest({
      authorizationHeader: validBearerToken,
      body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
      deps: {},
    })
  );
});
