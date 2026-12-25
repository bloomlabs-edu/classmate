/**
 * tests/ui/studentDeviceFlowSessionLinkRegression.test.js
 *
 * Regression coverage for the production incident where a device with
 * an approved profile created BEFORE the studentSessionLinks/{uid}
 * mechanism existed got an unhandled `permission-denied` rejection on
 * every visit to the Student Portal, with no visible response at all
 * (see ui/student-portal/onboarding/StudentDeviceFlow.js's own
 * renderStudentDeviceFlow() and services/studentPortalDataService.js's
 * validateApprovedProfile() — the fix this file exercises). This view
 * previously had no dedicated test file at all.
 *
 * Real Chromium via Playwright, matching this directory's established
 * convention (e.g. tests/ui/studentJourneyLearningHubCard.test.js).
 * services/studentPortalDataService.js and services/studentDeviceService.js
 * are stubbed wholesale — real Firestore reads and real localStorage-backed
 * device state have nothing to do with the branching logic under test,
 * which is entirely about how renderStudentDeviceFlow() reacts to
 * validateApprovedProfile()'s three possible outcomes (valid / invalid-with-reason
 * / thrown-unexpected-error).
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

// Mirrors window.__testHooks.approved / .validationResult / .validationError
// set per-test below. Only the functions StudentDeviceFlow.js actually
// calls are implemented.
const STUDENT_DEVICE_SERVICE_STUB = `
  export function getApprovedProfiles() { return window.__testHooks.approved; }
  export function getSlotForStudent() { return 0; }
  export function getActiveProfile() { return null; }
  export function setActiveProfile(ref) { window.__testHooks.calls.setActiveProfile.push(ref); }
  export function addApprovedProfile(ref) { window.__testHooks.calls.addApprovedProfile.push(ref); }
  export function clearAllApprovedProfiles() { window.__testHooks.calls.clearAllApprovedProfiles.push(true); }
`;

const STUDENT_PORTAL_DATA_SERVICE_STUB = `
  export function validateApprovedProfile(profile) {
    window.__testHooks.calls.validateApprovedProfile.push(profile);
    if (window.__testHooks.validationError) {
      return Promise.reject(window.__testHooks.validationError);
    }
    return Promise.resolve(window.__testHooks.validationResult);
  }
`;

async function stubCommonRoutes(targetPage) {
  await targetPage.route('**/js/services/studentDeviceService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: STUDENT_DEVICE_SERVICE_STUB })
  );
  await targetPage.route('**/js/services/studentPortalDataService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: STUDENT_PORTAL_DATA_SERVICE_STUB })
  );
}

let server;
let port;
let browser;
let page;

test.before(async () => {
  ({ server, port } = await startStaticServer());
  browser = await chromium.launch();
  page = await browser.newPage();
  await stubCommonRoutes(page);
  await page.goto(`http://127.0.0.1:${port}/`);
});

test.after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

const APPROVED_PROFILE = Object.freeze({ classroomId: 'room-1', studentId: 'student-1', studentName: 'Ann' });

/**
 * Renders the real renderStudentDeviceFlow() into a fresh container,
 * configures window.__testHooks for this one run, and reports back
 * what happened — same eval'd-run-function pattern as
 * studentJourneyLearningHubCard.test.js's own withJourneyView().
 */
async function runDeviceFlow({ approved, validationResult, validationError }) {
  return page.evaluate(
    async ({ approved, validationResult, validationError }) => {
      window.__testHooks = {
        approved,
        validationResult,
        validationError,
        calls: { validateApprovedProfile: [], clearAllApprovedProfiles: [], setActiveProfile: [], addApprovedProfile: [] },
        resolvedWith: null,
      };

      const { renderStudentDeviceFlow } = await import('/js/ui/student-portal/onboarding/StudentDeviceFlow.js');
      const container = document.createElement('div');
      document.body.appendChild(container);

      await renderStudentDeviceFlow(container, {
        onResolved: (studentRef) => { window.__testHooks.resolvedWith = studentRef; },
      });
      // Let any further microtasks (e.g. the error screen's own render) settle.
      await new Promise((resolve) => setTimeout(resolve, 0));

      const joinViewPresent = !!container.querySelector('.student-join-classroom, [data-view="student-join-classroom"]')
        || container.textContent.includes('classroom code')
        || container.textContent.includes('Classroom');
      const errorScreenPresent = !!container.querySelector('.student-device-flow__error');
      const bodyText = container.textContent;

      const result = {
        calls: window.__testHooks.calls,
        resolvedWith: window.__testHooks.resolvedWith,
        joinViewPresent,
        errorScreenPresent,
        bodyText,
      };
      container.remove();
      return result;
    },
    { approved, validationResult, validationError }
  );
}

