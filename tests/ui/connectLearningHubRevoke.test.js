/**
 * tests/ui/connectLearningHubRevoke.test.js
 *
 * Focused click/interaction coverage for ui/views/ConnectLearningHubView.js's
 * teacher-facing Revoke action on ACTIVE learner-classroom relationships
 * (see that file's own onRevoke() / renderDecidedRow() for the
 * implementation this exercises). Real Chromium, matching this
 * directory's other UI tests involving live DOM event wiring (e.g.
 * tests/ui/assignmentCompletionToggle.test.js).
 *
 * repositories/firestoreLearnerConnectionRepository.js is stubbed (same
 * reason tests/ui/assignmentCompletionToggle.test.js stubs
 * services/workspaceService.js: it's a real Firestore read/write with no
 * emulator or auth session available to this standalone render) with a
 * controllable fake that mutates window.__testHooks.relationships in
 * place, so a revoke's effect is actually visible to the very next
 * listRelationshipsForClassroom() refetch call, the same way a real
 * Firestore write would be. services/learnerConnectionActivationService.js,
 * services/authService.js, services/notificationService.js, and
 * ui/views/StudentAccessView.js are stubbed purely because they are
 * statically imported by ConnectLearningHubView.js and each pulls in a
 * live Firestore/network module transitively that this render never
 * needs to exercise — none of their real behavior is under test here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CONTENT_TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json' };

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body></body></html>');
      return;
    }
    const filePath = path.join(REPO_ROOT, urlPath);
    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let server;
let port;
let browser;
let page;

test.before(async () => {
  ({ server, port } = await startStaticServer());
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);

  await page.route('**/js/repositories/firestoreLearnerConnectionRepository.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `
        import { buildRelationshipId } from '/js/models/LearnerConnection.js';

        export function listRelationshipsForClassroom(classroomId) {
          window.__testHooks.listCalls.push(classroomId);
          return Promise.resolve(window.__testHooks.relationships);
        }

        function applyRevoke(relationshipId, teacherUid) {
          window.__testHooks.relationships = window.__testHooks.relationships.map((r) =>
            buildRelationshipId(r.learnerProfileId, r.classroomId) === relationshipId
              ? { ...r, status: 'REVOKED', revokedAt: 'test-time', revokedByUid: teacherUid }
              : r
          );
        }

        export function revokeRelationship(relationshipId, teacherUid) {
          window.__testHooks.revokeCalls.push({ relationshipId, teacherUid });
          const behavior = window.__testHooks.revokeBehavior || 'resolve';
          if (behavior === 'reject') return Promise.reject(new Error('simulated failure'));
          if (behavior === 'pending') {
            return new Promise((resolve, reject) => {
              // Keyed by relationshipId, not a single shared slot --
              // two different relationships revoking at the same time
              // must each get their own independently resolvable
              // promise, exactly like two real, separate Firestore
              // writes in flight at once would.
              window.__testHooks.pendingRevokes[relationshipId] = {
                resolve: () => { applyRevoke(relationshipId, teacherUid); resolve(); },
                reject,
              };
            });
          }
          applyRevoke(relationshipId, teacherUid);
          return Promise.resolve();
        }

        export function rejectRelationship() { return Promise.resolve(); }
      `,
    })
  );
  await page.route('**/js/services/learnerConnectionActivationService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'export function activateLearnerConnection() { return Promise.resolve({ ok: true }); }\n' })
  );
  await page.route('**/js/services/authService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: "export function getIdToken() { return Promise.resolve('fake-token'); }\n" })
  );
  await page.route('**/js/services/notificationService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'export function publishNotificationIfAbsent() { return Promise.resolve(null); }\n' })
  );
  await page.route('**/js/ui/views/StudentAccessView.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'export function copyText() {}\n' })
  );
});

test.after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

function makeRelationship(overrides) {
  return {
    learnerProfileId: 'learner-1',
    classroomId: 'c1',
    status: 'ACTIVE',
    createdAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    ...overrides,
  };
}

