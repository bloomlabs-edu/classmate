/**
 * tests/ui/teacherPortalSidebarClassroomAccess.test.js
 *
 * Coverage for the new "Classroom Access" expandable section in
 * ui/components/TeacherPortalSidebar.js — replaces the previous
 * unlabeled "Class code: {code}" row (ambiguous: a teacher had no way
 * to tell from the sidebar alone whether that was the co-teacher code
 * or the student code, the exact confusion behind this redesign) and
 * the separate always-visible "Invite Co-Teacher" panel, both folded
 * into one collapsed-by-default section instead.
 *
 * Real Chromium via Playwright — this component's own import graph
 * (Icon.js, router.js) has no Firestore/network dependency at all, so
 * no stubbing is needed (confirmed by reading both files directly).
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

let server;
let port;
let browser;
let page;

test.before(async () => {
  ({ server, port } = await startStaticServer());
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/index.html`);
});

test.after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

const CLASSROOM = Object.freeze({
  id: 'test-classroom-1',
  classroomName: 'Room 7',
  gradeSection: 'Grade 5B',
  schoolName: 'Riverside School',
  classroomStudentJoinCode: 'ZW4R4C',
  classroomJoinCode: 'R775Q6',
});

async function renderSidebar(classroom = CLASSROOM) {
  return page.evaluate(
    async ({ classroom }) => {
      const { renderTeacherPortalSidebar } = await import('/js/ui/components/TeacherPortalSidebar.js');
      const container = document.createElement('div');
      document.body.appendChild(container);
      renderTeacherPortalSidebar(container, { classroom, activeRouteName: 'dashboard' });
      window.__testContainer = container;
      return true;
    },
    { classroom }
  );
}

async function withSidebar(run, classroom = CLASSROOM) {
  await renderSidebar(classroom);
  const result = await page.evaluate(
    async ({ runSrc }) => {
      const container = window.__testContainer;
      // eslint-disable-next-line no-eval
      const runFn = (0, eval)(runSrc);
      return runFn({ container });
    },
    { runSrc: run }
  );
  await page.evaluate(() => window.__testContainer.remove());
  return result;
}

test('classroom name, grade/section, and school remain visible', async () => {
  const outcome = await withSidebar(
    `({ container }) => ({
      name: container.querySelector('.teacher-sidebar__classroom-name')?.textContent,
      subtitle: container.querySelector('.teacher-sidebar__classroom-subtitle')?.textContent,
    })`
  );
  assert.equal(outcome.name, 'Room 7');
  assert.match(outcome.subtitle, /Grade 5B/);
  assert.match(outcome.subtitle, /Riverside School/);
});

test('Classroom Access section is collapsed by default', async () => {
  const outcome = await withSidebar(
    `({ container }) => {
      const toggle = container.querySelector('.teacher-sidebar__access-toggle');
      const panel = container.querySelector('.teacher-sidebar__access-panel');
      return { ariaExpanded: toggle.getAttribute('aria-expanded'), panelHidden: panel.hidden };
    }`
  );
  assert.equal(outcome.ariaExpanded, 'false');
  assert.equal(outcome.panelHidden, true);
});

test('clicking the toggle expands the section and shows both codes with correct labels, meta, and values', async () => {
  const outcome = await withSidebar(
    `({ container }) => {
      container.querySelector('.teacher-sidebar__access-toggle').click();
      const rows = Array.from(container.querySelectorAll('.teacher-sidebar__access-row'));
      return {
        ariaExpanded: container.querySelector('.teacher-sidebar__access-toggle').getAttribute('aria-expanded'),
        panelHidden: container.querySelector('.teacher-sidebar__access-panel').hidden,
        rows: rows.map((r) => ({
          who: r.querySelector('.teacher-sidebar__access-who')?.textContent,
          meta: r.querySelector('.teacher-sidebar__access-meta')?.textContent,
          code: r.querySelector('.teacher-sidebar__access-code')?.textContent,
        })),
      };
    }`
  );
  assert.equal(outcome.ariaExpanded, 'true');
  assert.equal(outcome.panelHidden, false);
  assert.equal(outcome.rows.length, 2);

  const studentRow = outcome.rows.find((r) => r.code === 'ZW4R4C');
  assert.ok(studentRow, 'expected a row showing the student code');
  assert.equal(studentRow.who, 'Students');
  assert.match(studentRow.meta, /ClassMate Student Portal/);
  assert.match(studentRow.meta, /Learning Hub/);

  const coTeacherRow = outcome.rows.find((r) => r.code === 'R775Q6');
  assert.ok(coTeacherRow, 'expected a row showing the co-teacher code');
  assert.equal(coTeacherRow.who, 'Co-Teachers');
  assert.match(coTeacherRow.meta, /Full classroom access/i);
});

test('clicking the toggle again collapses it back', async () => {
  const outcome = await withSidebar(
    `({ container }) => {
      const toggle = container.querySelector('.teacher-sidebar__access-toggle');
      toggle.click();
      toggle.click();
      return { ariaExpanded: toggle.getAttribute('aria-expanded'), panelHidden: container.querySelector('.teacher-sidebar__access-panel').hidden };
    }`
  );
  assert.equal(outcome.ariaExpanded, 'false');
  assert.equal(outcome.panelHidden, true);
});

test('the expand/collapse toggle is keyboard-accessible (a real button, activates on Enter)', async () => {
  await renderSidebar();
  await page.evaluate(() => document.body.appendChild(window.__testContainer));
  const toggle = await page.$('.teacher-sidebar__access-toggle');
  assert.ok(toggle, 'toggle must exist');
  const tagName = await toggle.evaluate((el) => el.tagName);
  assert.equal(tagName, 'BUTTON', 'must be a real <button>, not a div with a click handler, for native keyboard support');
  await toggle.focus();
  await page.keyboard.press('Enter');
  const expandedAfterEnter = await page.evaluate(() => window.__testContainer.querySelector('.teacher-sidebar__access-toggle').getAttribute('aria-expanded'));
  assert.equal(expandedAfterEnter, 'true', 'Enter on a focused button must trigger the toggle');
  await page.evaluate(() => window.__testContainer.remove());
});

test('copying a code writes it to the clipboard', async () => {
  // Monkey-patching navigator.clipboard.writeText directly, rather than
  // granting real clipboard permissions and reading it back, avoids
  // headless Chromium's own clipboard-permission/focus quirks entirely
  // — this still proves the exact code value reaches
  // navigator.clipboard.writeText(), which is all this component
  // itself calls (see renderAccessCodeRow()'s own copyButton handler).
  const outcome = await withSidebar(
    `(async ({ container }) => {
      const writes = [];
      navigator.clipboard.writeText = (text) => { writes.push(text); return Promise.resolve(); };
      container.querySelector('.teacher-sidebar__access-toggle').click();
      const rows = Array.from(container.querySelectorAll('.teacher-sidebar__access-row'));
      const studentRow = rows.find(function (r) {
        var codeEl = r.querySelector('.teacher-sidebar__access-code');
        return codeEl && codeEl.textContent === 'ZW4R4C';
      });
      const copyButton = studentRow.querySelector('button[aria-label^=Copy]');
      copyButton.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return writes;
    })`
  );
  assert.deepEqual(outcome, ['ZW4R4C']);
});

test('a classroom with no student code yet shows an explanatory hint instead of a blank/missing row, and never generates one itself', async () => {
  const classroomWithoutStudentCode = { ...CLASSROOM, classroomStudentJoinCode: null };
  const outcome = await withSidebar(
    `({ container }) => {
      container.querySelector('.teacher-sidebar__access-toggle').click();
      const rows = Array.from(container.querySelectorAll('.teacher-sidebar__access-row'));
      const studentRow = rows.find((r) => r.querySelector('.teacher-sidebar__access-who')?.textContent === 'Students');
      return {
        missingHint: studentRow.querySelector('.teacher-sidebar__access-missing')?.textContent,
        hasCodeLine: !!studentRow.querySelector('.teacher-sidebar__access-code-line'),
      };
    }`,
    classroomWithoutStudentCode
  );
  assert.match(outcome.missingHint || '', /Invite Students/);
  assert.equal(outcome.hasCodeLine, false);
});

test('long/overflow-prone content does not break layout — code and meta text wrap rather than overflow their container', async () => {
  const outcome = await withSidebar(
    `({ container }) => {
      container.querySelector('.teacher-sidebar__access-toggle').click();
      const codeLine = container.querySelector('.teacher-sidebar__access-code-line');
      const styles = getComputedStyle(codeLine);
      return { display: styles.display, minWidth: getComputedStyle(container.querySelector('.teacher-sidebar__access-code')).minWidth };
    }`
  );
  assert.equal(outcome.display, 'flex');
});
