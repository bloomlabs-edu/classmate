/**
 * tests/functions/connectionStatusSync/outboxRepository.test.js
 *
 * Real Firestore emulator tests for
 * functions/src/connectionStatusSync/outboxRepository.js — idempotent
 * creation, claim/lease semantics (including the two-worker race and
 * lease-replacement cases), and completion ownership verification.
 *
 * Requires the Firestore emulator (`firebase emulators:start --only
 * firestore --project demo-classmate-bridge-test-endpoint`), same
 * project id this repo's existing functions tests already share.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  createIfAbsent,
  claim,
  completeSuccess,
  completeFailure,
  listClaimable,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_COLLECTION_NAME,
} from '../../../functions/src/connectionStatusSync/outboxRepository.js';

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

let db;

before(() => {
  if (getApps().length === 0) {
    initializeApp({ projectId: 'demo-classmate-bridge-test-endpoint' });
  }
  db = getFirestore();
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

beforeEach(async () => {
  const snap = await db.collection('connectionStatusSyncOutbox').get();
  await Promise.all(snap.docs.map((doc) => doc.ref.delete()));
});

test('createIfAbsent: a genuinely new event creates the document with full initial processing state', async () => {
  const created = await createIfAbsent(db, sampleEvent());
  assert.equal(created, true);
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  const data = snap.data();
  assert.equal(data.status, 'ACTIVE');
  assert.equal(data.attempts, 0);
  assert.equal(data.deliveredAt, null);
  assert.equal(data.needsManualReview, false);
  assert.equal(data.leaseToken, null);
});

test('IDEMPOTENCY: createIfAbsent called a second time for the SAME eventId is a complete no-op — does not reset processing state already advanced by the worker', async () => {
  await createIfAbsent(db, sampleEvent());
  // Simulate the worker having already made real progress.
  await completeFailure(db, 'rel-1_1000_0', { leaseToken: 'irrelevant' }); // discarded (no lease held) -- advance attempts via a real claim instead
  const claimed = await claim(db, 'rel-1_1000_0', { leaseToken: 'tokenA', leaseDurationMs: 60_000 });
  assert.equal(claimed.claimed, true);
  await completeFailure(db, 'rel-1_1000_0', { leaseToken: 'tokenA' });

  const beforeSnap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(beforeSnap.data().attempts, 1, 'precondition: a real attempt was recorded');

  const createdAgain = await createIfAbsent(db, sampleEvent());
  assert.equal(createdAgain, false, 'a redelivered event must report it already existed');

  const afterSnap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(afterSnap.data().attempts, 1, 'REGRESSION: duplicate creation must never reset attempts back to 0');
  assert.equal(afterSnap.data().deliveredAt, null);
});

test('claim: a fresh, unleased entry can be claimed', async () => {
  await createIfAbsent(db, sampleEvent());
  const result = await claim(db, 'rel-1_1000_0', { leaseToken: 'tokenA', leaseDurationMs: 60_000 });
  assert.equal(result.claimed, true);
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(snap.data().leaseToken, 'tokenA');
});

test('TWO WORKERS RACING: a second claim attempt for the same entry, while the first worker\'s lease is still live, fails', async () => {
  await createIfAbsent(db, sampleEvent());
  const first = await claim(db, 'rel-1_1000_0', { leaseToken: 'workerA', leaseDurationMs: 60_000 });
  assert.equal(first.claimed, true);
  const second = await claim(db, 'rel-1_1000_0', { leaseToken: 'workerB', leaseDurationMs: 60_000 });
  assert.equal(second.claimed, false, 'a second worker must never claim an entry whose lease is still live');
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(snap.data().leaseToken, 'workerA', 'the original lease must be completely undisturbed by the failed second claim attempt');
});

test('EXPIRED LEASE: an entry whose lease has already passed can be reclaimed by a different worker', async () => {
  await createIfAbsent(db, sampleEvent());
  await claim(db, 'rel-1_1000_0', { leaseToken: 'workerA', leaseDurationMs: -1 }); // already expired the instant it's set
  const reclaim = await claim(db, 'rel-1_1000_0', { leaseToken: 'workerB', leaseDurationMs: 60_000 });
  assert.equal(reclaim.claimed, true, 'an expired lease must be reclaimable');
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(snap.data().leaseToken, 'workerB');
});

test('SLOW REQUEST OUTLIVING ITS LEASE, THEN A PREVIOUS WORKER ATTEMPTING COMPLETION: workerA\'s lease expires, workerB reclaims and completes successfully, and workerA\'s late completion attempt is silently discarded without touching workerB\'s result', async () => {
  await createIfAbsent(db, sampleEvent());
  await claim(db, 'rel-1_1000_0', { leaseToken: 'workerA', leaseDurationMs: -1 }); // workerA's lease is already expired (simulating a slow HTTP call outliving it)
  const reclaim = await claim(db, 'rel-1_1000_0', { leaseToken: 'workerB', leaseDurationMs: 60_000 });
  assert.equal(reclaim.claimed, true);
  const workerBResult = await completeSuccess(db, 'rel-1_1000_0', { leaseToken: 'workerB' });
  assert.equal(workerBResult, true, 'workerB legitimately owns the lease and must be able to complete');

  // workerA's own (now stale) completion attempt arrives late.
  const workerALateResult = await completeSuccess(db, 'rel-1_1000_0', { leaseToken: 'workerA' });
  assert.equal(workerALateResult, false, 'a previous worker whose lease was replaced must never be able to apply its own completion');

  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.notEqual(snap.data().deliveredAt, null, 'workerB\'s successful delivery must still be recorded, undisturbed by workerA\'s late arrival');
});

test('completeFailure: increments attempts only for the lease-holding worker, and flags needsManualReview once MAX_ATTEMPTS is reached', async () => {
  await createIfAbsent(db, sampleEvent());
  for (let i = 1; i <= OUTBOX_MAX_ATTEMPTS; i++) {
    const claimed = await claim(db, 'rel-1_1000_0', { leaseToken: `token-${i}`, leaseDurationMs: 60_000 });
    assert.equal(claimed.claimed, true, `attempt ${i} must be claimable (previous attempt's lease was cleared on completion)`);
    const result = await completeFailure(db, 'rel-1_1000_0', { leaseToken: `token-${i}` });
    assert.equal(result.applied, true);
    if (i < OUTBOX_MAX_ATTEMPTS) {
      assert.equal(result.needsManualReview, false, `attempt ${i} must not yet be terminal`);
    } else {
      assert.equal(result.needsManualReview, true, 'the final attempt must flip to needsManualReview');
    }
  }
  const snap = await db.collection('connectionStatusSyncOutbox').doc('rel-1_1000_0').get();
  assert.equal(snap.data().attempts, OUTBOX_MAX_ATTEMPTS);
  assert.equal(snap.data().needsManualReview, true);
});

test('TERMINAL FAILURE VISIBILITY: an entry flagged needsManualReview is excluded from listClaimable (so the worker stops retrying a document already surfaced for manual review), and is discoverable by a direct, documented query', async () => {
  await createIfAbsent(db, sampleEvent({ eventId: 'rel-2_1000_0', relationshipId: 'rel-2' }));
  for (let i = 1; i <= OUTBOX_MAX_ATTEMPTS; i++) {
    const claimed = await claim(db, 'rel-2_1000_0', { leaseToken: `t${i}`, leaseDurationMs: 60_000 });
    await completeFailure(db, 'rel-2_1000_0', { leaseToken: `t${i}` });
  }
  const claimable = await listClaimable(db);
  assert.equal(claimable.some((d) => d.id === 'rel-2_1000_0'), false, 'a terminally-failed entry must not keep being offered for claiming');

  // The documented operational query: filter the collection directly for needsManualReview.
  const manualReviewSnap = await db.collection('connectionStatusSyncOutbox').where('needsManualReview', '==', true).get();
  assert.equal(manualReviewSnap.docs.some((d) => d.id === 'rel-2_1000_0'), true, 'the operational query must surface the terminally-failed entry');
});

test('listClaimable excludes already-delivered entries', async () => {
  await createIfAbsent(db, sampleEvent({ eventId: 'rel-3_1000_0', relationshipId: 'rel-3' }));
  const claimed = await claim(db, 'rel-3_1000_0', { leaseToken: 'tokenX', leaseDurationMs: 60_000 });
  assert.equal(claimed.claimed, true);
  await completeSuccess(db, 'rel-3_1000_0', { leaseToken: 'tokenX' });
  const claimable = await listClaimable(db);
  assert.equal(claimable.some((d) => d.id === 'rel-3_1000_0'), false, 'a delivered entry must never be offered for claiming again');
});

test('CHRONOLOGICAL ORDERING: listClaimable returns older eligible entries before newer ones, even when inserted out of order and limited below the total count', async () => {
  // Seeded directly (not via createIfAbsent) so createdAt is fully
  // controlled rather than depending on real wall-clock timing --
  // inserted in a SCRAMBLED order (newest, oldest, middle) specifically
  // so a passing result can only be explained by the query's own
  // ordering, never by insertion or document-ID order.
  const base = {
    relationshipId: 'order-rel', learnerProfileId: 'order-learner', classroomId: 'order-classroom',
    status: 'ACTIVE', versionSeconds: 1, versionNanos: 0,
    attempts: 0, deliveredAt: null, needsManualReview: false, leaseToken: null, leaseExpiresAt: null,
  };
  await db.collection(OUTBOX_COLLECTION_NAME).doc('order-newest').set({ ...base, createdAt: '2026-01-03T00:00:00.000Z' });
  await db.collection(OUTBOX_COLLECTION_NAME).doc('order-oldest').set({ ...base, createdAt: '2026-01-01T00:00:00.000Z' });
  await db.collection(OUTBOX_COLLECTION_NAME).doc('order-middle').set({ ...base, createdAt: '2026-01-02T00:00:00.000Z' });

  const firstPage = await listClaimable(db, { limit: 2 });
  assert.deepEqual(firstPage.map((d) => d.id), ['order-oldest', 'order-middle'], 'the two OLDEST eligible entries must be returned first, never the newest');

  const fullList = await listClaimable(db, { limit: 25 });
  const orderedIds = fullList.map((d) => d.id).filter((id) => id.startsWith('order-'));
  assert.deepEqual(orderedIds, ['order-oldest', 'order-middle', 'order-newest'], 'the full claimable set must come back in strict chronological order');
});
