/**
 * tests/ui/classroomAccessCodeCompatibility.test.js
 *
 * Regression coverage for the production incident where a classroom's
 * Invite Students code (classroom.classroomStudentJoinCode) displayed
 * as valid but was rejected by Student Portal with "That code doesn't
 * match a classroom" — root cause: a classroom can have the code FIELD
 * set without its separate, public studentJoinCodes/{code} lookup
 * mapping ever having been created (see
 * services/workspaceService.js's own createClassroom() header comment
 * for the real, previously-found gap this mirrors, and
 * ui/views/StudentAccessView.js's own ensureStudentJoinCodeMapping()
 * for the fix). joinWithStudentCode (ClassMate) and Learning Hub's own
 * resolveInvitationClassroomId() both read ONLY that mapping document,
 * never the classroom field — see
 * functions/src/studentJoin/studentJoinRepository.js:70 and
 * functions/src/learnerVerification/verifyLearnerConnection.js's own
 * resolveInvitationClassroomId().
 *
 * Real Chromium via Playwright, matching tests/ui/studentAccessViewInviteTile.test.js's
 * established convention for this exact view. services/workspaceService.js
 * is stubbed — not because its module load fails (it doesn't; the
 * existing test for this view proves that), but because its write
 * functions (createStudentJoinCodeMapping, createJoinCodeMapping, save)
 * would otherwise perform REAL Firestore writes against whatever
 * project firebaseConfig.js defaults to, which this test must never do.
 *
 * Self-heal call sites (Copy/Share below) now call the repair* variants
 * (repairStudentJoinCodeMapping, repairJoinCodeMapping), not the plain
 * create* ones — see workspaceService.js's own header comment on
 * repairJoinCodeMapping() for why: a plain create* setDoc() on a
 * mapping that already correctly exists is classified by Firestore as
 * an update, which firestore.rules' create-only model unconditionally
 * denies — an expected no-op, not a real error, that a naive retry of
 * create* would instead surface as a permission-denied log on every
 * single Copy/Share click for any already-working classroom. The
 * create* functions remain in this stub because the "Generate" buttons
 * (first-generation, a genuinely different path) still call them.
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
    const filePath = path.join(REPO_ROOT, urlPath === '/' ? '/index.html' : urlPath);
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

const WORKSPACE_SERVICE_STUB = `
  export function save() { window.__testHooks.calls.save.push(true); }
  export function createStudentJoinCodeMapping(code, classroomId) {
    window.__testHooks.calls.createStudentJoinCodeMapping.push({ code, classroomId });
  }
  export function createJoinCodeMapping(code, classroomId, role) {
    window.__testHooks.calls.createJoinCodeMapping.push({ code, classroomId, role });
  }
  export function repairStudentJoinCodeMapping(code, classroomId) {
    window.__testHooks.calls.repairStudentJoinCodeMapping.push({ code, classroomId });
  }
  export function repairJoinCodeMapping(code, classroomId, role) {
    window.__testHooks.calls.repairJoinCodeMapping.push({ code, classroomId, role });
  }
  export function createVisitorAccess() {}
  export function revokeVisitorAccess() { return Promise.resolve(); }
`;

let server;
let port;
let browser;
let page;

test.before(async () => {
  ({ server, port } = await startStaticServer());
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.route('**/js/services/workspaceService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: WORKSPACE_SERVICE_STUB })
  );
  await page.goto(`http://127.0.0.1:${port}/index.html`);
});

test.after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

const CLASSROOM = Object.freeze({
  id: 'test-classroom-1',
  teams: [],
  ownerUid: 'teacher-1',
  // memberService.isOwner() checks the real members map, never just
  // ownerUid directly — see services/memberService.js's own getRole().
  members: { 'teacher-1': { role: 'owner' } },
  classroomStudentJoinCode: 'ZW4R4C',
  classroomJoinCode: 'R775Q6',
});

