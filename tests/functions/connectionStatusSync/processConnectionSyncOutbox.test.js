/**
 * tests/functions/connectionStatusSync/processConnectionSyncOutbox.test.js
 *
 * Real Firestore emulator tests for processConnectionSyncOutboxOnce() —
 * the one common worker. callSyncClassroomConnectionStatus (the actual
 * outbound HTTP/OIDC call) is mocked via deps, matching this bridge's
 * own established convention for cross-project calls (see e.g.
 * tests/functions/activateLearnerConnectionEndpoint.test.js and
 * Learning Hub's tests/redeem-classroom-connection.test.js) -- this
 * proves the worker's OWN claim/lease/completion logic, not that
 * Learning Hub's real deployed endpoint behaves a certain way over the
 * real network.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { createIfAbsent, claim } from '../../../functions/src/connectionStatusSync/outboxRepository.js';
import { processConnectionSyncOutboxOnce } from '../../../functions/src/connectionStatusSync/processConnectionSyncOutbox.js';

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

function sampleEvent(overrides = {}) {
  return {
    eventId: 'rel-1_1000_0',
    relationshipId: 'rel-1',
    learnerProfileId: 'learner-1',
    classroomId: 'classroom-1',
    status: 'ACTIVE',
    versionSeconds: 1000,
    versionNanos: 0,
    ...overrides,
  };
}

let tokenCounter = 0;
function makeLeaseTokenSequence() {
  return () => `token-${++tokenCounter}`;
}

test('a claimable entry is delivered successfully and marked deliveredAt', async () => {
  await createIfAbsent(db, sampleEvent());
  const result = await processConnectionSyncOutboxOnce({
    adminDb: db,
    callSyncClassroomConnectionStatus: async () => true,
    makeLeaseToken: makeLeaseTokenSequence(),
  });
  assert.equal(result.processed, 1);
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.notEqual(snap.data().deliveredAt, null);
});

test('a failed delivery increments attempts and does NOT mark delivered', async () => {
  await createIfAbsent(db, sampleEvent());
  await processConnectionSyncOutboxOnce({
    adminDb: db,
    callSyncClassroomConnectionStatus: async () => false,
    makeLeaseToken: makeLeaseTokenSequence(),
  });
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(snap.data().deliveredAt, null);
  assert.equal(snap.data().attempts, 1);
});

test('a throwing callSyncClassroomConnectionStatus is treated as a failed delivery, not a crash', async () => {
  await createIfAbsent(db, sampleEvent());
  const result = await processConnectionSyncOutboxOnce({
    adminDb: db,
    callSyncClassroomConnectionStatus: async () => { throw new Error('simulated network failure'); },
    makeLeaseToken: makeLeaseTokenSequence(),
  });
  assert.equal(result.processed, 1, 'the sweep itself must complete, not throw');
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(snap.data().deliveredAt, null);
  assert.equal(snap.data().attempts, 1);
});

test('already-delivered entries are skipped on a subsequent sweep', async () => {
  await createIfAbsent(db, sampleEvent());
  await processConnectionSyncOutboxOnce({ adminDb: db, callSyncClassroomConnectionStatus: async () => true, makeLeaseToken: makeLeaseTokenSequence() });
  const result = await processConnectionSyncOutboxOnce({ adminDb: db, callSyncClassroomConnectionStatus: async () => { throw new Error('must never be called again'); }, makeLeaseToken: makeLeaseTokenSequence() });
  assert.equal(result.processed, 0, 'a delivered entry must not be picked up by a later sweep at all');
});

test('AN ENTRY ALREADY UNDER A LIVE LEASE (simulating an overlapping scheduled execution already in flight) is skipped by this sweep, never double-delivered', async () => {
  await createIfAbsent(db, sampleEvent());
  const held = await claim(db, 'rel-1_1000_0', { leaseToken: 'already-in-flight', leaseDurationMs: 60_000 });
  assert.equal(held.claimed, true);

  const result = await processConnectionSyncOutboxOnce({
    adminDb: db,
    callSyncClassroomConnectionStatus: async () => { throw new Error('must never be called while another worker holds a live lease'); },
    makeLeaseToken: makeLeaseTokenSequence(),
  });
  assert.equal(result.processed, 0);
});

test('an entry whose lease already expired (simulating a previous crashed/slow sweep) is picked up and delivered by this sweep', async () => {
  await createIfAbsent(db, sampleEvent());
  await claim(db, 'rel-1_1000_0', { leaseToken: 'stale-worker', leaseDurationMs: -1 }); // already expired
  const result = await processConnectionSyncOutboxOnce({
    adminDb: db,
    callSyncClassroomConnectionStatus: async () => true,
    makeLeaseToken: makeLeaseTokenSequence(),
  });
  assert.equal(result.processed, 1);
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.notEqual(snap.data().deliveredAt, null);
});

test('MULTIPLE ENTRIES: a sweep processes every currently-claimable entry, not just the first', async () => {
  await createIfAbsent(db, sampleEvent({ eventId: 'rel-1_1000_0', relationshipId: 'rel-1' }));
  await createIfAbsent(db, sampleEvent({ eventId: 'rel-2_1000_0', relationshipId: 'rel-2', learnerProfileId: 'learner-2', classroomId: 'classroom-2' }));
  const result = await processConnectionSyncOutboxOnce({
    adminDb: db,
    callSyncClassroomConnectionStatus: async () => true,
    makeLeaseToken: makeLeaseTokenSequence(),
  });
  assert.equal(result.processed, 2);
});
