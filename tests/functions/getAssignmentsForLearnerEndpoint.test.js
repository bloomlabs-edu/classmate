/**
 * tests/functions/getAssignmentsForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getAssignmentsForLearnerEndpoint.js — mirrors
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
import { handleGetAssignmentsForLearnerRequest } from '../../functions/src/getAssignmentsForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'assignments-endpoint-test-lh-uid';

const CLASSROOM_A = 'assignments-classroom-a';
const TEAM_1 = 't1';
const STUDENT_A1 = 'assignments-student-a1';
const STUDENT_A2 = 'assignments-student-a2';
const LEARNER_1 = 'assignments-learner-1';
const LEARNER_2 = 'assignments-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'assignments-endpoint-tests');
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
    ownerUid: 'assignments-teacher',
    memberUids: ['assignments-teacher'],
    teams: [
      { id: TEAM_1, name: 'Team Falcons', students: [{ id: STUDENT_A1, name: 'Student One' }, { id: STUDENT_A2, name: 'Student Two' }] },
    ],
    assignmentConfig: {
      categories: [{ id: 'cat1', name: 'Worksheets', aspects: [{ id: 'a1', name: 'Accuracy' }] }],
    },
    assignments: [
      {
        id: 'asg1', categoryId: 'cat1', title: 'Fractions Worksheet', description: 'Practice fractions',
        givenDate: '2026-01-01', dueDate: '2026-01-08', code: 'W-001',
        records: [
          { studentId: STUDENT_A1, ratings: { a1: 'met' }, completionStatus: 'done', updatedAt: '2026-01-09T00:00:00.000Z' },
          { studentId: STUDENT_A2, ratings: {}, completionStatus: 'not_recorded', updatedAt: '2026-01-02T00:00:00.000Z' },
        ],
      },
    ],
    assignmentCheckpoints: [
      { id: 'ck1', assignmentId: 'asg1', order: 0, records: [{ studentId: STUDENT_A1, submissionStatus: 'submitted', reviewStatus: 'complete' }] },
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

// --------------------------------------------------------------------
// Authentication / request validation
// --------------------------------------------------------------------

test('missing Authorization header -> 401 unauthenticated', async () => {
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.error, 'unauthenticated');
});

test('a request that includes a studentId field is rejected outright (studentId injection attempt)', async () => {
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1 },
    deps: { adminDb: db, verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('missing classroomId -> 400 invalid_request', async () => {
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1 },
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
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_2),
    },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'assignments_unavailable');
});

test('no ACTIVE relationship -> generic failure', async () => {
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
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

test('a real request returns ONLY this student\'s own assignment records and ratings, never another student\'s', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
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
  assert.equal(body.assignments.length, 1);
  const [entry] = body.assignments;
  assert.equal(entry.assignmentId, 'asg1');
  assert.equal(entry.title, 'Fractions Worksheet');
  assert.equal(entry.dueDate, '2026-01-08');
  assert.equal(entry.status, 'complete');
  assert.equal(entry.completionStatus, 'done');
  assert.deepEqual(entry.checkpointProgress, { totalCount: 1, submittedCount: 1, completeCount: 1 });
  assert.equal(body.summary.completeCount, 1);

  // Explicit cross-student leak proof.
  assert.ok(!JSON.stringify(body).includes(STUDENT_A2));
});

test('a student with zero assignment records gets an honest empty list and zeroed summary, not a crash', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, 'genuinely-unrecorded-student');
  // Give this "student" a roster seat so the roster check passes, but no assignment record exists for them.
  await db.doc(`classrooms/${CLASSROOM_A}`).update({
    'teams': [
      { id: TEAM_1, name: 'Team Falcons', students: [{ id: STUDENT_A1, name: 'Student One' }, { id: 'genuinely-unrecorded-student', name: 'Student Three' }] },
    ],
  });
  const { httpStatus, body } = await handleGetAssignmentsForLearnerRequest({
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
  assert.deepEqual(body.assignments, []);
  assert.deepEqual(body.summary, { inProgressCount: 0, needsAttentionCount: 0, completeCount: 0 });
});

test('response shape is explicit field-by-field per entry', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetAssignmentsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: {
      adminDb: db,
      verifyLearningHubIdToken: async () => REAL_LEARNING_HUB_UID,
      verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1),
    },
  });
  const [entry] = body.assignments;
  assert.deepEqual(Object.keys(entry).sort(), [
    'assignmentId', 'categoryId', 'categoryName', 'checkpointProgress', 'code', 'completionStatus',
    'description', 'dueDate', 'givenDate', 'ratings', 'status', 'teacherNote', 'title', 'updatedAt',
  ].sort());
});
