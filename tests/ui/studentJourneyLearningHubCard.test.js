/**
 * tests/ui/studentJourneyLearningHubCard.test.js
 *
 * Focused interaction coverage for
 * ui/student-portal/views/StudentJourneyView.js's "Open Learning Hub"
 * Explore card (see that file's own createLearningHubCard() /
 * messageForLearningHubFailure() — the implementation this exercises).
 * This view previously had no dedicated test file at all.
 *
 * Real Chromium via Playwright, matching this directory's established
 * convention for a view with live DOM event wiring and an async action
 * that can fail (e.g. tests/ui/connectLearningHubRevoke.test.js,
 * tests/ui/studentAccessViewInviteTile.test.js) — this repo's sandbox
 * has no jsdom dependency, and this card's loading/disabled-state logic
 * only exists because its action is a real async network call.
 *
 * services/studentPortalDataService.js is stubbed wholesale (same
 * reason tests/ui/connectLearningHubRevoke.test.js stubs
 * firestoreLearnerConnectionRepository.js and several other statically-
 * imported modules: it's a real Firestore read with no emulator or auth
 * session available to this standalone render, and its own enormous
 * transitive import graph has nothing to do with the Learning Hub card
 * under test) with a fixture that always reports a non-null
 * getHomeSummary() — i.e. "a genuinely active device profile exists,"
 * the one precondition this view's own header comment ties to this
 * card ever rendering, as opposed to the `!summary` stale-session
 * recovery branch. services/learningHubHandoffService.js is stubbed
 * with a controllable fake openLearningHub() so every one of its
 * documented return shapes (`{ok:true,...}` and every
 * `{ok:false,reason}`) can be exercised directly, without a real
 * Cloud Function, Firestore, or Firebase Auth emulator.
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

const STUDENT_PORTAL_DATA_SERVICE_STUB = `
  export function getHomeSummary() { return Promise.resolve(window.__testHooks.summary); }
  export function getEventFeed() { return Promise.resolve([]); }
  export function loadCurrentStudentAndClassroom() { return Promise.resolve({ classroom: null }); }
  export function getWeeklyNetPoints() {
    return Promise.resolve([
      { value: 0, dayLabel: 'Mon' },
      { value: 0, dayLabel: 'Tue' },
      { value: 0, dayLabel: 'Wed' },
      { value: 0, dayLabel: 'Thu' },
      { value: 0, dayLabel: 'Fri' },
    ]);
  }
  export function getAlertsForCurrentStudent() { return Promise.resolve({ pendingSubmissions: [] }); }
  export function getGoalCycleForCurrentStudent() { return Promise.resolve(null); }
  export function getUnreadEventCountByCategory() { return Promise.resolve(0); }
`;

const LEARNING_HUB_HANDOFF_SERVICE_STUB = `
  export function openLearningHub() {
    window.__testHooks.calls.push(Date.now());
    const behavior = window.__testHooks.behavior || 'resolve';
    if (behavior === 'pending') {
      return new Promise((resolve) => { window.__testHooks.pendingResolvers.push(resolve); });
    }
    return Promise.resolve(window.__testHooks.result);
  }
`;

async function stubCommonRoutes(targetPage) {
  await targetPage.route('**/js/services/studentPortalDataService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: STUDENT_PORTAL_DATA_SERVICE_STUB })
  );
  await targetPage.route('**/js/services/learningHubHandoffService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: LEARNING_HUB_HANDOFF_SERVICE_STUB })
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

const DEFAULT_SUMMARY = Object.freeze({
  studentId: 'student-1',
  studentName: 'Ann',
  classroomName: 'Room 1',
  starsThisWeek: 0,
  journeyStreak: 0,
  recognitionCount: 0,
});

/**
 * Renders the real view into a fresh container on the shared page and
 * runs `run` (an async function, eval'd inside the page — same pattern
 * as tests/ui/connectLearningHubRevoke.test.js's own withConnectHubView())
 * against it. `behavior`/`result` configure the stubbed
 * openLearningHub() above for this one render.
 */
async function withJourneyView(run, { behavior = 'resolve', result = { ok: true, learningHubRedirectUrl: 'https://example-handoff.test/land' } } = {}) {
  return page.evaluate(
    async ({ runSrc, summary, behavior, result }) => {
      document.querySelectorAll('.toast-container').forEach((el) => el.remove());

      window.__testHooks = { summary, behavior, result, calls: [], pendingResolvers: [] };

      const { renderStudentJourneyView } = await import('/js/ui/student-portal/views/StudentJourneyView.js');

      const container = document.createElement('div');
      document.body.appendChild(container);
      await renderStudentJourneyView(container, {});

      // eslint-disable-next-line no-eval
      const runFn = (0, eval)(runSrc);
      const runResult = await runFn({ container });
      container.remove();
      return runResult;
    },
    { runSrc: run, summary: DEFAULT_SUMMARY, behavior, result }
  );
}

function findLearningHubCard(container) {
  const titles = Array.from(container.querySelectorAll('.student-home__bento-title'));
  const title = titles.find((el) => el.textContent === 'Learning Hub');
  return title ? title.closest('.student-home__bento-card') : null;
}

test('the "Open Learning Hub" card renders whenever an active device profile exists (a non-null getHomeSummary())', async () => {
  const found = await withJourneyView(
    `(async ({ container }) => {
      const card = (${findLearningHubCard.toString()})(container);
      return {
        found: !!card,
        title: card?.querySelector('.student-home__bento-title')?.textContent,
        subtitle: card?.querySelector('.student-home__bento-subtitle')?.textContent,
      };
    })`
  );
  assert.equal(found.found, true, 'the Learning Hub card must render');
  assert.equal(found.title, 'Learning Hub');
  assert.equal(found.subtitle, 'Open your learning experiences');
});

test('clicking the card calls openLearningHub() exactly once and immediately shows the "Opening Learning Hub…" loading state', async () => {
  const outcome = await withJourneyView(
    `(async ({ container }) => {
      const card = (${findLearningHubCard.toString()})(container);
      card.click();
      // Flush the microtask that runs up to the first await inside the
      // click handler (card.disabled = true; subtitle set) — the
      // openLearningHub() call itself never resolves (behavior: pending),
      // so this state is stable to observe.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        callCount: window.__testHooks.calls.length,
        disabled: card.disabled,
        subtitle: card.querySelector('.student-home__bento-subtitle').textContent,
      };
    })`,
    { behavior: 'pending' }
  );
  assert.equal(outcome.callCount, 1, 'openLearningHub() must be called exactly once');
  assert.equal(outcome.disabled, true, 'the card must be disabled while the request is in flight');
  assert.equal(outcome.subtitle, 'Opening Learning Hub…');
});

test('a second click while the first request is still in flight does not fire a second openLearningHub() call (the card.disabled guard)', async () => {
  const outcome = await withJourneyView(
    `(async ({ container }) => {
      const card = (${findLearningHubCard.toString()})(container);
      card.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      card.click(); // second click while the first is still pending — must be a no-op
      card.click(); // and a third, for good measure
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { callCount: window.__testHooks.calls.length };
    })`,
    { behavior: 'pending' }
  );
  assert.equal(outcome.callCount, 1, 'a second/third click while in flight must never fire an additional openLearningHub() call');
});

test('a successful result navigates by setting window.location.href to the returned learningHubRedirectUrl', async () => {
  // Real navigation destroys this page's JS context, so this one test
  // gets its own dedicated, disposable page rather than the shared one
  // every other test in this file reuses.
  const navPage = await browser.newPage();
  await stubCommonRoutes(navPage);
  await navPage.goto(`http://127.0.0.1:${port}/`);
  await navPage.route('**/example-handoff.test/land**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html><body>landed</body></html>' })
  );

  await navPage.evaluate(
    async ({ summary, result }) => {
      window.__testHooks = { summary, behavior: 'resolve', result, calls: [], pendingResolvers: [] };
      const { renderStudentJourneyView } = await import('/js/ui/student-portal/views/StudentJourneyView.js');
      const container = document.createElement('div');
      document.body.appendChild(container);
      await renderStudentJourneyView(container, {});
      window.__testCard = Array.from(container.querySelectorAll('.student-home__bento-title'))
        .find((el) => el.textContent === 'Learning Hub')
        .closest('.student-home__bento-card');
    },
    { summary: DEFAULT_SUMMARY, result: { ok: true, learningHubRedirectUrl: 'https://example-handoff.test/land' } }
  );

  await Promise.all([
    navPage.waitForNavigation({ url: '**/example-handoff.test/land**' }),
    navPage.evaluate(() => window.__testCard.click()),
  ]);

  assert.equal(navPage.url(), 'https://example-handoff.test/land', 'the page must navigate to exactly the returned learningHubRedirectUrl');
  await navPage.close();
});

