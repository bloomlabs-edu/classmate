/**
 * tests/functions/connectionStatusSync/onLearnerConnectionStatusChange.test.js
 *
 * Tests handleLearnerConnectionStatusChange() — the pure, testable
 * logic behind the Firestore trigger — against a real Firestore
 * emulator (for the outbox write it triggers) with a synthetic `change`
 * object standing in for the real onDocumentUpdated event shape
 * (before/after snapshots + after.updateTime + after.id), matching
 * this repo's own "extract pure/testable logic" convention.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { handleLearnerConnectionStatusChange } from '../../../functions/src/connectionStatusSync/onLearnerConnectionStatusChange.js';

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

let db;

before(() => {
  if (getApps().length === 0) {
    initializeApp({ projectId: 'demo-classmate-bridge-test-endpoint' });
  }
  db = getFirestore();
});

beforeEach(async () => {
  const snap = await db.collection('connectionStatusSyncOutbox').get();
  await Promise.all(snap.docs.map((doc) => doc.ref.delete()));
});

function fakeChange({ relationshipId, before, after, updateTimeSeconds = 1000, updateTimeNanos = 0 }) {
  return {
    before: { data: () => before },
    after: {
      data: () => after,
      id: relationshipId,
      updateTime: { seconds: updateTimeSeconds, nanoseconds: updateTimeNanos },
    },
  };
}

async function outboxEntries() {
  const snap = await db.collection('connectionStatusSyncOutbox').get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

test('PENDING -> ACTIVE: creates exactly one outbox entry with the correct deterministic id and fields', async () => {
  const change = fakeChange({
    relationshipId: 'learner-a_classroom-a',
    before: { status: 'PENDING', learnerProfileId: 'learner-a', classroomId: 'classroom-a' },
    after: { status: 'ACTIVE', learnerProfileId: 'learner-a', classroomId: 'classroom-a' },
    updateTimeSeconds: 2000,
    updateTimeNanos: 500,
  });
  await handleLearnerConnectionStatusChange(change, { adminDb: db });
  const entries = await outboxEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'learner-a_classroom-a_2000_500');
  assert.equal(entries[0].status, 'ACTIVE');
  assert.equal(entries[0].learnerProfileId, 'learner-a');
  assert.equal(entries[0].classroomId, 'classroom-a');
});

test('ACTIVE -> REVOKED: creates exactly one outbox entry', async () => {
  const change = fakeChange({
    relationshipId: 'learner-b_classroom-b',
    before: { status: 'ACTIVE', learnerProfileId: 'learner-b', classroomId: 'classroom-b' },
    after: { status: 'REVOKED', learnerProfileId: 'learner-b', classroomId: 'classroom-b' },
  });
  await handleLearnerConnectionStatusChange(change, { adminDb: db });
  const entries = await outboxEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'REVOKED');
});

test('PENDING -> REJECTED: creates NO outbox entry (deliberately out of scope -- Learning Hub has no local "rejected" concept today)', async () => {
  const change = fakeChange({
    relationshipId: 'learner-c_classroom-c',
    before: { status: 'PENDING', learnerProfileId: 'learner-c', classroomId: 'classroom-c' },
    after: { status: 'REJECTED', learnerProfileId: 'learner-c', classroomId: 'classroom-c' },
  });
  await handleLearnerConnectionStatusChange(change, { adminDb: db });
  assert.deepEqual(await outboxEntries(), []);
});

test('an unrelated field-only update, with status unchanged, creates NO outbox entry', async () => {
  const change = fakeChange({
    relationshipId: 'learner-d_classroom-d',
    before: { status: 'ACTIVE', learnerProfileId: 'learner-d', classroomId: 'classroom-d', studentId: 'old' },
    after: { status: 'ACTIVE', learnerProfileId: 'learner-d', classroomId: 'classroom-d', studentId: 'old' },
  });
  await handleLearnerConnectionStatusChange(change, { adminDb: db });
  assert.deepEqual(await outboxEntries(), []);
});

test('DUPLICATE TRIGGER DELIVERY: invoking the handler twice for the IDENTICAL change (same relationshipId, same updateTime) creates only one outbox entry, never two', async () => {
  const change = fakeChange({
    relationshipId: 'learner-e_classroom-e',
    before: { status: 'PENDING', learnerProfileId: 'learner-e', classroomId: 'classroom-e' },
    after: { status: 'ACTIVE', learnerProfileId: 'learner-e', classroomId: 'classroom-e' },
    updateTimeSeconds: 3000,
    updateTimeNanos: 7,
  });
  await handleLearnerConnectionStatusChange(change, { adminDb: db });
  await handleLearnerConnectionStatusChange(change, { adminDb: db }); // Eventarc at-least-once redelivery, simulated
  const entries = await outboxEntries();
  assert.equal(entries.length, 1, 'a redelivered identical event must resolve to the SAME single outbox document, never a duplicate');
});

test('REVOKED -> ACTIVE (should be impossible per firestore.rules, but defensively): is NOT treated as an activation, since before.status is already not PENDING-shaped in the expected sense -- only before!==ACTIVE && after===ACTIVE counts, so this still creates an entry (REVOKED->ACTIVE is not a real rule-permitted transition, but this handler\'s own job is only to observe status, not to validate rule-legality)', async () => {
  // This documents the handler's actual, narrow contract: it reacts to
  // what the document says, not to whether firestore.rules would have
  // permitted the transition (that enforcement already happened
  // upstream, at write time). Included for completeness, not because
  // this transition is expected to occur in practice.
  const change = fakeChange({
    relationshipId: 'learner-f_classroom-f',
    before: { status: 'REVOKED', learnerProfileId: 'learner-f', classroomId: 'classroom-f' },
    after: { status: 'ACTIVE', learnerProfileId: 'learner-f', classroomId: 'classroom-f' },
  });
  await handleLearnerConnectionStatusChange(change, { adminDb: db });
  const entries = await outboxEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'ACTIVE');
});

test('DEFENSIVE GUARD: event.data itself being undefined (permitted by the real onDocumentUpdated event type, Change<QueryDocumentSnapshot> | undefined) is handled safely -- no throw, no outbox entry created', async () => {
  await handleLearnerConnectionStatusChange(undefined, { adminDb: db });
  assert.deepEqual(await outboxEntries(), []);
});