async function withConnectHubView(run, { relationships, revokeBehavior = 'resolve', confirmReturn = true } = {}) {
  return page.evaluate(
    async ({ runSrc, relationships, revokeBehavior, confirmReturn }) => {
      document.querySelectorAll('.toast-container').forEach((el) => el.remove());

      window.__testHooks = {
        relationships,
        revokeBehavior,
        revokeCalls: [],
        listCalls: [],
        confirmMessages: [],
        confirmReturn,
        pendingRevokes: {},
      };
      window.confirm = (message) => {
        window.__testHooks.confirmMessages.push(message);
        return window.__testHooks.confirmReturn;
      };

      const { renderConnectLearningHubView } = await import('/js/ui/views/ConnectLearningHubView.js');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const classroom = { id: 'c1', classroomName: 'Test Classroom', teams: [], classroomStudentJoinCode: 'ABC123' };
      renderConnectLearningHubView(container, { classroom, currentUser: { uid: 'teacher-1' }, onBack: () => {} });

      // Flush the initial listRelationshipsForClassroom() microtask + its rerender.
      await new Promise((resolve) => setTimeout(resolve, 0));

      // eslint-disable-next-line no-eval
      const runFn = (0, eval)(runSrc);
      const result = await runFn({ container });
      container.remove();
      return result;
    },
    { runSrc: run, relationships, revokeBehavior, confirmReturn }
  );
}

test('ACTIVE-only Revoke visibility: ACTIVE rows show a Revoke button, REJECTED/REVOKED rows show none', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      const rows = Array.from(container.querySelectorAll('.connect-learning-hub__row'));
      return rows.map((row) => ({
        status: row.querySelector('.connect-learning-hub__status-badge')?.textContent,
        hasRevokeButton: !!row.querySelector('.btn--danger-text'),
      }));
    })`,
    {
      relationships: [
        makeRelationship({ learnerProfileId: 'learner-active', status: 'ACTIVE' }),
        makeRelationship({ learnerProfileId: 'learner-rejected', status: 'REJECTED' }),
        makeRelationship({ learnerProfileId: 'learner-revoked', status: 'REVOKED' }),
      ],
    }
  );

  assert.equal(result.length, 3);
  const active = result.find((r) => r.status === 'Verified');
  const rejected = result.find((r) => r.status === 'Rejected');
  const revoked = result.find((r) => r.status === 'Revoked');
  assert.equal(active.hasRevokeButton, true, 'an ACTIVE relationship must show Revoke');
  assert.equal(rejected.hasRevokeButton, false, 'a REJECTED relationship must never show Revoke');
  assert.equal(revoked.hasRevokeButton, false, 'an already-REVOKED relationship must never show Revoke again');
});

test('confirmation dialog: clicking Revoke prompts with the exact warning before doing anything', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      container.querySelector('.btn--danger-text').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        confirmMessages: window.__testHooks.confirmMessages,
        revokeCalls: window.__testHooks.revokeCalls,
      };
    })`,
    { relationships: [makeRelationship()] }
  );

  assert.equal(result.confirmMessages.length, 1);
  assert.match(result.confirmMessages[0], /Revoke this learner's connection/);
  assert.match(result.confirmMessages[0], /can't be undone/);
  assert.equal(result.revokeCalls.length, 1, 'confirming proceeds to the actual revoke call');
});

test('cancel behaviour: dismissing the confirmation performs no revoke and leaves the row untouched', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      container.querySelector('.btn--danger-text').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const row = container.querySelector('.connect-learning-hub__row');
      return {
        revokeCalls: window.__testHooks.revokeCalls,
        listCalls: window.__testHooks.listCalls,
        status: row.querySelector('.connect-learning-hub__status-badge')?.textContent,
        buttonText: row.querySelector('.btn--danger-text')?.textContent,
      };
    })`,
    { relationships: [makeRelationship()], confirmReturn: false }
  );

  assert.equal(result.revokeCalls.length, 0, 'cancelling must never call revokeRelationship');
  assert.equal(result.listCalls.length, 1, 'no refetch happens either -- only the initial load');
  assert.equal(result.status, 'Verified', 'the relationship stays ACTIVE');
  assert.equal(result.buttonText, 'Revoke', 'the button returns to its normal label, never stuck mid-action');
});

test('successful revocation: the row updates to Revoked, the Revoke button disappears, a toast is shown, and the queue is refetched', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      container.querySelector('.btn--danger-text').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const row = container.querySelector('.connect-learning-hub__row');
      return {
        status: row.querySelector('.connect-learning-hub__status-badge')?.textContent,
        hasRevokeButton: !!row.querySelector('.btn--danger-text'),
        toastText: document.querySelector('.toast')?.textContent,
        listCallCount: window.__testHooks.listCalls.length,
        revokeCallCount: window.__testHooks.revokeCalls.length,
      };
    })`,
    { relationships: [makeRelationship()] }
  );

  assert.equal(result.revokeCallCount, 1);
  assert.equal(result.listCallCount, 2, 'one initial load plus one refetch after a successful revoke');
  assert.equal(result.status, 'Revoked');
  assert.equal(result.hasRevokeButton, false, 'a just-revoked row can never be revoked again');
  assert.equal(result.toastText, 'Connection revoked.');
});

