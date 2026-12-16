/**
 * functions/src/connectionStatusSync/outboxRepository.js
 *
 * Firestore-only CRUD for the connectionStatusSyncOutbox collection —
 * the durable record of every connection-status change that needs to
 * reach Learning Hub. Admin-SDK-only, no client ever reads or writes
 * this collection (no firestore.rules entry exists or is needed for
 * it — this file's own header comment, and this repository's
 * firestore.rules file itself, both confirm there is no trailing
 * catch-all `match /{document=**}` rule, so Firestore's own default
 * deny-everything-unmatched behavior already makes this collection
 * unreachable by any client, with zero rules change required).
 *
 * ONE delivery mechanism, not two: createIfAbsent() below NEVER
 * attempts delivery itself — see onLearnerConnectionStatusChange.js's
 * own header comment for why. Every delivery attempt, the very first
 * one included, goes through claim()/completeSuccess()/completeFailure()
 * in processConnectionSyncOutbox.js, the one common worker. This is
 * what makes "the initial delivery and every scheduled retry use the
 * same claim-and-lease mechanism" true by construction, not by
 * convention — there is no code path that can deliver without first
 * acquiring a lease.
 *
 * DOCUMENT SHAPE:
 *   Immutable event description (written exactly once, at genuine
 *   first creation, never touched again by anything):
 *     relationshipId, learnerProfileId, classroomId, status
 *     ('ACTIVE'|'REVOKED'), versionSeconds, versionNanos, createdAt
 *   Mutable processing state (touched ONLY by claim/complete* below):
 *     attempts, deliveredAt, needsManualReview, leaseToken, leaseExpiresAt
 */

const OUTBOX_COLLECTION = 'connectionStatusSyncOutbox';
const MAX_ATTEMPTS = 10;

function outboxRef(adminDb, eventId) {
  return adminDb.collection(OUTBOX_COLLECTION).doc(eventId);
}

/**
 * Idempotent, transactional creation. If an outbox document already
 * exists at this eventId (a redelivered trigger invocation for the
 * SAME underlying Firestore write — eventId is deterministic from
 * (relationshipId, version), see eventVersion.js), this is a complete
 * no-op: it returns before touching anything, so `attempts`,
 * `deliveredAt`, `needsManualReview`, and any live lease are never
 * reset by a duplicate delivery, no matter how many times the trigger
 * fires for the same write.
 *
 * @param {import('firebase-admin/firestore').Firestore} adminDb
 * @param {{eventId: string, relationshipId: string, learnerProfileId: string, classroomId: string, status: 'ACTIVE'|'REVOKED', versionSeconds: number, versionNanos: number}} event
 * @returns {Promise<boolean>} true if a new entry was actually created, false if it already existed
 */
export async function createIfAbsent(adminDb, event) {
  const ref = outboxRef(adminDb, event.eventId);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) return false;
    tx.set(ref, {
      relationshipId: event.relationshipId,
      learnerProfileId: event.learnerProfileId,
      classroomId: event.classroomId,
      status: event.status,
      versionSeconds: event.versionSeconds,
      versionNanos: event.versionNanos,
      createdAt: new Date().toISOString(),
      attempts: 0,
      deliveredAt: null,
      needsManualReview: false,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    return true;
  });
}

/**
 * Returns up to `limit` outbox entries eligible for a delivery attempt
 * right now: not yet delivered, not already flagged for manual review,
 * and not currently under a live (unexpired) lease held by another
 * worker. This is a plain query (not a transaction) — claim() below is
 * what makes the actual claim race-safe; this is only the candidate
 * list.
 */
/**
 * REQUIRES A FIRESTORE COMPOSITE INDEX — not yet added to
 * firestore.indexes.json, not deployed, per explicit instruction to
 * document only. Two equality filters (deliveredAt, needsManualReview)
 * plus an orderBy on a third, different field (createdAt) is exactly
 * the shape Firestore's own indexing rules require a composite index
 * for — the automatic single-field indexes Firestore maintains by
 * default cannot satisfy this combination. The exact entry this
 * collection would need, in the same shape as this repository's
 * existing firestore.indexes.json entries:
 *
 *   {
 *     "collectionGroup": "connectionStatusSyncOutbox",
 *     "queryScope": "COLLECTION",
 *     "fields": [
 *       { "fieldPath": "deliveredAt", "order": "ASCENDING" },
 *       { "fieldPath": "needsManualReview", "order": "ASCENDING" },
 *       { "fieldPath": "createdAt", "order": "ASCENDING" }
 *     ]
 *   }
 *
 * The local Firestore emulator does not enforce index requirements by
 * default, so this query already runs successfully in every test in
 * this repository — that does NOT mean it is deployable as-is against
 * production without this index existing first.
 */
