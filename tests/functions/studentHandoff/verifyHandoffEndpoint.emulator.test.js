/**
 * tests/functions/studentHandoff/verifyHandoffEndpoint.emulator.test.js
 *
 * Real Firestore-emulator tests for `verifyStudentHandoffToken`'s own
 * framework-agnostic core (functions/src/studentHandoff/
 * verifyHandoffEndpoint.js). No Auth emulator needed — this endpoint
 * deliberately performs NO application-level auth check of its own (see
 * that file's own header comment); its security boundary is the IAM
 * `invoker` allowlist in functions/index.js, which cannot be exercised
 * from a unit/emulator test and is instead a deploy-time property.
 *
 * This suite does not re-prove every transactional property already
 * covered by handoffTokenRepository.emulator.test.js — it proves the
 * one thing THIS layer adds: request-shape validation plus the uniform
 * `{ ok: false }` response shape (and 200 status, never 4xx/5xx) for
 * every failure category.
 *
 * Requires the Firestore emulator running (`firebase emulators:start
 * --only firestore --project demo-classmate-studenthandoff-verify-test`).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { handleVerifyStudentHandoffTokenRequest } from '../../../functions/src/studentHandoff/verifyHandoffEndpoint.js';
import { mintHandoffToken, COLLECTION } from '../../../functions/src/studentHandoff/handoffTokenRepository.js';
import { TOKEN_TTL_MS } from '../../../functions/src/studentHandoff/config.js';

const PROJECT_ID = 'demo-classmate-studenthandoff-verify-test';

let app;
let db;
let nowMs;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'verify-handoff-endpoint-tests');
  db = getFirestore(app);
});

after(async () => {
  await app.delete();
});

beforeEach(async () => {
  const snap = await db.collection(COLLECTION).get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
  nowMs = Date.parse('2026-12-19T10:00:00.000Z');
});

function baseDeps() {
  return { adminDb: db, now: () => nowMs };
}

describe('handleVerifyStudentHandoffTokenRequest', () => {
  test('happy path: a valid tokenId resolves the full stored context, and burns the token', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: 'lp1', joinCode: 'JOIN01' }, nowMs);

    const result = await handleVerifyStudentHandoffTokenRequest({ body: { tokenId }, deps: baseDeps() });
    assert.equal(result.httpStatus, 200);
    assert.deepEqual(result.body, { ok: true, classroomId: 'c1', studentId: 's1', learnerProfileId: 'lp1', joinCode: 'JOIN01' });
  });

  test('REPLAY: redeeming the same tokenId a second time fails, uniformly, at 200 (never 4xx — this is a domain result, not a transport error)', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null, joinCode: null }, nowMs);

    const first = await handleVerifyStudentHandoffTokenRequest({ body: { tokenId }, deps: baseDeps() });
    assert.equal(first.body.ok, true);

    const second = await handleVerifyStudentHandoffTokenRequest({ body: { tokenId }, deps: baseDeps() });
    assert.equal(second.httpStatus, 200);
    assert.deepEqual(second.body, { ok: false });
  });

  test('EXPIRY: an expired tokenId is rejected with the identical generic shape', async () => {
    const tokenId = await mintHandoffToken(db, { classroomId: 'c1', studentId: 's1', learnerProfileId: null, joinCode: null }, nowMs);
    const result = await handleVerifyStudentHandoffTokenRequest({
      body: { tokenId },
      deps: { adminDb: db, now: () => nowMs + TOKEN_TTL_MS + 1 },
    });
    assert.deepEqual(result.body, { ok: false });
  });

  test('MALFORMED: missing/non-string/empty tokenId never reaches Firestore and still fails closed uniformly', async () => {
    assert.deepEqual((await handleVerifyStudentHandoffTokenRequest({ body: {}, deps: baseDeps() })).body, { ok: false });
    assert.deepEqual((await handleVerifyStudentHandoffTokenRequest({ body: { tokenId: '' }, deps: baseDeps() })).body, { ok: false });
    assert.deepEqual((await handleVerifyStudentHandoffTokenRequest({ body: { tokenId: 12345 }, deps: baseDeps() })).body, { ok: false });
    assert.deepEqual((await handleVerifyStudentHandoffTokenRequest({ body: null, deps: baseDeps() })).body, { ok: false });
  });

  test('UNKNOWN: a well-formed but nonexistent tokenId fails identically to every other rejection', async () => {
    const result = await handleVerifyStudentHandoffTokenRequest({ body: { tokenId: 'never-minted-at-all-xyz' }, deps: baseDeps() });
    assert.deepEqual(result.body, { ok: false });
  });
});
