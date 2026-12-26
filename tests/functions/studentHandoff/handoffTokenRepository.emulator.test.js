/**
 * tests/functions/studentHandoff/handoffTokenRepository.emulator.test.js
 *
 * Real Firestore-emulator tests for
 * functions/src/studentHandoff/handoffTokenRepository.js — the Cross-
 * Project Student Handoff's own opaque, single-use token. Proves the
 * four security properties the design explicitly requires: expiry
 * rejected, replay (already-used) rejected, wrong-audience rejected, and
 * malformed/missing tokenId rejected — plus the happy path and the
 * atomicity (single-winner) guarantee under a concurrent double-redeem,
 * mirroring tests/functions/deviceSignIn/rateLimiter.emulator.test.js's
 * own style and tests/server/activateLearnerConnection.emulator.test.js's own
 * transactional-race convention.
 *
 * Requires the Firestore emulator running (`firebase emulators:start
 * --only firestore --project demo-classmate-studenthandoff-repo-test`).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { mintHandoffToken, redeemHandoffToken, COLLECTION } from '../../../functions/src/studentHandoff/handoffTokenRepository.js';
import { TOKEN_TTL_MS, HANDOFF_AUDIENCE } from '../../../functions/src/studentHandoff/config.js';

const PROJECT_ID = 'demo-classmate-studenthandoff-repo-test';

let app;
let db;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'handoff-token-repo-tests');
  db = getFirestore(app);
});

after(async () => {
  await app.delete();
});

beforeEach(async () => {
  const snap = await db.collection(COLLECTION).get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
});

const NOW = Date.parse('2026-12-19T10:00:00.000Z');

describe('mintHandoffToken / redeemHandoffToken', () => {
  test('happy path: a freshly-minted token redeems exactly once, returning the stored context', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: 'lp1' }, NOW);

    const result = await redeemHandoffToken(db, tokenId, NOW + 1000);
    assert.deepEqual(result, { ok: true, classroomId: 'c1', studentId: 's1', learnerProfileId: 'lp1' });
  });

  test('UNLINKED case: a null learnerProfileId mints and redeems as null, never coerced to any other falsy value', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);
    const result = await redeemHandoffToken(db, tokenId, NOW + 1000);
    assert.equal(result.ok, true);
    assert.equal(result.learnerProfileId, null);
    assert.equal(result.connectionStatus, undefined, 'the genuinely-fresh case must never carry a connectionStatus field');
  });

  test('REVOKED case (TASK 3): mintHandoffToken with connectionStatus: \'revoked\' stores it, and redemption surfaces it back, with learnerProfileId still null', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null, connectionStatus: 'revoked' }, NOW);
    const result = await redeemHandoffToken(db, tokenId, NOW + 1000);
    assert.deepEqual(result, { ok: true, classroomId: 'c1', studentId: 's1', learnerProfileId: null, connectionStatus: 'revoked' });
  });

  test('ACTIVE case: a resolved learnerProfileId never carries a connectionStatus field alongside it (the original, pre-TASK-3 shape, unchanged)', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: 'lp1' }, NOW);
    const result = await redeemHandoffToken(db, tokenId, NOW + 1000);
    assert.equal(result.connectionStatus, undefined);
  });

  test('TASK 4 — `joinCode` is STRUCTURALLY ABSENT from the stored token document, not merely null: the raw Firestore document has no such key at all', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);
    const snap = await db.collection(COLLECTION).doc(tokenId).get();
    const keys = Object.keys(snap.data());
    assert.ok(!keys.includes('joinCode'), `expected no 'joinCode' key at all in the stored document; found keys: ${keys.join(', ')}`);
  });

  test('TASK 4 — `joinCode` is STRUCTURALLY ABSENT from redeemHandoffToken()\'s own return value too, for every resolution case (active/revoked/none)', async () => {
    const activeTokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: 'lp1' }, NOW);
    const revokedTokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's2', learnerProfileId: null, connectionStatus: 'revoked' }, NOW);
    const freshTokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's3', learnerProfileId: null }, NOW);

    for (const tokenId of [activeTokenId, revokedTokenId, freshTokenId]) {
      const result = await redeemHandoffToken(db, tokenId, NOW + 1000);
      assert.ok(!Object.keys(result).includes('joinCode'), `expected no 'joinCode' key in the redemption result for ${tokenId}; found keys: ${Object.keys(result).join(', ')}`);
    }
  });

  test('REPLAY: a second redemption of the same tokenId fails, even immediately after a successful first redemption', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);

    const first = await redeemHandoffToken(db, tokenId, NOW + 1000);
    assert.equal(first.ok, true);

    const second = await redeemHandoffToken(db, tokenId, NOW + 2000);
    assert.deepEqual(second, { ok: false });
  });

  test('EXPIRY: a token redeemed after its TTL has elapsed is rejected, and is NOT marked used by the failed attempt', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);

    const expiredAttempt = await redeemHandoffToken(db, tokenId, NOW + TOKEN_TTL_MS + 1);
    assert.deepEqual(expiredAttempt, { ok: false });

    // Confirms the expiry rejection did not also burn the token as a
    // side effect — not that it would help (it's already expired), but
    // proves the transaction's early-return never reaches the `used`
    // write for this branch.
    const snap = await db.collection(COLLECTION).doc(tokenId).get();
    assert.equal(snap.data().used, false);
  });

  test('WRONG AUDIENCE: a document whose audience does not match HANDOFF_AUDIENCE is rejected exactly like a malformed token', async () => {
    const tokenId = 'manually-seeded-wrong-audience-token';
    await db.collection(COLLECTION).doc(tokenId).set({
      classroomId: 'c1',
      studentId: 's1',
      learnerProfileId: null,
      audience: 'some-other-audience-v1',
      used: false,
      createdAt: new Date(NOW).toISOString(),
      expiresAt: NOW + TOKEN_TTL_MS,
    });
    assert.notEqual('some-other-audience-v1', HANDOFF_AUDIENCE); // sanity: the fixture really does differ

    const result = await redeemHandoffToken(db, tokenId, NOW + 1000);
    assert.deepEqual(result, { ok: false });
  });

  test('MALFORMED: a nonexistent tokenId is rejected identically to every other failure, never a different shape', async () => {
    const result = await redeemHandoffToken(db, 'no-such-token-id-at-all', NOW);
    assert.deepEqual(result, { ok: false });
  });

  test('MALFORMED: a non-string / empty tokenId is rejected without even reaching Firestore', async () => {
    assert.deepEqual(await redeemHandoffToken(db, '', NOW), { ok: false });
    assert.deepEqual(await redeemHandoffToken(db, undefined, NOW), { ok: false });
    assert.deepEqual(await redeemHandoffToken(db, null, NOW), { ok: false });
    assert.deepEqual(await redeemHandoffToken(db, 12345, NOW), { ok: false });
  });

  test('CONCURRENT RACE: two simultaneous redemptions of the same token -> exactly one succeeds', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);

    const [a, b] = await Promise.all([
      redeemHandoffToken(db, tokenId, NOW + 1000),
      redeemHandoffToken(db, tokenId, NOW + 1000),
    ]);
    const outcomes = [a.ok, b.ok];
    assert.equal(outcomes.filter(Boolean).length, 1, 'exactly one of the two racing redemptions should succeed');
  });

  test('each minted tokenId is unique and high-entropy (never predictable/sequential)', async () => {
    const tokenId1 = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);
    const tokenId2 = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null }, NOW);
    assert.notEqual(tokenId1, tokenId2);
    assert.ok(tokenId1.length >= 32);
  });
});