test('duplicate submission prevention: a second click while the first revoke is still in flight is a no-op', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      const button = container.querySelector('.btn--danger-text');
      button.click(); // starts the in-flight revoke; synchronously disables/replaces the real button in the DOM
      button.click(); // fired on the same (now stale/detached) element -- exercises onRevoke()'s own in-flight guard, not a second real click
      const afterClicksCallCount = window.__testHooks.revokeCalls.length;

      Object.values(window.__testHooks.pendingRevokes)[0].resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const row = container.querySelector('.connect-learning-hub__row');
      return {
        afterClicksCallCount,
        finalCallCount: window.__testHooks.revokeCalls.length,
        finalStatus: row.querySelector('.connect-learning-hub__status-badge')?.textContent,
        toastCount: document.querySelectorAll('.toast').length,
      };
    })`,
    { relationships: [makeRelationship()], revokeBehavior: 'pending' }
  );

  assert.equal(result.afterClicksCallCount, 1, 'the guard must block the second, overlapping click from ever calling revokeRelationship again');
  assert.equal(result.finalCallCount, 1, 'still exactly one call once the in-flight revoke resolves');
  assert.equal(result.finalStatus, 'Revoked');
  assert.equal(result.toastCount, 1, 'exactly one success toast, not one per click');
});

test('generic error handling: a rejected revoke shows the generic action error, never a raw error message, and leaves the row ACTIVE and revocable again', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      container.querySelector('.btn--danger-text').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const row = container.querySelector('.connect-learning-hub__row');
      return {
        status: row.querySelector('.connect-learning-hub__status-badge')?.textContent,
        buttonText: row.querySelector('.btn--danger-text')?.textContent,
        buttonDisabled: row.querySelector('.btn--danger-text')?.disabled,
        actionErrorText: container.querySelector('.connect-learning-hub__action-error')?.textContent,
        toastCount: document.querySelectorAll('.toast').length,
      };
    })`,
    { relationships: [makeRelationship()], revokeBehavior: 'reject' }
  );

  assert.equal(result.status, 'Verified', 'a failed revoke must never leave the UI showing a mutation that did not actually happen');
  assert.equal(result.buttonText, 'Revoke', 'the button recovers from "Revoking..." back to its normal label');
  assert.equal(result.buttonDisabled, false, 'revoke must be retryable after a failure');
  assert.equal(result.actionErrorText, 'Something went wrong. Try again.');
  assert.equal(result.toastCount, 0, 'no success toast on failure');
});

