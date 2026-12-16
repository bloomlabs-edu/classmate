/**
 * functions/src/connectionStatusSync/processConnectionSyncOutbox.js
 *
 * ClassMate's first scheduled Cloud Function (confirmed by reading
 * functions/index.js's full export list before writing this — every
 * existing function is onRequest or the new onDocumentUpdated trigger
 * alongside this file). THE ONE common worker — the only code path in
 * this entire feature that ever calls Learning Hub. The Firestore
 * trigger (onLearnerConnectionStatusChange.js) only ever creates an
 * outbox entry; it never delivers. Every delivery attempt, the first
 * one included, goes through claim() -> callSyncClassroomConnectionStatus()
 * -> completeSuccess()/completeFailure() below, every single time this
 * function runs on its schedule. There is no separate "first attempt"
 * code path to keep in sync with the retry path, because there is only
 * one path.
 *
 * LEASE DURATION: comfortably above this bridge's own existing
 * cross-project call timeout (FETCH_TIMEOUT_MS = 20s in Learning Hub's
 * redeemClassroomConnection.js) so a legitimately slow call is never
 * preempted mid-flight under normal conditions, while a genuinely
 * crashed/hung worker doesn't block an entry indefinitely.
 */
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { randomUUID } from 'node:crypto';
import { listClaimable, claim, completeSuccess, completeFailure } from './outboxRepository.js';
import { callSyncClassroomConnectionStatus as defaultCallSyncClassroomConnectionStatus } from './callSyncClassroomConnectionStatus.js';

export const LEASE_DURATION_MS = 3 * 60 * 1000; // 3 minutes

/**
 * Processes every currently-claimable outbox entry once. Exported as a
 * plain async function (not the onSchedule wrapper itself) so tests can
 * call it directly with injected deps, matching this repo's own
 * established "extract pure/testable logic, wrap separately for the
 * platform" convention.
 *
 * @param {object} deps
 * @param {import('firebase-admin/firestore').Firestore} deps.adminDb
 * @param {typeof defaultCallSyncClassroomConnectionStatus} [deps.callSyncClassroomConnectionStatus] - TEST-ONLY override
 * @param {number} [deps.leaseDurationMs]
 * @param {() => string} [deps.makeLeaseToken] - TEST-ONLY override, otherwise a real random UUID per claim
 */
export async function processConnectionSyncOutboxOnce(deps) {
  const adminDb = deps.adminDb;
  const callSync = deps.callSyncClassroomConnectionStatus ?? defaultCallSyncClassroomConnectionStatus;
  const leaseDurationMs = deps.leaseDurationMs ?? LEASE_DURATION_MS;
  const makeLeaseToken = deps.makeLeaseToken ?? randomUUID;

  const candidates = await listClaimable(adminDb);
  let processed = 0;

  for (const doc of candidates) {
    const eventId = doc.id;
    const leaseToken = makeLeaseToken();
    const claimResult = await claim(adminDb, eventId, { leaseToken, leaseDurationMs });
    if (!claimResult.claimed) continue; // already delivered, under manual review, or another worker holds a live lease

    const data = claimResult.data;
    let delivered = false;
    try {
      delivered = await callSync({
        learnerProfileId: data.learnerProfileId,
        classroomId: data.classroomId,
        status: data.status,
        versionSeconds: data.versionSeconds,
        versionNanos: data.versionNanos,
        eventId,
      });
    } catch (err) {
      // Belt-and-suspenders: callSync already fails closed internally
      // (never throws, per its own contract) but a defect or test
      // override that throws must not crash this worker mid-sweep —
      // same pattern this bridge already uses elsewhere.
      console.error('[connectionSyncOutbox] callSyncClassroomConnectionStatus threw unexpectedly:', err && err.message);
      delivered = false;
    }

    if (delivered) {
      await completeSuccess(adminDb, eventId, { leaseToken });
    } else {
      await completeFailure(adminDb, eventId, { leaseToken });
    }
    processed += 1;
  }

  return { processed };
}

/**
 * EXECUTION LIMITS, reasoned explicitly against this feature's own
 * other constants (not left at platform defaults):
 *
 *   timeoutSeconds: 120 (2 minutes). Up to 4 full CALL_TIMEOUT_MS
 *   (callSyncClassroomConnectionStatus.js, 30s) cycles fit sequentially
 *   within this budget even in a worst case where every attempt in the
 *   sweep times out -- comfortable headroom for this feature's actual
 *   expected volume (a handful of teacher activation/revocation events,
 *   not dozens at once). Deliberately kept BELOW LEASE_DURATION_MS (3
 *   minutes, 180s): if a sweep genuinely runs long enough to be killed
 *   by this timeout, every lease it had claimed is still guaranteed to
 *   expire shortly afterward (at claim-time + 180s) and become
 *   reclaimable by a later sweep -- the function is never killed WHILE
 *   holding a lease that looks falsely "fresh" to the next invocation
 *   for longer than necessary. An extreme sweep (e.g. 25 simultaneous
 *   entries all timing out) would not finish within 120s -- this is
 *   safe, not a correctness gap: whatever this sweep doesn't finish is
 *   left with an expired-or-expiring lease, claimable again on the very
 *   next minute's tick (see outboxRepository.js's own claim()).
 *
 *   memory: 256MiB. This function does a handful of Firestore
 *   reads/writes and at most `limit` (25) sequential HTTP calls with no
 *   large payloads or in-memory buffering -- a modest, standard
 *   allocation, not the platform's 256MiB default-by-omission but an
 *   explicit, deliberate choice at that same value.
 */
export const WORKER_TIMEOUT_SECONDS = 120;
export const WORKER_MEMORY = '256MiB';

export function registerProcessConnectionSyncOutbox(adminDb) {
  // Every minute -- the finest granularity Cloud Scheduler supports --
  // matching the existing shipped UI's own "immediately" promise
  // (ConnectLearningHubView.js's revoke confirmation dialog) as closely
  // as a polling design reasonably can.
  return onSchedule(
    { schedule: '* * * * *', timeoutSeconds: WORKER_TIMEOUT_SECONDS, memory: WORKER_MEMORY },
    async () => {
      await processConnectionSyncOutboxOnce({ adminDb });
    }
  );
}
