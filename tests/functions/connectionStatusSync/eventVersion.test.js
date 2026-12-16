/**
 * tests/functions/connectionStatusSync/eventVersion.test.js
 *
 * Pure-logic unit tests (no emulator) for
 * functions/src/connectionStatusSync/eventVersion.js — version
 * extraction, deterministic event-id construction, and precision-safe
 * tuple comparison.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractVersion, buildEventId, isNewerVersion } from '../../../functions/src/connectionStatusSync/eventVersion.js';

test('extractVersion reads seconds/nanoseconds as two separate fields, never combining them', () => {
  const version = extractVersion({ seconds: 1_800_000_000, nanoseconds: 123_456_789 });
  assert.deepEqual(version, { versionSeconds: 1_800_000_000, versionNanos: 123_456_789 });
});

test('buildEventId is deterministic: the exact same (relationshipId, version) always produces the identical string', () => {
  const version = { versionSeconds: 1_800_000_000, versionNanos: 42 };
  const a = buildEventId('learner-1_classroom-1', version);
  const b = buildEventId('learner-1_classroom-1', version);
  assert.equal(a, b);
  assert.equal(a, 'learner-1_classroom-1_1800000000_42');
});

test('buildEventId produces different ids for different versions of the SAME relationship', () => {
  const a = buildEventId('learner-1_classroom-1', { versionSeconds: 1, versionNanos: 0 });
  const b = buildEventId('learner-1_classroom-1', { versionSeconds: 2, versionNanos: 0 });
  assert.notEqual(a, b);
});

test('buildEventId produces different ids for different relationships at the identical version', () => {
  const version = { versionSeconds: 1, versionNanos: 0 };
  const a = buildEventId('learner-1_classroom-1', version);
  const b = buildEventId('learner-2_classroom-1', version);
  assert.notEqual(a, b);
});

test('isNewerVersion: a later second wins regardless of nanoseconds', () => {
  assert.equal(isNewerVersion({ versionSeconds: 2, versionNanos: 0 }, { versionSeconds: 1, versionNanos: 999_999_999 }), true);
});

test('isNewerVersion: same second, later nanoseconds wins', () => {
  assert.equal(isNewerVersion({ versionSeconds: 5, versionNanos: 500 }, { versionSeconds: 5, versionNanos: 499 }), true);
});

test('isNewerVersion: identical version is never "newer" (duplicate/replay case)', () => {
  const v = { versionSeconds: 5, versionNanos: 500 };
  assert.equal(isNewerVersion(v, v), false);
});

test('isNewerVersion: an OLDER version is correctly identified as not newer, even with larger nanoseconds (stale/out-of-order case)', () => {
  assert.equal(isNewerVersion({ versionSeconds: 1, versionNanos: 999_999_999 }, { versionSeconds: 2, versionNanos: 0 }), false);
});

test('PRECISION PROOF: realistic current epoch seconds, combined the naive way (seconds * 1e9 + nanos), would exceed Number.MAX_SAFE_INTEGER — confirming why this module never does that', () => {
  const seconds = 1_800_000_000; // realistic current epoch value
  const naiveCombined = seconds * 1_000_000_000 + 999_999_999;
  assert.equal(naiveCombined > Number.MAX_SAFE_INTEGER, true, 'the naive combination really does overflow at realistic values -- this is why eventVersion.js never performs it');
  // ...yet both components individually, and this module's own tuple
  // comparison, stay exact:
  assert.equal(Number.isSafeInteger(seconds), true);
  assert.equal(Number.isSafeInteger(999_999_999), true);
});
