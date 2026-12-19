/**
 * tests/functions/migrations/backfillClassroomSecrets.emulator.test.js
 *
 * Verifies functions/src/migrations/backfillClassroomSecrets.js against
 * the LOCAL Firestore emulator only — never a real project (this test
 * file never sets real Application Default Credentials and
 * FIRESTORE_EMULATOR_HOST always redirects the Admin SDK locally, same
 * safety property every other emulator test in this repo already
 * relies on). This is the one and only execution this script has had —
 * confirming the script is correct is explicitly NOT the same thing as
 * running it against real production data, which this release
 * deliberately does not do (see that script's own header comment).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { backfillClassroomSecrets } from '../../../functions/src/migrations/backfillClassroomSecrets.js';
import { readClassroomSecrets } from '../../../functions/src/shared/classroomSecrets.js';

const PROJECT_ID = 'demo-classmate-backfill-test';

let app;
let db;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'backfill-secrets-tests');
  db = getFirestore(app);
});

after(async () => {
  await app.delete();
});

async function deleteCollection(ref) {
  const snap = await ref.get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
}

beforeEach(async () => {
  await deleteCollection(db.collection('classrooms'));
});

describe('backfillClassroomSecrets', () => {
  test('copies all four fields into secrets/main, leaving the legacy embedded fields completely untouched', async () => {
    await db.collection('classrooms').doc('c1').set({
      ownerUid: 't1',
      memberUids: ['t1'],
      classroomJoinCode: 'ABCDEF',
      classroomStudentJoinCode: 'GHIJKL',
      deviceResetPin: '1234',
      visitorAccessCode: 'MNOPQR',
      teams: [],
    });

    const summary = await backfillClassroomSecrets(db, { log: () => {} });
    assert.equal(summary.scanned, 1);
    assert.equal(summary.migrated, 1);
    assert.equal(summary.alreadyMigrated, 0);

    const secretsSnap = await db.collection('classrooms').doc('c1').collection('secrets').doc('main').get();
    assert.equal(secretsSnap.exists, true);
    assert.deepEqual(secretsSnap.data(), {
      classroomJoinCode: 'ABCDEF',
      classroomStudentJoinCode: 'GHIJKL',
      deviceResetPin: '1234',
      visitorAccessCode: 'MNOPQR',
    });

    // Legacy fields untouched — additive only, per this release's own explicit scope.
    const classroomSnap = await db.collection('classrooms').doc('c1').get();
    assert.equal(classroomSnap.data().classroomJoinCode, 'ABCDEF');
    assert.equal(classroomSnap.data().deviceResetPin, '1234');
  });

  test('a classroom with only SOME of the four fields set only copies the fields actually present', async () => {
    await db.collection('classrooms').doc('c2').set({
      ownerUid: 't2',
      memberUids: ['t2'],
      classroomJoinCode: 'ONLYME',
      teams: [],
    });

    await backfillClassroomSecrets(db, { log: () => {} });

    const secretsSnap = await db.collection('classrooms').doc('c2').collection('secrets').doc('main').get();
    assert.deepEqual(secretsSnap.data(), { classroomJoinCode: 'ONLYME' });
  });

  test('a classroom with none of the four fields is skipped entirely (no secrets/main document created)', async () => {
    await db.collection('classrooms').doc('c3').set({ ownerUid: 't3', memberUids: ['t3'], teams: [] });

    const summary = await backfillClassroomSecrets(db, { log: () => {} });
    assert.equal(summary.skippedNoFields, 1);

    const secretsSnap = await db.collection('classrooms').doc('c3').collection('secrets').doc('main').get();
    assert.equal(secretsSnap.exists, false);
  });

  test('IDEMPOTENT: re-running after a classroom is already migrated never overwrites it, even if the legacy field changed since', async () => {
    await db.collection('classrooms').doc('c4').set({
      ownerUid: 't4',
      memberUids: ['t4'],
      classroomJoinCode: 'ORIGINAL',
      teams: [],
    });
    await backfillClassroomSecrets(db, { log: () => {} });

    // Simulate the legacy field changing after migration (e.g. a teacher regenerated it) — the already-migrated secrets doc must NOT be touched by a second run.
    await db.collection('classrooms').doc('c4').update({ classroomJoinCode: 'CHANGED-AFTER-MIGRATION' });

    const secondRun = await backfillClassroomSecrets(db, { log: () => {} });
    assert.equal(secondRun.alreadyMigrated, 1);
    assert.equal(secondRun.migrated, 0);

    const secretsSnap = await db.collection('classrooms').doc('c4').collection('secrets').doc('main').get();
    assert.equal(secretsSnap.data().classroomJoinCode, 'ORIGINAL');
  });

  test('--dry-run writes nothing at all', async () => {
    await db.collection('classrooms').doc('c5').set({
      ownerUid: 't5',
      memberUids: ['t5'],
      deviceResetPin: '9999',
      teams: [],
    });

    const summary = await backfillClassroomSecrets(db, { dryRun: true, log: () => {} });
    assert.equal(summary.migrated, 1); // counted as "would migrate", nothing actually written

    const secretsSnap = await db.collection('classrooms').doc('c5').collection('secrets').doc('main').get();
    assert.equal(secretsSnap.exists, false);
  });

  test('readClassroomSecrets() falls back to the legacy embedded field before the backfill has run, and prefers the subcollection after', async () => {
    await db.collection('classrooms').doc('c6').set({
      ownerUid: 't6',
      memberUids: ['t6'],
      classroomJoinCode: 'LEGACY',
      teams: [],
    });

    const beforeBackfill = await readClassroomSecrets(db, 'c6');
    assert.equal(beforeBackfill.classroomJoinCode, 'LEGACY');
    assert.equal(beforeBackfill.deviceResetPin, null);

    await backfillClassroomSecrets(db, { log: () => {} });
    // Change the legacy field post-backfill — readClassroomSecrets() must now prefer the subcollection's own (unchanged) value, proving it isn't just reading the parent doc regardless.
    await db.collection('classrooms').doc('c6').update({ classroomJoinCode: 'CHANGED-AFTER' });

    const afterBackfill = await readClassroomSecrets(db, 'c6');
    assert.equal(afterBackfill.classroomJoinCode, 'LEGACY');
  });
});
