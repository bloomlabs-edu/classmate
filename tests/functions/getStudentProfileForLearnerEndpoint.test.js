/**
 * tests/functions/getStudentProfileForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getStudentProfileForLearnerEndpoint.js — mirrors
 * tests/functions/getAssignmentsForLearnerEndpoint.test.js's own harness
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
import { handleGetStudentProfileForLearnerRequest } from '../../functions/src/getStudentProfileForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'profile-endpoint-test-lh-uid';

const CLASSROOM_A = 'profile-classroom-a';
const TEAM_1 = 't1';
const STUDENT_A1 = 'profile-student-a1';
const STUDENT_A2 = 'profile-student-a2';
const LEARNER_1 = 'profile-learner-1';
const LEARNER_2 = 'profile-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'profile-endpoint-tests');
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
    ownerUid: 'profile-teacher',
    memberUids: ['profile-teacher'],
    classroomName: 'Room 7C',
    teams: [
      {
        id: TEAM_1,
        name: 'Team Falcons',
        isUngrouped: false,
        students: [
          {
            id: STUDENT_A1,
            name: 'Cara',
            bucket: 'yellow',
            badges: ['Great Listener'],
            history: [
              { kind: 'points', delta: 5, recordedAt: '2026-12-01T09:00:00.000Z' },
              { kind: 'points', delta: -1, recordedAt: '2026-12-02T09:00:00.000Z' },
            ],
          },
          { id: STUDENT_A2, name: 'Dev', bucket: 'green', badges: [], history: [] },
        ],
      },
    ],
    notebookConfig: { subjects: [], notebookTypes: [] },
    notebooks: {},
    assignmentConfig: { categories: [{ id: 'cat1', name: 'Worksheets', aspects: [{ id: 'a1', name: 'Accuracy' }] }] },
    assignments: [
      {
        id: 'asg1', categoryId: 'cat1', title: 'Fractions Worksheet',
        givenDate: '2026-01-01', dueDate: '2026-01-08', code: 'W-001',
        records: [{ studentId: STUDENT_A1, ratings: { a1: 'met' }, completionStatus: 'done', updatedAt: '2026-01-09T00:00:00.000Z' }],
      },
    ],
    assignmentCheckpoints: [],
    studentEvents: [
      { id: 'ev1', studentId: STUDENT_A1, type: 'badge_awarded', title: 'New badge!', message: 'You earned "Great Listener".', createdAt: '2026-12-10T09:00:00.000Z' },
      { id: 'ev2', studentId: STUDENT_A2, type: 'badge_awarded', title: 'Not yours', message: 'Should never appear for A1.', createdAt: '2026-12-11T09:00:00.000Z' },
    ],
  });
  await db.doc(`classrooms/${classroomId}/achievementEvents/evA1`).set({ studentId: STUDENT_A1, badgeFamily: 'weekly-standing', recognitionType: 'winning-team-member', awardedAt: '2026-12-01T00:00:00.000Z' });
  await db.doc(`classrooms/${classroomId}/achievementEvents/evA2`).set({ studentId: STUDENT_A2, badgeFamily: 'weekly-standing', recognitionType: 'winning-team-member', awardedAt: '2026-12-01T00:00:00.000Z' });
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
});

test('rejects a missing/malformed Authorization header with 401', async () => {
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(result.httpStatus, 401);
  assert.equal(result.body.ok, false);
});

test('rejects a request for a profile the caller does not own (ownership check runs server-side, never trusted from the client)', async () => {
  await seedClassroom(CLASSROOM_A);
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, 'some-other-learner') },
  });
  assert.equal(result.httpStatus, 200);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error, 'profile_unavailable');
});

test('a request with a client-supplied studentId field is rejected outright (strict allowlist)', async () => {
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1 },
    deps: { adminDb: db },
  });
  assert.equal(result.httpStatus, 400);
  assert.equal(result.body.error, 'invalid_request');
});

test('a real, ACTIVE relationship returns the full profile, every section reusing the already-built real projections', async () => {
  await seedClassroom(CLASSROOM_A);
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(result.httpStatus, 200);
  assert.equal(result.body.ok, true);

  const { profile, achievementBadges, notebookStatus, assignments, recentEvents } = result.body;
  assert.equal(profile.name, 'Cara');
  assert.equal(profile.classroomName, 'Room 7C');
  assert.equal(profile.groupName, 'Team Falcons');
  assert.equal(profile.bucket, 'yellow');
  assert.equal(profile.netScore, 4); // 5 - 1
  assert.equal(profile.totalStars, 5);
  assert.equal(profile.negativePoints, 1);
  assert.equal(profile.badgeCount, 1); // legacy student.badges[] count, never the Achievement Engine count
  assert.ok(Array.isArray(profile.weeklyNetPoints) && profile.weeklyNetPoints.length === 5);

  assert.equal(achievementBadges.length, 1);
  assert.equal(achievementBadges[0].recognitionType, 'winning-team-member');
  assert.equal(achievementBadges[0].level, 1);

  assert.ok(notebookStatus && typeof notebookStatus === 'object');

  assert.equal(assignments.entries.length, 1);
  assert.equal(assignments.entries[0].title, 'Fractions Worksheet');
  assert.equal(assignments.entries[0].completionStatus, 'done');

  assert.equal(recentEvents.length, 1);
  assert.equal(recentEvents[0].id, 'ev1');
});

test('SECURITY PROOF: the response never contains any OTHER student\'s achievement events, assignment records, or event-feed entries, even though they live in the same classroom document/subcollection', async () => {
  await seedClassroom(CLASSROOM_A);
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  const serialized = JSON.stringify(result.body);
  assert.ok(!serialized.includes(STUDENT_A2));
  assert.ok(!serialized.includes('Not yours'));
});

test('a caller correctly bound to a DIFFERENT student (A2) gets A2\'s own profile, never A1\'s', async () => {
  await seedClassroom(CLASSROOM_A);
  await seedActiveRelationship(LEARNER_2, CLASSROOM_A, STUDENT_A2);
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_2, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_2) },
  });
  assert.equal(result.body.ok, true);
  assert.equal(result.body.profile.name, 'Dev');
  assert.equal(result.body.profile.badgeCount, 0);
  assert.equal(result.body.assignments.entries.length, 0);
});

test('a student with zero history and zero assignment records gets an honest, complete-shape empty profile, never a crash (A2 still correctly sees their OWN one seeded event + one seeded achievement)', async () => {
  await seedClassroom(CLASSROOM_A);
  await seedActiveRelationship(LEARNER_2, CLASSROOM_A, STUDENT_A2);
  const result = await handleGetStudentProfileForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_2, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_2) },
  });
  assert.equal(result.body.ok, true);
  assert.equal(result.body.profile.netScore, 0);
  assert.equal(result.body.assignments.entries.length, 0);
  assert.equal(result.body.recentEvents.length, 1); // ev2 belongs to A2 itself
  assert.equal(result.body.achievementBadges.length, 1); // A2 does have one achievementEvent seeded
});
