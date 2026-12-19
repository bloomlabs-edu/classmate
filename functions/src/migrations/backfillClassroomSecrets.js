/**
 * functions/src/migrations/backfillClassroomSecrets.js
 *
 * ONE-TIME, ADMIN-SDK, NOT-YET-RUN migration script. Copies each
 * existing classroom's classroomJoinCode/classroomStudentJoinCode/
 * deviceResetPin/visitorAccessCode fields into its new
 * `classrooms/{id}/secrets/main` subcollection document (see
 * firestore.rules' own comment on that subcollection, and
 * functions/src/shared/classroomSecrets.js for the read-side helper
 * every trusted reader should use going forward).
 *
 * THIS SCRIPT HAS NOT BEEN RUN AGAINST ANY REAL DATABASE. It is written,
 * reviewed-ready code, deliberately NOT wired into any Cloud Function
 * endpoint, npm script, or CI step — running it is a deliberate,
 * separately-authorized operational action against this project's real
 * production Firestore data, same posture this project's own history
 * treats every other real-data migration with (see
 * services/badgeBackfillService.js's own header comment on backfill
 * safety, and this project's memory "never-seed-production-data" for
 * why real data is never touched without an explicit, separate human
 * decision to do so).
 *
 * SAFE TO RUN MULTIPLE TIMES (idempotent): a classroom whose
 * `secrets/main` document already exists is skipped entirely — this
 * script never overwrites an existing secrets document, so re-running
 * it after a partial failure (quota, network blip, process killed
 * mid-run) only ever fills in whatever is still missing, never
 * clobbers anything already migrated.
 *
 * ADDITIVE ONLY: the legacy embedded fields are left on the parent
 * classroom document completely untouched — this script only ever adds
 * a new document, it never deletes or mutates the four legacy fields on
 * `classrooms/{id}` itself. Full removal of those legacy fields is an
 * explicit, separate follow-up, once the new path (this subcollection +
 * every reader of it) has been verified live — not part of this script,
 * not safe to fold into it.
 *
 * HOW TO RUN (when explicitly authorized to do so):
 *   From functions/, with real Application Default Credentials for the
 *   real `classmate-302c2` project already configured (the same
 *   credential convention any other one-off Admin SDK script in this
 *   project's history would need — this file does not invent a new
 *   one):
 *     node src/migrations/backfillClassroomSecrets.js
 *   Add `--dry-run` to log what WOULD be written, for every classroom,
 *   without writing anything at all — recommended as the actual first
 *   invocation before a real run, so the exact scope of the write is
 *   visible beforehand, not discovered after the fact.
 */
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { SECRET_FIELDS, secretsDocRef } from '../shared/classroomSecrets.js';

/**
 * @param {import('firebase-admin/firestore').Firestore} adminDb
 * @param {{dryRun?: boolean, log?: (...args: any[]) => void}} [options]
 * @returns {Promise<{scanned: number, migrated: number, alreadyMigrated: number, skippedNoFields: number}>}
 */
export async function backfillClassroomSecrets(adminDb, { dryRun = false, log = console.log } = {}) {
  const classroomsSnap = await adminDb.collection('classrooms').get();

  let migrated = 0;
  let alreadyMigrated = 0;
  let skippedNoFields = 0;

  for (const classroomDoc of classroomsSnap.docs) {
    const classroomId = classroomDoc.id;
    const ref = secretsDocRef(adminDb, classroomId);
    // eslint-disable-next-line no-await-in-loop
    const existing = await ref.get();
    if (existing.exists) {
      alreadyMigrated++;
      continue;
    }

    const classroom = classroomDoc.data();
    const secretsPayload = {};
    let hasAnyField = false;
    for (const field of SECRET_FIELDS) {
      if (classroom[field] !== undefined && classroom[field] !== null) {
        secretsPayload[field] = classroom[field];
        hasAnyField = true;
      }
    }

    if (!hasAnyField) {
      skippedNoFields++;
      log(`[backfillClassroomSecrets] ${classroomId}: no secret fields present on parent doc — nothing to copy, skipping.`);
      continue;
    }

    if (dryRun) {
      log(`[backfillClassroomSecrets] DRY RUN — would create secrets/main for ${classroomId}:`, Object.keys(secretsPayload));
    } else {
      // eslint-disable-next-line no-await-in-loop
      await ref.create(secretsPayload); // .create(), not .set() — never overwrites a document another concurrent run just created (see this file's own idempotency note above).
      log(`[backfillClassroomSecrets] ${classroomId}: migrated ${Object.keys(secretsPayload).length} field(s).`);
    }
    migrated++;
  }

  const summary = { scanned: classroomsSnap.size, migrated, alreadyMigrated, skippedNoFields };
  log('[backfillClassroomSecrets] DONE.', dryRun ? '(dry run — nothing was actually written)' : '', summary);
  return summary;
}

/** CLI entry point — only runs when this file is executed directly (`node src/migrations/backfillClassroomSecrets.js`), never when imported (e.g. by a test). */
async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (getApps().length === 0) initializeApp();
  const adminDb = getFirestore();
  await backfillClassroomSecrets(adminDb, { dryRun });
}

const isDirectlyExecuted = process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`;
if (isDirectlyExecuted) {
  main().catch((error) => {
    console.error('[backfillClassroomSecrets] FAILED:', error);
    process.exitCode = 1;
  });
}