const FAILURE_CASES = [
  { reason: 'not_joined', expectedMessage: 'Join your classroom first, then come back to open Learning Hub.' },
  { reason: 'rate_limited', expectedMessage: 'Too many attempts — please wait a moment and try again.' },
  { reason: 'network', expectedMessage: "Couldn't reach Learning Hub. Check your connection and try again." },
  { reason: 'error', expectedMessage: 'Something went wrong opening Learning Hub. Please try again.' },
];

for (const { reason, expectedMessage } of FAILURE_CASES) {
  test(`failure reason "${reason}" shows its plain-language toast and re-enables the card (disabled -> false, subtitle reset)`, async () => {
    const outcome = await withJourneyView(
      `(async ({ container }) => {
        const card = (${findLearningHubCard.toString()})(container);
        card.click();
        // Resolve the pending promise from inside the stub (WITH the
        // configured failure-shaped result — this stub's own
        // "pending" behavior never bakes a return value into the
        // promise itself, by design, so every caller must supply it
        // here, same as a real in-flight fetch would only settle once
        // the server actually responds), then let the click handler's
        // own .then chain run to completion.
        await new Promise((resolve) => setTimeout(resolve, 0));
        window.__testHooks.pendingResolvers.shift()(window.__testHooks.result);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const toastEl = document.querySelector('.toast-container .toast');
        return {
          disabled: card.disabled,
          subtitle: card.querySelector('.student-home__bento-subtitle').textContent,
          toastMessage: toastEl ? toastEl.textContent : null,
        };
      })`,
      { behavior: 'pending', result: { ok: false, reason } }
    );
    assert.equal(outcome.disabled, false, 'the card must be re-enabled after a failure');
    assert.equal(outcome.subtitle, 'Open your learning experiences', 'the subtitle must reset to its default after a failure');
    assert.equal(outcome.toastMessage, expectedMessage);
  });
}