async function renderAndInteract(run) {
  return page.evaluate(
    async ({ runSrc, classroom }) => {
      window.__testHooks = {
        calls: {
          save: [],
          createStudentJoinCodeMapping: [],
          createJoinCodeMapping: [],
          repairStudentJoinCodeMapping: [],
          repairJoinCodeMapping: [],
        },
      };
      const { renderStudentAccessView } = await import('/js/ui/views/StudentAccessView.js');
      const container = document.createElement('div');
      document.body.appendChild(container);

      renderStudentAccessView(container, {
        classroom,
        currentUser: { uid: 'teacher-1' },
        onBack: () => {},
        onSelectStudent: () => {},
        onOpenConnectLearningHub: () => {},
      });

      // eslint-disable-next-line no-eval
      const runFn = (0, eval)(runSrc);
      const result = await runFn({ container });
      container.remove();
      return result;
    },
    { runSrc: run, classroom: CLASSROOM }
  );
}

test('clicking "Copy Code" on the Invite Students tile self-heals the studentJoinCodes mapping for the exact code shown, without regenerating the code itself', async () => {
  const outcome = await renderAndInteract(
    `(async ({ container }) => {
      const buttons = Array.from(container.querySelectorAll('button'));
      const copyButton = buttons.find((b) => b.textContent === 'Copy Code');
      copyButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { calls: window.__testHooks.calls };
    })`
  );
  assert.equal(outcome.calls.repairStudentJoinCodeMapping.length, 1, 'must attempt to repair the mapping on Copy Code');
  assert.deepEqual(outcome.calls.repairStudentJoinCodeMapping[0], { code: 'ZW4R4C', classroomId: 'test-classroom-1' });
  assert.equal(outcome.calls.createStudentJoinCodeMapping.length, 0, 'Copy Code must use the repair variant, not re-run first-generation create');
});

test('clicking "Share with Students" also self-heals the studentJoinCodes mapping', async () => {
  const outcome = await renderAndInteract(
    `(async ({ container }) => {
      const buttons = Array.from(container.querySelectorAll('button'));
      const shareButton = buttons.find((b) => b.textContent === 'Share with Students');
      shareButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { calls: window.__testHooks.calls };
    })`
  );
  assert.equal(outcome.calls.repairStudentJoinCodeMapping.length, 1);
});

test('clicking "Copy Code" on the Co-Teacher tile self-heals the joinCodes mapping for the co-teacher code', async () => {
  const outcome = await renderAndInteract(
    `(async ({ container }) => {
      const tiles = Array.from(container.querySelectorAll('.classroom-access-bento__tile'));
      const coTeacherTile = tiles.find((t) => t.querySelector('.classroom-access-bento__heading')?.textContent === 'Invite a Co-Teacher');
      const copyButton = Array.from(coTeacherTile.querySelectorAll('button')).find((b) => b.textContent === 'Copy Code');
      copyButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { calls: window.__testHooks.calls };
    })`
  );
  assert.equal(outcome.calls.repairJoinCodeMapping.length, 1, 'must attempt to repair the co-teacher mapping on Copy Code');
  assert.equal(outcome.calls.repairJoinCodeMapping[0].code, 'R775Q6');
  assert.equal(outcome.calls.createJoinCodeMapping.length, 0, 'Copy Code must use the repair variant, not re-run first-generation create');
});

test('rendering the Invite Students tile alone (no interaction) never writes anything — self-heal is action-triggered only, never a render side effect', async () => {
  const outcome = await renderAndInteract(
    `(async ({ container }) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { calls: window.__testHooks.calls };
    })`
  );
  assert.equal(outcome.calls.createStudentJoinCodeMapping.length, 0);
  assert.equal(outcome.calls.createJoinCodeMapping.length, 0);
  assert.equal(outcome.calls.repairStudentJoinCodeMapping.length, 0);
  assert.equal(outcome.calls.repairJoinCodeMapping.length, 0);
  assert.equal(outcome.calls.save.length, 0);
});

test('the Invite Students tile cross-references the sidebar as the other place to find this same code', async () => {
  const outcome = await renderAndInteract(
    `(async ({ container }) => {
      const note = container.querySelector('.invite-students-card__sidebar-note');
      return { noteText: note ? note.textContent : null };
    })`
  );
  assert.match(outcome.noteText || '', /Classroom Access/, 'expected a cross-reference to the sidebar\'s Classroom Access section');
});
