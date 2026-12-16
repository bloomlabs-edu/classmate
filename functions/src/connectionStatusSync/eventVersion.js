/**
 * functions/src/connectionStatusSync/eventVersion.js
 *
 * A reliable, monotonic version signal for one
 * learnerClassroomRelationships document, derived from Firestore's own
 * server-assigned document updateTime — NOT from any document field.
 *
 * Why not a document field (updatedAt, or a new statusVersion field):
 * verified directly against every write path to this collection —
 * PENDING creation and PENDING->ACTIVE activation both set `updatedAt`,
 * but the two client-side writes (ACTIVE->REVOKED, PENDING->REJECTED;
 * see repositories/firestoreLearnerConnectionRepository.js) are
 * restricted by firestore.rules' own `affectedKeys().hasOnly([...])`
 * allowlist to touch ONLY status + their own *At/*ByUid fields — adding
 * `updatedAt` or any new field to those writes would require a rules
 * change, which is explicitly out of scope for this work. Firestore's
 * own `updateTime` is set by the platform on every committed write
 * regardless of which fields the writer touched, requires zero code or
 * rules change anywhere, and is strictly increasing per document by
 * construction.
 *
 * PRECISION: a Firestore Timestamp carries SECONDS (since epoch) and
 * NANOSECONDS (0-999,999,999) as two separate integers, each safely
 * within Number.MAX_SAFE_INTEGER (~9.007e15) on its own. Combining them
 * into one number (e.g. seconds * 1e9 + nanoseconds) overflows that
 * limit almost immediately at current epoch values (~1.8e9 seconds *
 * 1e9 ~= 1.8e18) — this module deliberately never does that. Versions
 * are compared as a TUPLE, never combined into a single Number.
 */

/**
 * @param {import('firebase-admin/firestore').Timestamp} timestamp - a document's own `.updateTime` (or `.createTime`), never a document FIELD
 * @returns {{versionSeconds: number, versionNanos: number}}
 */
export function extractVersion(timestamp) {
  return { versionSeconds: timestamp.seconds, versionNanos: timestamp.nanoseconds };
}

/**
 * Deterministic, collision-safe event id for one (relationship, version)
 * pair. Two different Cloud Functions invocations observing the exact
 * SAME committed Firestore write (e.g. a redelivered Eventarc event, or
 * this module's own trigger and worker independently recomputing it)
 * always produce the IDENTICAL string, because `version` is itself a
 * property of the committed document state, not of the invocation. This
 * is what makes outbox-entry creation idempotent by construction (see
 * outboxRepository.js's own createIfAbsent()) — a redelivered event maps
 * to the SAME outbox document, never a new one.
 *
 * relationshipId already contains an underscore (buildRelationshipId()
 * is `${learnerProfileId}_${classroomId}`) — appending more segments
 * with the same separator is still unambiguous here because this id is
 * never parsed back apart, only ever used as an opaque Firestore
 * document key and compared for equality.
 *
 * @param {string} relationshipId
 * @param {{versionSeconds: number, versionNanos: number}} version
 * @returns {string}
 */
export function buildEventId(relationshipId, version) {
  return `${relationshipId}_${version.versionSeconds}_${version.versionNanos}`;
}

/**
 * True if `a` is strictly newer than `b`. Never combines the two
 * components into one number — see this file's own header comment.
 * @param {{versionSeconds: number, versionNanos: number}} a
 * @param {{versionSeconds: number, versionNanos: number}} b
 */
export function isNewerVersion(a, b) {
  if (a.versionSeconds !== b.versionSeconds) return a.versionSeconds > b.versionSeconds;
  return a.versionNanos > b.versionNanos;
}