export async function listClaimable(adminDb, { limit = 25, now = Date.now() } = {}) {
  // ORDERED BY createdAt, oldest first -- without this, Firestore's
  // default ordering for an unordered query is unspecified and not
  // guaranteed to be creation-time order. Under sustained volume
  // (more claimable entries than `limit` at once), an unordered query
  // risks the same arbitrary subset being returned sweep after sweep,
  // starving older entries indefinitely behind newer ones that happen
  // to sort first. FIFO processing order removes that risk entirely.
  const snap = await adminDb
    .collection(OUTBOX_COLLECTION)
    .where('deliveredAt', '==', null)
    .where('needsManualReview', '==', false)
    .orderBy('createdAt', 'asc')
    .limit(limit)
    .get();
  return snap.docs.filter((doc) => {
    const data = doc.data();
    return !data.leaseExpiresAt || new Date(data.leaseExpiresAt).getTime() <= now;
  });
}

/**
 * Attempts to claim one outbox entry for delivery. Transactional,
 * re-reads immediately before writing (not relying on listClaimable()'s
 * own read, which may be stale by the time this runs) — this is what
 * makes two overlapping workers racing for the SAME entry safe:
 * Firestore serializes conflicting transactions against the same
 * document, so only one of two simultaneous claim attempts can ever
 * commit; the other re-reads the just-set lease and correctly returns
 * false.
 *
 * @returns {Promise<{claimed: boolean, leaseToken: string|null, data: object|null}>}
 */
export async function claim(adminDb, eventId, { leaseToken, leaseDurationMs, now = Date.now() }) {
  const ref = outboxRef(adminDb, eventId);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { claimed: false, leaseToken: null, data: null };
    const data = snap.data();
    if (data.deliveredAt || data.needsManualReview) return { claimed: false, leaseToken: null, data };
    const leaseIsLive = data.leaseExpiresAt && new Date(data.leaseExpiresAt).getTime() > now;
    if (leaseIsLive) return { claimed: false, leaseToken: null, data }; // another worker already holds a live lease
    tx.update(ref, { leaseToken, leaseExpiresAt: new Date(now + leaseDurationMs).toISOString() });
    return { claimed: true, leaseToken, data };
  });
}

/**
 * Marks a delivery attempt successful — but ONLY if `leaseToken` still
 * matches what's currently stored. If a slow HTTP request outlives its
 * own lease, a second worker may have already reclaimed (and possibly
 * already completed) this entry; this worker's own completion must
 * then discard itself silently rather than overwrite whatever the
 * newer worker already did. This is the one mechanism that makes "a
 * previous worker must never overwrite a newer worker's state" true —
 * every completion, success or failure, re-verifies ownership inside
 * the SAME transaction that writes the outcome, never trusting that
 * the lease it claimed earlier is still the live one.
 *
 * @returns {Promise<boolean>} true if this worker's result was actually applied, false if discarded (lease was no longer owned)
 */
export async function completeSuccess(adminDb, eventId, { leaseToken, now = Date.now() }) {
  const ref = outboxRef(adminDb, eventId);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const data = snap.data();
    if (data.leaseToken !== leaseToken) return false; // lease replaced by a newer worker -- discard, never overwrite
    tx.update(ref, { deliveredAt: new Date(now).toISOString(), leaseToken: null, leaseExpiresAt: null });
    return true;
  });
}

/**
 * Marks a delivery attempt failed — same ownership re-verification as
 * completeSuccess(). Increments `attempts` only if this worker still
 * owns the lease; flips `needsManualReview` once MAX_ATTEMPTS is
 * reached, with a distinctly-tagged log line for Cloud Logging
 * discoverability (see this file's own TERMINAL FAILURE log below).
 *
 * @returns {Promise<{applied: boolean, needsManualReview: boolean}>}
 */
export async function completeFailure(adminDb, eventId, { leaseToken }) {
  const ref = outboxRef(adminDb, eventId);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { applied: false, needsManualReview: false };
    const data = snap.data();
    if (data.leaseToken !== leaseToken) return { applied: false, needsManualReview: false }; // lease replaced -- discard
    const attempts = (data.attempts || 0) + 1;
    const needsManualReview = attempts >= MAX_ATTEMPTS;
    tx.update(ref, { attempts, leaseToken: null, leaseExpiresAt: null, needsManualReview });
    if (needsManualReview) {
      // Distinctly-tagged, filterable in Cloud Logging -- see this
      // repo's own operational runbook for the exact query. Logs ONLY
      // the eventId (an opaque, already-non-secret string derived from
      // a relationshipId + timestamp) -- never learnerProfileId,
      // classroomId, or any other identifying field.
      console.error(`[connectionSyncOutbox] TERMINAL FAILURE after ${attempts} attempts: ${eventId}`);
    }
    return { applied: true, needsManualReview };
  });
}

export const OUTBOX_MAX_ATTEMPTS = MAX_ATTEMPTS;
export const OUTBOX_COLLECTION_NAME = OUTBOX_COLLECTION;
