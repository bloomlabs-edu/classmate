/**
 * functions/src/shared/classroomSecrets.js
 *
 * The one sanctioned way any trusted (Admin SDK) server code reads
 * classroomJoinCode/classroomStudentJoinCode/deviceResetPin/
 * visitorAccessCode, now that these four fields are being migrated out
 * of the parent `classrooms/{id}` document into the Admin-SDK-only
 * `classrooms/{id}/secrets/main` subcollection (see firestore.rules'
 * own comment on that subcollection, and
 * functions/src/migrations/backfillClassroomSecrets.js for the one-time
 * copy of pre-existing classrooms' embedded fields into it).
 *
 * DELIBERATELY FALLS BACK to the legacy embedded field whenever its own
 * `secrets/main` document doesn't exist yet (pre-backfill) or is
 * missing a specific field — this release is additive-only, not a
 * cutover: the legacy fields stay on the parent document, unremoved,
 * for now (see this release's own migration notes), so any reader using
 * THIS helper works correctly both before and after
 * backfillClassroomSecrets.js actually runs, with no coordination
 * required between "deploy this code" and "run that script."
 *
 * At the time this was written, no existing Cloud Function reads any of
 * these four fields at all (confirmed by a repo-wide grep of functions/
 * before this file existed — every prior read site was client-side
 * only). This helper exists so the FIRST such Cloud Function — today or
 * in the future — has a single, correct, already-reviewed place to read
 * them from, rather than re-deriving this same fallback logic ad hoc.
 */

const SECRET_FIELDS = Object.freeze(['classroomJoinCode', 'classroomStudentJoinCode', 'deviceResetPin', 'visitorAccessCode']);
const SECRETS_DOC_ID = 'main';

export function secretsDocRef(adminDb, classroomId) {
  return adminDb.collection('classrooms').doc(classroomId).collection('secrets').doc(SECRETS_DOC_ID);
}

/**
 * Returns `{ classroomJoinCode, classroomStudentJoinCode, deviceResetPin,
 * visitorAccessCode }` (each possibly `null` if never set) for a real
 * classroom, or `null` if the classroom itself doesn't exist. Reads
 * both documents in parallel — never assumes the subcollection document
 * exists.
 */
export async function readClassroomSecrets(adminDb, classroomId) {
  const classroomRef = adminDb.collection('classrooms').doc(classroomId);
  const [classroomSnap, secretsSnap] = await Promise.all([classroomRef.get(), secretsDocRef(adminDb, classroomId).get()]);
  if (!classroomSnap.exists) return null;

  const classroom = classroomSnap.data();
  const secrets = secretsSnap.exists ? secretsSnap.data() : {};

  const result = {};
  for (const field of SECRET_FIELDS) {
    result[field] = Object.prototype.hasOwnProperty.call(secrets, field) ? secrets[field] : classroom[field] ?? null;
  }
  return result;
}

export { SECRET_FIELDS, SECRETS_DOC_ID };
