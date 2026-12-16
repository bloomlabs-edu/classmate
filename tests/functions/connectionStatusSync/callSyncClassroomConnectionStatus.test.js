/**
 * tests/functions/connectionStatusSync/callSyncClassroomConnectionStatus.test.js
 *
 * Pure unit tests (no emulator, no real network) for the outbound
 * call's own timeout handling. The mocked `client.request()` below
 * deliberately mimics real abortable-request behavior (listens to the
 * passed AbortSignal, rejects once it fires) rather than merely
 * ignoring the signal, so these tests prove the timeout mechanism
 * itself, not just that a mock eventually resolves.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callSyncClassroomConnectionStatus } from '../../../functions/src/connectionStatusSync/callSyncClassroomConnectionStatus.js';

function sampleArgs(overrides = {}) {
  return {
    learnerProfileId: 'learner-1',
    classroomId: 'classroom-1',
    status: 'ACTIVE',
    versionSeconds: 1000,
    versionNanos: 0,
    eventId: 'rel-1_1000_0',
    ...overrides,
  };
}

/** A fake client whose request() hangs until the signal aborts, then rejects -- the realistic shape of an abortable HTTP call. */
function hangingGoogleAuth() {
  return {
    getIdTokenClient: async () => ({
      request: (opts) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    }),
  };
}

function immediateSuccessGoogleAuth() {
  return {
    getIdTokenClient: async () => ({
      request: async () => ({ status: 200, data: { ok: true } }),
    }),
  };
}

test('a request that never resolves is aborted at the configured timeout and resolves to false, not left hanging', async () => {
  const start = Date.now();
  const result = await callSyncClassroomConnectionStatus(sampleArgs(), {
    googleAuth: hangingGoogleAuth(),
    timeoutMs: 50, // short, test-only ceiling -- proves the mechanism, not the real 30s default
  });
  const elapsed = Date.now() - start;
  assert.equal(result, false, 'a timed-out call must resolve to false, exactly like any other failure');
  assert.equal(elapsed < 5000, true, 'must resolve promptly at the configured timeout, not hang indefinitely');
});

test('a call that completes well before its timeout still succeeds normally', async () => {
  const result = await callSyncClassroomConnectionStatus(sampleArgs(), {
    googleAuth: immediateSuccessGoogleAuth(),
    timeoutMs: 30_000,
  });
  assert.equal(result, true);
});

test('the default CALL_TIMEOUT_MS is comfortably below the worker\'s own 3-minute lease duration', async () => {
  const { CALL_TIMEOUT_MS } = await import('../../../functions/src/connectionStatusSync/callSyncClassroomConnectionStatus.js');
  const { LEASE_DURATION_MS } = await import('../../../functions/src/connectionStatusSync/processConnectionSyncOutbox.js');
  assert.equal(CALL_TIMEOUT_MS < LEASE_DURATION_MS, true, `CALL_TIMEOUT_MS (${CALL_TIMEOUT_MS}ms) must stay well under LEASE_DURATION_MS (${LEASE_DURATION_MS}ms)`);
  assert.equal(LEASE_DURATION_MS - CALL_TIMEOUT_MS >= 60_000, true, 'at least a full minute of headroom beyond the call timeout before the lease itself could expire');
});
