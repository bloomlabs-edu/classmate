/**
 * functions/src/connectionStatusSync/onLearnerConnectionStatusChange.js
 *
 * A Firestore trigger (new pattern for this repository — every other
 * Cloud Function here is `onRequest`; confirmed by reading
 * functions/index.js's own full export list before writing this) that
 * observes learnerClassroomRelationships/{relationshipId} writes and
 * records an outbox entry for the two transitions Learning Hub needs
 * to know about: PENDING -> ACTIVE (teacher activation,
 * ConnectLearningHubView.js's review queue) and ACTIVE -> REVOKED
 * (teacher revocation, PR #31). PENDING -> REJECTED is deliberately
 * out of scope — Learning Hub's own local membership model has no
 * 'rejected' concept today (confirmed directly against
 * app/repository/classroom-connection-service.js), so including it
 * here would need Learning Hub UI changes beyond this work's scope.
 *
 * THIS FUNCTION NEVER ATTEMPTS DELIVERY ITSELF. It only ever calls
 * outboxRepository.createIfAbsent() — the one common worker,
 * processConnectionSyncOutbox.js, is the ONLY code path that ever
 * calls Learning Hub. This is deliberate, not an oversight: a design
 * where the trigger ALSO attempted an immediate delivery, with the
 * scheduled worker as a separate retry path, would mean two different
 * code paths could independently send the same event without ever
 * acquiring a lease — exactly what was flagged as unacceptable. With
 * only one delivery path, "the initial delivery and every retry use
 * the same claim-and-lease mechanism" is true by construction.
 *
 * NEVER writes back to learnerClassroomRelationships itself — reads
 * only. ClassMate's own relationship document remains the sole
 * authority for connection status; this trigger is a one-way observer.
 */

import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { extractVersion, buildEventId } from './eventVersion.js';
import { createIfAbsent } from './outboxRepository.js';

const RELEVANT_STATUSES = new Set(['ACTIVE', 'REVOKED']);

/**
 * @param {import('firebase-functions/v2/firestore').Change<import('firebase-admin/firestore').DocumentSnapshot>} change
 * @param {{adminDb: import('firebase-admin/firestore').Firestore}} deps
 */
export async function handleLearnerConnectionStatusChange(change, deps) {
  // The real onDocumentUpdated event's own type signature is
  // `Change<QueryDocumentSnapshot> | undefined` -- `event.data` itself
  // can be undefined, not just a field on it. Guarded here (the pure,
  // testable core), not only in the registerOnLearnerConnectionStatusChange
  // wrapper, so this exact case is directly testable the same way every
  // other case in this function already is.
  if (!change) return;
  const before = change.before.data();
  const after = change.after.data();
  if (!before || !after) return; // defensive -- onDocumentUpdated always has both, but never assume

  const isActivation = before.status !== 'ACTIVE' && after.status === 'ACTIVE';
  const isRevocation = before.status === 'ACTIVE' && after.status === 'REVOKED';
  if (!isActivation && !isRevocation) return; // nothing relevant changed -- including no-op field-only updates
  if (!RELEVANT_STATUSES.has(after.status)) return; // defensive, redundant with the above but explicit

  const version = extractVersion(change.after.updateTime);
  const relationshipId = change.after.id;
  const eventId = buildEventId(relationshipId, version);

  await createIfAbsent(deps.adminDb, {
    eventId,
    relationshipId,
    learnerProfileId: after.learnerProfileId,
    classroomId: after.classroomId,
    status: after.status,
    versionSeconds: version.versionSeconds,
    versionNanos: version.versionNanos,
  });
}

/**
 * The actual Cloud Function export, wired in functions/index.js.
 * @param {import('firebase-admin/firestore').Firestore} adminDb
 */
export function registerOnLearnerConnectionStatusChange(adminDb) {
  return onDocumentUpdated('learnerClassroomRelationships/{relationshipId}', async (event) => {
    await handleLearnerConnectionStatusChange(event.data, { adminDb });
  });
}
