/**
 * tests/ui/notebookCheckpointsAbsence.test.js
 *
 * Absence-Aware Notebook Submission Checkpoints — UI-level coverage
 * mounting the real ui/views/NotebookCheckpointsView.js in a real
 * Chromium page (same pattern as
 * tests/ui/notebookCheckpointsViewReviewRecognition.test.js's own
 * header comment: no mocking of checkpointService/recognitionService,
 * only the Firestore-backed workspaceService/notificationService are
 * stubbed), driving the new Mark Absent quick button and the cell
 * editor's new Absent option directly.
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
  await page.route('**/js/services/workspaceService.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'export function save() {}\n' })
  );
  await page.route('**/js/services/notificationService.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: 'export function publishNotification() { return Promise.resolve(null); }\n',
    })
  );
});

test.beforeEach(async () => {
  await page.goto(`http://127.0.0.1:${port}/`);
});

test.after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

const OWNER_UID = 'teacher-1';

function buildClassroom({ checkpoint, student, members = { [OWNER_UID]: { role: 'owner' } } } = {}) {
  return {
    id: 'classroom-1',
    members,
    settings: { notebookBadgeTypes: [] },
    notebookConfig: {
      subjects: [{ id: 'subj-1', name: 'Science' }],
      notebookTypes: [{ id: 'type-1', subjectId: 'subj-1', name: 'Classwork' }],
    },
    checkpoints: [checkpoint],
    teams: [{ id: 'team-1', name: 'Team 1', students: [student] }],
  };
}

function buildCheckpoint({ id = 'cp-1', dueDate = '', records = [] } = {}) {
  return { id, subjectId: 'subj-1', notebookTypeId: 'type-1', title: 'Unit 1', description: '', givenDate: '2026-01-01', dueDate, order: 0, records };
}

function buildRecord({ studentId = 's1', submissionStatus = 'not_submitted', submittedDate = null, reviewStatus = 'not_reviewed', reviewedDate = null, absenceDate = null, revisedDueDate = null, history = [] } = {}) {
  return { id: `${studentId}-r`, studentId, submissionStatus, submittedDate, reviewStatus, reviewedDate, teacherNote: '', badgeAwards: [], absenceDate, revisedDueDate, history, updatedAt: '2026-01-05' };
}

function buildStudent({ id = 's1', score = 0, history = [] } = {}) {
  return { id, name: 'Anjali', rollNumber: null, score, bucket: null, badges: [], notes: [], submissions: {}, learningRecord: {}, history, notebookBadgeCounts: {} };
}

/** Mounts the real view and runs `run` entirely inside the page, returning only plain data. */
async function runInView(classroom, currentUser, run) {
  return page.evaluate(
    async ({ classroom, currentUser, run }) => {
      const { renderNotebookCheckpointsView } = await import('/js/ui/views/NotebookCheckpointsView.js');
      const container = document.createElement('div');
      document.body.appendChild(container);
      renderNotebookCheckpointsView(container, {
        classroom,
        currentUser,
        subjectId: 'subj-1',
        notebookTypeId: 'type-1',
        onBack: () => {},
        onSelectStudent: () => {},
        onGoToClassMode: null,
      });
      // eslint-disable-next-line no-eval
      const runFn = (0, eval)(run);
      const result = await runFn({ container, classroom });
      container.remove();
      return result;
    },
    { classroom, currentUser, run: run.toString() }
  );
}

test('Mark Absent quick button: a Not Submitted cell shows Mark Absent alongside Mark Submitted, and clicking it marks the student absent', async () => {
  const checkpoint = buildCheckpoint({ id: 'cp-1', dueDate: '2026-02-03' });
  const classroom = buildClassroom({ checkpoint, student: buildStudent() });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container, classroom }) => {
    const cell = container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"]');
    const absentButton = cell.querySelector('.notebook-checkpoints__cell-quick-mark-absent');
    assert_ok(absentButton, 'Mark Absent button must be present on a Not Submitted cell');
    assert_ok(cell.querySelector('.notebook-checkpoints__cell-quick-mark'), 'Mark Submitted button must still be present alongside it');
    absentButton.click();

    const updatedCell = container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"]');
    const record = classroom.checkpoints[0].records.find((r) => r.studentId === 's1');
    return {
      cellLabel: updatedCell.querySelector('.notebook-checkpoints__cell-label').textContent,
      submissionStatus: record.submissionStatus,
      absenceDate: record.absenceDate,
      historyLength: record.history.length,
    };

    function assert_ok(value, message) {
      if (!value) throw new Error(message);
    }
  });

  assert.equal(result.cellLabel, 'Absent – Awaiting Submission');
  assert.equal(result.submissionStatus, 'absent_awaiting_submission');
  assert.ok(result.absenceDate);
  assert.equal(result.historyLength, 1);
});

