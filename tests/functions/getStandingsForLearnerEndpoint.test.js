/**
 * tests/functions/getStandingsForLearnerEndpoint.test.js
 *
 * Real emulator tests (Firestore + Auth) for
 * functions/src/getStandingsForLearnerEndpoint.js — mirrors
 * tests/functions/getAchievementsForLearnerEndpoint.test.js's own
 * harness conventions exactly (same emulator project, same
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
import { handleGetStandingsForLearnerRequest } from '../../functions/src/getStandingsForLearnerEndpoint.js';

const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const PROJECT_ID = 'demo-classmate-bridge-test-endpoint';

let app;
let db;
let validBearerToken;
const REAL_LEARNING_HUB_UID = 'standings-endpoint-test-lh-uid';

const CLASSROOM_A = 'standings-classroom-a';
const TEAM_1 = 't1';
const TEAM_2 = 't2';
const STUDENT_A1 = 'standings-student-a1';
const STUDENT_A2 = 'standings-student-a2';
const STUDENT_B1 = 'standings-student-b1';
const LEARNER_1 = 'standings-learner-1';
const LEARNER_2 = 'standings-learner-2';

before(async () => {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.LEARNING_HUB_FIREBASE_PROJECT_ID = PROJECT_ID;
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'standings-endpoint-tests');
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

function studentWithHistory(id, name, points) {
  return {
    id,
    name,
    score: points,
    badges: [],
    history: points > 0 ? [{ id: `${id}-pts`, kind: 'points', delta: points, recordedAt: '2026-12-01T00:00:00.000Z' }] : [],
  };
}

async function seedClassroom(classroomId) {
  await db.doc(`classrooms/${classroomId}`).set({
    ownerUid: 'standings-teacher',
    memberUids: ['standings-teacher'],
    currentScoringPeriodStartedAt: '2026-11-01T00:00:00.000Z',
    teams: [
      { id: TEAM_1, name: 'Team Falcons', students: [studentWithHistory(STUDENT_A1, 'Student One', 5), studentWithHistory(STUDENT_A2, 'Student Two', 2)] },
      { id: TEAM_2, name: 'Team Tigers', students: [studentWithHistory(STUDENT_B1, 'Student Three', 1)] },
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
// Authentication / request validation (same gates as every sibling
// endpoint — kept short since the shared behavior is already proven
// exhaustively by getAchievementsForLearnerEndpoint.test.js)
// --------------------------------------------------------------------

test('missing Authorization header -> 401 unauthenticated', async () => {
  const { httpStatus, body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: undefined,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 401);
  assert.equal(body.error, 'unauthenticated');
});

test('a request that includes a studentId field is rejected outright (studentId injection attempt)', async () => {
  const { httpStatus, body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1 },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
  assert.equal(body.error, 'invalid_request');
});

test('missing classroomId -> 400 invalid_request', async () => {
  const { httpStatus } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1 },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 400);
});

// --------------------------------------------------------------------
// Identity binding / relationship resolution
// --------------------------------------------------------------------

test('PRODUCTION DEFAULT: the real ownership resolver always fails closed in this sandbox', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'standings_unavailable');
});

test('SECURITY PROOF: Caller A cannot read Learner B\'s standings even with a resolver that only trusts a different uid', async () => {
  await seedActiveRelationship(LEARNER_2, CLASSROOM_A, STUDENT_A1);
  const { body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_2, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor('someone-else', LEARNER_2) },
  });
  assert.equal(body.ok, false);
});

test('a REVOKED relationship cannot read standings', async () => {
  await db.doc(`learnerClassroomRelationships/${LEARNER_1}_${CLASSROOM_A}`).set({
    learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A, studentId: STUDENT_A1, status: 'REVOKED', createdAt: 'now',
  });
  const { body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

// --------------------------------------------------------------------
// The real projection — success path
// --------------------------------------------------------------------

test('returns every real team ranked, and the caller\'s OWN entry only — never a teammate\'s row', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A1);
  const { httpStatus, body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(httpStatus, 200);
  assert.equal(body.ok, true);

  // Every real team present, "Ungrouped" excluded, ranked highest-first.
  const teamNames = body.standings.teams.map((t) => t.teamName);
  assert.deepEqual(teamNames, ['Team Falcons', 'Team Tigers']);
  assert.ok(!teamNames.includes('Ungrouped'));
  assert.equal(body.standings.teams[0].rank, 1);
  assert.equal(body.standings.teams[0].score, 7); // 5 + 2

  // The caller's own row, and ONLY the caller's own row.
  assert.equal(body.standings.student.studentId, STUDENT_A1);
  assert.equal(body.standings.student.score, 5);
  assert.equal(body.standings.student.teamId, TEAM_1);
  assert.equal(body.standings.student.teamName, 'Team Falcons');
  assert.equal(body.standings.student.isUngroupedTeam, false);
});

test('SECURITY PROOF: no individual teammate score/name ever appears anywhere in the response for a different student bound to the caller', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, STUDENT_A2);
  const { body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.standings.student.studentId, STUDENT_A2);
  assert.equal(body.standings.student.score, 2);
  const serialized = JSON.stringify(body.standings);
  assert.ok(!serialized.includes(STUDENT_A1), 'a teammate\'s own studentId must never appear in the response');
  assert.ok(!serialized.includes('Student One'), 'a teammate\'s own name must never appear in the response');
});

test('a student in the "Ungrouped" team is still returned their own standing, flagged, and excluded from the team leaderboard', async () => {
  await db.doc(`classrooms/${CLASSROOM_A}`).update({
    teams: [
      { id: TEAM_1, name: 'Team Falcons', students: [studentWithHistory(STUDENT_A1, 'Student One', 5)] },
      { id: 'ungrouped', name: 'Ungrouped', isUngrouped: true, students: [studentWithHistory('ungrouped-student', 'Loner', 3)] },
    ],
  });
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, 'ungrouped-student');
  const { body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, true);
  assert.equal(body.standings.student.isUngroupedTeam, true);
  assert.equal(body.standings.teams.length, 1); // only the real team
});

test('a classroom document that no longer exists -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, 'ghost-classroom', STUDENT_A1);
  const { body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: 'ghost-classroom' },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('a studentId resolved from the relationship that no longer matches any student in the classroom -> generic failure', async () => {
  await seedActiveRelationship(LEARNER_1, CLASSROOM_A, 'no-longer-a-real-student');
  const { body } = await handleGetStandingsForLearnerRequest({
    authorizationHeader: validBearerToken,
    body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
    deps: { adminDb: db, verifyLearnerProfileOwnership: ownershipResolverFor(REAL_LEARNING_HUB_UID, LEARNER_1) },
  });
  assert.equal(body.ok, false);
});

test('adminDb is a required dependency', async () => {
  await assert.rejects(() =>
    handleGetStandingsForLearnerRequest({
      authorizationHeader: validBearerToken,
      body: { learnerProfileId: LEARNER_1, classroomId: CLASSROOM_A },
      deps: {},
    })
  );
});