test('returning student, approved profile predates studentSessionLinks (permission-denied): cleans up the stale profile and reaches the re-join screen with the reconnect message, not "no longer available"', async () => {
  const outcome = await runDeviceFlow({
    approved: [APPROVED_PROFILE],
    validationResult: { valid: false, reason: 'permission-denied' },
  });
  assert.equal(outcome.calls.validateApprovedProfile.length, 1, 'must validate the approved profile exactly once');
  assert.equal(outcome.calls.clearAllApprovedProfiles.length, 1, 'the stale profile must be cleared');
  assert.equal(outcome.resolvedWith, null, 'onResolved must not fire for an invalid profile');
  assert.equal(outcome.joinViewPresent, true, 'must reach the re-join screen, not a dead end');
  assert.ok(outcome.bodyText.includes('reconnect'), `expected the reconnect-specific message, got: ${outcome.bodyText}`);
  assert.ok(!outcome.bodyText.includes('no longer available'), 'must NOT show the misleading "classroom deleted" message for this case');
});

test('genuinely deleted classroom (not-found): cleans up the stale profile and reaches the re-join screen with the original "no longer available" message', async () => {
  const outcome = await runDeviceFlow({
    approved: [APPROVED_PROFILE],
    validationResult: { valid: false, reason: 'not-found' },
  });
  assert.equal(outcome.calls.clearAllApprovedProfiles.length, 1, 'the stale profile must be cleared');
  assert.equal(outcome.joinViewPresent, true, 'must reach the re-join screen');
  assert.ok(outcome.bodyText.includes('no longer available'), `expected the original message, got: ${outcome.bodyText}`);
});

test('returning student with a valid session link continues normally: onResolved fires, no cleanup, no re-join screen', async () => {
  const outcome = await runDeviceFlow({
    approved: [APPROVED_PROFILE],
    validationResult: { valid: true, classroom: { id: 'room-1' }, student: { id: 'student-1' }, team: null },
  });
  assert.equal(outcome.calls.clearAllApprovedProfiles.length, 0, 'a valid profile must never be cleared');
  assert.deepEqual(outcome.resolvedWith, APPROVED_PROFILE, 'onResolved must fire with the resumed profile');
  assert.equal(outcome.calls.setActiveProfile.length, 1, 'the resumed profile must be set active');
});

test('new student, zero approved profiles: reaches the join screen directly without ever calling validateApprovedProfile (fresh-join path unaffected)', async () => {
  const outcome = await runDeviceFlow({ approved: [] });
  assert.equal(outcome.calls.validateApprovedProfile.length, 0, 'a fresh device must never attempt to validate a profile it does not have');
  assert.equal(outcome.joinViewPresent, true, 'must land on the join-a-classroom screen');
});

test('unexpected (non-permission) Firestore error: surfaced as a distinct retry screen, profile is NOT cleared, re-join screen is NOT shown', async () => {
  const outcome = await runDeviceFlow({
    approved: [APPROVED_PROFILE],
    validationError: Object.assign(new Error('internal'), { code: 'unavailable' }),
  });
  assert.equal(outcome.calls.clearAllApprovedProfiles.length, 0, 'an unexpected error must never clear a profile that might still be perfectly valid');
  assert.equal(outcome.errorScreenPresent, true, 'an actionable error screen must be shown instead of silent failure');
  assert.equal(outcome.resolvedWith, null);
});