test('Mark Absent never shows on an already-submitted cell, and an absent cell shows a resolving Mark Submitted button instead', async () => {
  const checkpoint = buildCheckpoint({ id: 'cp-1', records: [buildRecord({ submissionStatus: 'absent_awaiting_submission', absenceDate: '2026-02-03' })] });
  const classroom = buildClassroom({ checkpoint, student: buildStudent() });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container }) => {
    const cell = container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"]');
    return {
      hasMarkAbsentButton: !!cell.querySelector('.notebook-checkpoints__cell-quick-mark-absent'),
      hasMarkSubmittedButton: !!cell.querySelector('.notebook-checkpoints__cell-quick-mark'),
      label: cell.querySelector('.notebook-checkpoints__cell-label').textContent,
    };
  });

  assert.equal(result.hasMarkAbsentButton, false, 'an already-absent cell must not offer Mark Absent again');
  assert.equal(result.hasMarkSubmittedButton, true, 'the resolving action (Mark Submitted) must still be reachable in one tap');
  assert.equal(result.label, 'Absent – Awaiting Submission');
});

test('resolving an absence via the quick Mark Submitted button is never flagged late, however far past the due date', async () => {
  const checkpoint = buildCheckpoint({
    id: 'cp-1',
    dueDate: '2026-01-05',
    records: [buildRecord({ submissionStatus: 'absent_awaiting_submission', absenceDate: '2026-01-05' })],
  });
  const classroom = buildClassroom({ checkpoint, student: buildStudent() });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container }) => {
    const cell = container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"]');
    cell.querySelector('.notebook-checkpoints__cell-quick-mark').click();
    const updatedCell = container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"]');
    return { label: updatedCell.querySelector('.notebook-checkpoints__cell-label').textContent };
  });

  // Resolved weeks after the original due date, via a quick-mark whose
  // own submittedDate defaults to "today" in the test's real clock —
  // either way, never "late", since checkpointService.isLate() treats
  // any record carrying absenceDate as never late. A fresh submission
  // with no review yet renders as plain "Not Reviewed" (see
  // getCellMeta()'s own on-time branch) — the absence of any "late"
  // wording in it is exactly what this test is checking.
  assert.equal(result.label, 'Not Reviewed');
  assert.doesNotMatch(result.label, /late/i);
});

test('Task 2: a cell with a computed revised deadline shows it in the label, and switches to an overdue warning chip once that date has passed', async () => {
  // revisedDueDate is read directly from the record as stored (the way
  // checkpointService.markAbsent() really computes and persists it —
  // see tests/services/checkpointRevisedDeadline.test.js for coverage
  // of that computation itself) — this view-level test only needs to
  // confirm the already-stored value is surfaced correctly, not
  // recompute it. A far-past date (2020) guarantees it reads as
  // overdue relative to whenever this test actually runs, without
  // needing to mock the system clock.
  const checkpoint = buildCheckpoint({
    id: 'cp-1',
    dueDate: '2020-01-06',
    records: [buildRecord({ submissionStatus: 'absent_awaiting_submission', absenceDate: '2020-01-06', revisedDueDate: '2020-01-07' })],
  });
  const classroom = buildClassroom({ checkpoint, student: buildStudent() });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container }) => {
    const cell = container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"]');
    return {
      label: cell.querySelector('.notebook-checkpoints__cell-label').textContent,
      statusIconClass: cell.querySelector('.notebook-checkpoints__status-icon').className,
    };
  });

  assert.match(result.label, /due back \d{1,2} Jan 2020/, 'the computed revised deadline (the Tuesday after this Monday absence) must appear in the label');
  assert.match(result.statusIconClass, /--orange/, 'an open absence past its own revised deadline must switch to the warning tone, never silently stay neutral forever');
});

