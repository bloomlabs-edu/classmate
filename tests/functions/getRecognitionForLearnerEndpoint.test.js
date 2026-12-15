/**
 * tests/functions/getRecognitionForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getRecognitionForLearnerEndpoint.js — mirrors
 * tests/functions/getStandingsForLearnerEndpoint.test.js's own harness
 * conventions exactly (same emulator project shape, same
 * mintEmulatorIdToken helper, same injected-resolver pattern).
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
import { handleGetRecognitionForLearnerRequest } from '../../functions/src/getRecognitionForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'recognition-endpoint-test-lh-uid';

const CLASSROOM_A = 'recognition-classroom-a';
const TEAM_1 = 't1';
const TEAM_2 = 't2';
const STUDENT_A1 = 'recognition-student-a1'; // high stars + notebook completion + streak
const STUDENT_A2 = 'recognition-student-a2'; // low activity
const STUDENT_B1 = 'recognition-student-b1';
const LEARNER_1 = 'recognition-learner-1';
const LEARNER_2 = 'recognition-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'recognition-endpoint-tests');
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

function studentWithHistory(id, name, points, recordedAt = '2026-12-01T00:00:00.000Z') {
  return {
    id,
    name,
    score: points,
    badges: [],
    history: points > 0 ? [{ id: `${id}-pts`, kind: 'points', delta: points, recordedAt }] : [],
  };
}

async function seedClassroom(classroomId) {
  await db.doc(`classrooms/${classroomId}`).set({
    ownerUid: 'recognition-teacher',
    memberUids: ['recognition-teacher'],
    currentScoringPeriodStartedAt: '2026-11-01T00:00:00.000Z',
    notebookConfig: {
      subjects: [{ id: 'math', name: 'Math' }],
      notebookTypes: [{ id: 'nb1', subjectId: 'math', name: 'Classwork' }],
    },
    notebooks: {
      math: {
        nb1: {
          '2026-12-01': { [STUDENT_A1]: { submission: 'submitted', completion: 'complete' } },
          '2026-12-02': { [STUDENT_A1]: { submission: 'submitted', completion: 'complete' } },
        },
      },
    },
    teams: [
      {
        id: TEAM_1,
        name: 'Team Falcons',
        students: [
          studentWithHistory(STUDENT_A1, 'Student One', 10, '2026-12-01T00:00:00.000Z'),
          studentWithHistory(STUDENT_A2, 'Student Two', 1, '2026-12-01T00:00:00.000Z'),
        ],
      },
      { id: TEAM_2, name: 'Team Tigers', students: [studentWithHistory(STUDENT_B1, 'Student Three', 3, '2026-12-01T00:00:00.000Z')] },
      { id: 'ungrouped', name: 'Ungrouped', isUngrouped: true, students: [] },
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
  const { httpStatus, body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week' },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.error, 'unauthenticated');
});

test('a request that includes a studentId field is rejected outright (studentId injection attempt)', async () => {
  const { httpStatus, body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week', studentId: STUDENT_A1 },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('missing classroomId -> 400 invalid_request', async () => {
  const { httpStatus } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, period: 'week' },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
});

test('missing period -> 400 invalid_request', async () => {
  const { httpStatus, body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('an invalid/unrecognized period value -> 400 invalid_request (not silently coerced to a default)', async () => {
  const { httpStatus, body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'this_century' },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

// --------------------------------------------------------------------
// Identity binding / relationship resolution
// --------------------------------------------------------------------

test('PRODUCTION DEFAULT: the real ownership resolver always fails closed in this sandbox', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week' },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'recognition_unavailable');
});

test('SECURITY PROOF: Caller A cannot read Learner B\'s recognition data even with a resolver that only trusts a different uid', async () => {
  await seedActiveRelationship(LEARNER_2, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_2, classroomId: CLASSROOM_A, period: 'week' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor('someone-else', LEARNER_2) },
  });
  assert.equal(body.ok, false);
});

test('a REVOKED relationship cannot read recognition data', async () => {
  await db.doc(`learnerClassroomRelationships/${LEARNER_1}_${CLASSROOM_A}`).set({
    learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1, status: 'REVOKED', createdAt: 'now',
  });
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('a classroom document that no longer exists -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, 'ghost-classroom', STUDENT_A1);
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: 'ghost-classroom', period: 'week' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('a studentId resolved from the relationship that no longer matches any student in the classroom -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, 'no-longer-a-real-student');
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('adminDb is a required dependency', async () => {
  await assert.rejects(() =>
    handleGetRecognitionForLearnerRequest({
      authorizationHeader: validBearerToken,
      body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week' },
      deps: {},
    })
  );
});

// --------------------------------------------------------------------
// The real projection — success path
// --------------------------------------------------------------------

test('"week" returns all 5 categories; "all_time" omits Biggest Climber (not a supported period for it)', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const deps = { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) };

  const week = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'week' },
    deps,
  });
  assert.equal(week.body.ok, true);
  assert.equal(week.body.period, 'week');
  assert.deepEqual(
    week.body.categories.map((c) => c.categoryId).sort(),
    ['biggest_climber', 'longest_streak', 'notebook_champion', 'star_performer', 'team_champion'].sort(),
  );

  const allTime = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'all_time' },
    deps,
  });
  assert.equal(allTime.body.ok, true);
  assert.deepEqual(
    allTime.body.categories.map((c) => c.categoryId).sort(),
    ['longest_streak', 'notebook_champion', 'star_performer', 'team_champion'].sort(),
  );
});

test('viewerStudentId reflects the caller\'s own resolved identity, and the Star Performer winner is the real top scorer', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'all_time' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.viewerStudentId, STUDENT_A1);

  const starPerformer = body.categories.find((c) => c.categoryId === 'star_performer');
  assert.equal(starPerformer.label, 'Star Performer');
  assert.equal(starPerformer.winners.length, 1);
  assert.equal(starPerformer.winners[0].studentId, STUDENT_A1); // 10 stars, the real top scorer
  // Full classroom-wide leaderboard IS expected here (unlike Standings'
  // own-row-only field) — this mirrors ClassMate's own live Recognition
  // screen, which already shows every classmate's name/rank for every
  // category (see this endpoint's own header comment).
  assert.ok(starPerformer.leaderboard.some((e) => e.studentId === STUDENT_A2));
  assert.ok(starPerformer.leaderboard.some((e) => e.studentId === STUDENT_B1));
});

test('Team Champion leaderboard includes "Ungrouped" as a real entry — matches the real getTeamRankInRange, which never filters it (unlike live Team Standings)', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'all_time' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  const teamChampion = body.categories.find((c) => c.categoryId === 'team_champion');
  assert.ok(teamChampion.leaderboard.some((e) => e.teamId === 'ungrouped'));
});

test('Notebook Champion and Longest Streak reflect this classroom\'s own activity (legacy Notebook Register), not the Checkpoint system', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'all_time' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  const notebookChampion = body.categories.find((c) => c.categoryId === 'notebook_champion');
  const winner = notebookChampion.winners.find((e) => e.studentId === STUDENT_A1);
  assert.ok(winner);
  assert.equal(winner.completionPercent, 100);
  // Student Two/Three have zero Register entries -> excluded entirely, never shown at a misleading 0%.
  assert.ok(!notebookChampion.leaderboard.some((e) => e.studentId === STUDENT_A2));
});

test('two different callers bound to different students in the same classroom see the same shared leaderboard but a different viewerStudentId', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  await seedActiveRelationship(LEARNER_2, CLASSROOM_A, STUDENT_A2);

  const asLearner1 = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, period: 'all_time' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  const asLearner2 = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_2, classroomId: CLASSROOM_A, period: 'all_time' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_2) },
  });

  assert.equal(asLearner1.body.viewerStudentId, STUDENT_A1);
  assert.equal(asLearner2.body.viewerStudentId, STUDENT_A2);

  const starPerformer1 = asLearner1.body.categories.find((c) => c.categoryId === 'star_performer').leaderboard;
  const starPerformer2 = asLearner2.body.categories.find((c) => c.categoryId === 'star_performer').leaderboard;
  assert.deepEqual(starPerformer1, starPerformer2); // same classroom-wide leaderboard regardless of who's asking
});

test('an empty/brand-new classroom crowns nobody Star Performer (winning value must be > 0), and renders no error', async () => {
  const emptyClassroom = 'recognition-classroom-empty';
  await db.doc(`classrooms/${emptyClassroom}`).set({
    ownerUid: 'teacher', memberUids: ['teacher'],
    teams: [{ id: 't1', name: 'Solo', students: [{ id: 'zed', name: 'Zed', score: 0, badges: [], history: [] }] }],
  });
  await seedActiveRelationship(LEARNER_1, emptyClassroom, 'zed');
  const { body } = await handleGetRecognitionForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: emptyClassroom, period: 'all_time' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, true);
  const starPerformer = body.categories.find((c) => c.categoryId === 'star_performer');
  assert.deepEqual(starPerformer.winners, []);
});