test('per-relationship in-flight isolation: two ACTIVE rows revoke completely independently -- one row in flight never disables the other, each keeps its own duplicate-submission guard, and the two resolve on their own separate timelines', async () => {
  const result = await withConnectHubView(
    `(async ({ container }) => {
      const rowFor = (learnerProfileId) =>
        Array.from(container.querySelectorAll('.connect-learning-hub__row')).find(
          (row) => row.querySelector('.connect-learning-hub__row-id')?.textContent === learnerProfileId
        );
      const buttonFor = (learnerProfileId) => rowFor(learnerProfileId).querySelector('.btn--danger-text');

      const bEnabledInitially = !buttonFor('learner-b').disabled;

      // Start revoking row A and leave its request pending. A second,
      // synchronous click on the SAME (about-to-be-stale) button
      // reference exercises onRevoke()'s own per-relationship
      // duplicate guard for row A specifically -- it must still block,
      // exactly as it did before this was made per-row.
      const rowAButton = buttonFor('learner-a');
      rowAButton.click();
      rowAButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const callsAfterRowADoubleClick = window.__testHooks.revokeCalls.length;
      const rowBWhileAInFlight = buttonFor('learner-b');
      const bEnabledWhileAInFlight = !rowBWhileAInFlight.disabled;
      const bTextWhileAInFlight = rowBWhileAInFlight.textContent;
      const aTextWhileAInFlight = buttonFor('learner-a').textContent;
      const aDisabledWhileAInFlight = buttonFor('learner-a').disabled;

      // Start revoking row B before row A finishes.
      rowBWhileAInFlight.click();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const callsAfterRowBStarts = window.__testHooks.revokeCalls.length;
      const aTextBothInFlight = buttonFor('learner-a').textContent;
      const bTextBothInFlight = buttonFor('learner-b').textContent;
      const aDisabledBothInFlight = buttonFor('learner-a').disabled;
      const bDisabledBothInFlight = buttonFor('learner-b').disabled;

      // Resolve A only -- B must be completely unaffected by A finishing.
      window.__testHooks.pendingRevokes['learner-a_c1'].resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const aStatusAfterAResolves = rowFor('learner-a').querySelector('.connect-learning-hub__status-badge')?.textContent;
      const aHasButtonAfterAResolves = !!rowFor('learner-a').querySelector('.btn--danger-text');
      const bTextAfterAResolves = buttonFor('learner-b').textContent;
      const bDisabledAfterAResolves = buttonFor('learner-b').disabled;

      // Now resolve B.
      window.__testHooks.pendingRevokes['learner-b_c1'].resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const bStatusAfterBResolves = rowFor('learner-b').querySelector('.connect-learning-hub__status-badge')?.textContent;

      return {
        bEnabledInitially,
        callsAfterRowADoubleClick,
        bEnabledWhileAInFlight,
        bTextWhileAInFlight,
        aTextWhileAInFlight,
        aDisabledWhileAInFlight,
        callsAfterRowBStarts,
        aTextBothInFlight,
        bTextBothInFlight,
        aDisabledBothInFlight,
        bDisabledBothInFlight,
        aStatusAfterAResolves,
        aHasButtonAfterAResolves,
        bTextAfterAResolves,
        bDisabledAfterAResolves,
        bStatusAfterBResolves,
      };
    })`,
    {
      relationships: [
        makeRelationship({ learnerProfileId: 'learner-a', classroomId: 'c1' }),
        makeRelationship({ learnerProfileId: 'learner-b', classroomId: 'c1' }),
      ],
      revokeBehavior: 'pending',
    }
  );

  assert.equal(result.bEnabledInitially, true);

  assert.equal(result.callsAfterRowADoubleClick, 1, 'a duplicate click on row A while its OWN revoke is in flight must still be blocked');
  assert.equal(result.bEnabledWhileAInFlight, true, 'row B must remain enabled while a DIFFERENT row (A) is revoking -- the guard must never be global');
  assert.equal(result.bTextWhileAInFlight, 'Revoke', 'row B shows no "Revoking..." state just because row A is revoking');
  assert.equal(result.aTextWhileAInFlight, 'Revoking…');
  assert.equal(result.aDisabledWhileAInFlight, true);

  assert.equal(result.callsAfterRowBStarts, 2, 'starting row B is not blocked by row A\'s own in-flight guard -- both are tracked independently');
  assert.equal(result.aTextBothInFlight, 'Revoking…');
  assert.equal(result.bTextBothInFlight, 'Revoking…');
  assert.equal(result.aDisabledBothInFlight, true);
  assert.equal(result.bDisabledBothInFlight, true);

  assert.equal(result.aStatusAfterAResolves, 'Revoked');
  assert.equal(result.aHasButtonAfterAResolves, false, 'row A can never be revoked again once revoked');
  assert.equal(result.bTextAfterAResolves, 'Revoking…', 'row B is completely unaffected by row A finishing -- it keeps its own independent in-flight state');
  assert.equal(result.bDisabledAfterAResolves, true);

  assert.equal(result.bStatusAfterBResolves, 'Revoked', 'row B resolves correctly on its own, separate timeline');
});