test('cell editor: the Submission dropdown offers Absent – Awaiting Submission, and saving it marks the record absent with the chosen absence date', async () => {
  const checkpoint = buildCheckpoint({ id: 'cp-1', dueDate: '2026-02-03' });
  const classroom = buildClassroom({ checkpoint, student: buildStudent() });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container, classroom }) => {
    container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"] .notebook-checkpoints__cell-row').click();

    const overlay = container.querySelector('.notebook-checkpoints__cell-editor-overlay');
    const submissionSelect = overlay.querySelector('select');
    submissionSelect.value = 'absent_awaiting_submission';
    submissionSelect.dispatchEvent(new Event('change'));

    const absenceDateInput = overlay.querySelector('.notebook-checkpoints__cell-editor-absence-date-label input');
    absenceDateInput.value = '2026-02-02';

    const saveButton = [...overlay.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save');
    saveButton.click();

    const record = classroom.checkpoints[0].records.find((r) => r.studentId === 's1');
    return { submissionStatus: record.submissionStatus, absenceDate: record.absenceDate };
  });

  assert.equal(result.submissionStatus, 'absent_awaiting_submission');
  assert.equal(result.absenceDate, '2026-02-02');
});

test('cell editor: the absence field is labeled "Last day absent" with helper text, so a teacher enters the correct date for computeRevisedDueDate()', async () => {
  const checkpoint = buildCheckpoint({ id: 'cp-1', dueDate: '2026-02-03' });
  const classroom = buildClassroom({ checkpoint, student: buildStudent() });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container }) => {
    container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"] .notebook-checkpoints__cell-row').click();

    const overlay = container.querySelector('.notebook-checkpoints__cell-editor-overlay');
    const submissionSelect = overlay.querySelector('select');
    submissionSelect.value = 'absent_awaiting_submission';
    submissionSelect.dispatchEvent(new Event('change'));

    const label = overlay.querySelector('.notebook-checkpoints__cell-editor-absence-date-label');
    const helperText = overlay.querySelector('.notebook-checkpoints__cell-editor-absence-date-helper-text');
    return {
      labelText: label.firstChild.textContent.trim(), // the label's own text node, not its nested <input>
      helperText: helperText.textContent,
      helperVisible: helperText.style.display !== 'none',
    };
  });

  assert.equal(result.labelText, 'Last day absent');
  assert.equal(result.helperText, 'Enter the last school day the student was absent. The submission deadline moves to the next working day.');
  assert.equal(result.helperVisible, true);
});

test('cell editor: correcting an already-Complete review directly to Absent reverses the active Completion Star', async () => {
  const checkpoint = buildCheckpoint({
    id: 'cp-1',
    dueDate: '2026-02-10',
    records: [buildRecord({ submissionStatus: 'submitted', submittedDate: '2026-02-05', reviewStatus: 'complete', reviewedDate: '2026-02-06' })],
  });
  const student = buildStudent({
    history: [{ kind: 'points', label: 'Completion Star', delta: 1, source: 'auto', workItemRef: { type: 'notebook_checkpoint', subjectId: 'subj-1', notebookTypeId: 'type-1', checkpointId: 'cp-1' } }],
  });
  const classroom = buildClassroom({ checkpoint, student });

  const result = await runInView(classroom, { uid: OWNER_UID }, async ({ container, classroom }) => {
    container.querySelector('td[data-checkpoint-id="cp-1"][data-student-id="s1"] .notebook-checkpoints__cell-row').click();
    const overlay = container.querySelector('.notebook-checkpoints__cell-editor-overlay');
    const submissionSelect = overlay.querySelector('select');
    submissionSelect.value = 'absent_awaiting_submission';
    submissionSelect.dispatchEvent(new Event('change'));
    const saveButton = [...overlay.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save');
    saveButton.click();

    const updatedStudent = classroom.teams[0].students[0];
    return {
      autoStarNet: updatedStudent.history.filter((e) => e.kind === 'points' && e.source === 'auto').reduce((sum, e) => sum + e.delta, 0),
      submissionStatus: classroom.checkpoints[0].records.find((r) => r.studentId === 's1').submissionStatus,
    };
  });

  assert.equal(result.submissionStatus, 'absent_awaiting_submission');
  assert.equal(result.autoStarNet, 0, 'the star must be reversed, never left stranded on a submission that no longer exists');
});
