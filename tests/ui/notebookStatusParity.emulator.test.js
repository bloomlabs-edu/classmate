/**
 * tests/ui/notebookStatusParity.emulator.test.js
 *
 * End-to-end regression test for the "Raban M" production bug, against
 * a REAL Firestore emulator (not an in-memory fixture) — proves the
 * full async path services/studentPortalDataService.js's own
 * getNotebookStatusForCurrentStudent() actually takes (device profile
 * -> Firestore read -> services/notebookStatusService.js) produces the
 * exact same result as the teacher-facing path reads from the same
 * underlying document, for the exact scenario that broke in
 * production: a student with several checkpoint-tracked notebooks
 * "Not Submitted" and ZERO WorkRequests in the whole classroom.
 *
 * Requires both the Firestore AND Auth emulators running:
 *   firebase emulators:start --only firestore,auth --project classmate-302c2
 *
 * Never touches production — services/firestoreEnvironment.js's own
 * determineFirestoreTarget() defaults any non-production hostname
 * (including this test's own 127.0.0.1 static server) to the local
 * Firestore emulator; this file's own seeding additionally talks to the
 * emulator directly via firebase-admin + FIRESTORE_EMULATOR_HOST, never
 * the real backend. The Auth emulator connection (added for the
 * REMEDIATED read below) is established explicitly, in-page, via
 * connectAuthEmulator() — this app has no equivalent of
 * firestoreEnvironment.js's own automatic redirect for Auth, so it must
 * be done here rather than assumed.
 *
 * REMEDIATED (see docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md):
 * the student-side read this test exercises
 * (getNotebookStatusForCurrentStudent() -> loadCurrentStudentAndClassroom())
 * now requires a real studentSessionLinks entry to exist for this
 * device's own per-slot anonymous uid before firestore.rules allows the
 * classroom read at all — this test now performs a real anonymous
 * sign-in first (against the Auth emulator), learns the resulting uid,
 * and seeds that session link via the Admin SDK (bypassing rules, the
 * same trusted-server action confirmStudentJoin would perform for
 * real) before exercising the actual read path. The "teacher-side
 * ground truth" comparison reads directly via the Admin SDK from Node
 * instead of through workspaceService.getClassroomOnce() in-browser —
 * that call always runs on the DEFAULT Firebase app (see
 * repositories/firestoreClassroomRepository.js), which this test never
 * signs in on as a teacher, and doing so for this one comparison read
 * would add real Google-Auth-flow complexity this parity test was
 * never meant to exercise; the Admin SDK read is equally valid "ground
 * truth" for what this test actually checks (student-computed summary
 * agrees with the real underlying document).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CONTENT_TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json' };
const PROJECT_ID = 'classmate-302c2';
const AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const CLASSROOM_ID = 'notebook-parity-test-classroom';
const STUDENT_ID = 'raban-m';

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

function buildClassroomDoc() {
  return {
    id: CLASSROOM_ID,
    memberUids: [],
    teams: [
      {
        id: 'team-1',
        name: 'Team A',
        isUngrouped: false,
        students: [{ id: STUDENT_ID, name: 'Raban M', bucket: 'green', badges: [], history: [], score: 0, notes: [] }],
      },
    ],
    notebookConfig: {
      subjects: [{ id: 'subj-sci', name: 'Science' }],
      notebookTypes: [{ id: 'type-classwork', subjectId: 'subj-sci', name: 'Classwork', trackingMode: 'checkpoint', dailySettings: null }],
    },
    // THE EXACT "RABAN M" CONDITION: several checkpoints with NO student
    // record at all (sparse -> Not Submitted), and zero WorkRequests
    // anywhere in the classroom -- the old, buggy student-profile/alerts
    // reads (workRequestService-only) would report zero outstanding work
    // here, while the teacher's own Notebook Tracker correctly shows
    // three "Not Submitted" cells.
    checkpoints: [
      { id: 'cp-1', subjectId: 'subj-sci', notebookTypeId: 'type-classwork', title: 'Unit 1', description: '', givenDate: '2026-10-01', dueDate: '', order: 0, createdAt: '2026-10-01T00:00:00.000Z', records: [] },
      { id: 'cp-2', subjectId: 'subj-sci', notebookTypeId: 'type-classwork', title: 'Unit 2', description: '', givenDate: '2026-10-01', dueDate: '', order: 1, createdAt: '2026-10-01T00:00:00.000Z', records: [] },
      { id: 'cp-3', subjectId: 'subj-sci', notebookTypeId: 'type-classwork', title: 'Unit 3', description: '', givenDate: '2026-10-01', dueDate: '', order: 2, createdAt: '2026-10-01T00:00:00.000Z', records: [] },
    ],
    workRequests: [],
    assignmentConfig: { categories: [] },
    assignments: [],
    assignmentCheckpoints: [],
    learningRecord: { subjects: [] },
  };
}

let server;
let port;
let browser;
let page;
let app;
let db;

test.before(async () => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  app = admin.initializeApp({ projectId: PROJECT_ID }, 'notebook-status-parity-test');
  db = getFirestore(app);
  await db.collection('classrooms').doc(CLASSROOM_ID).set(buildClassroomDoc());

  ({ server, port } = await startStaticServer());
  browser = await chromium.launch();
  page = await browser.newPage();
});

test.after(async () => {
  await db.collection('classrooms').doc(CLASSROOM_ID).delete();
  await app.delete();
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

test('PARITY: the student portal’s own Firestore-backed notebook status read agrees with the shared service, for the exact "zero WorkRequests, several unsubmitted checkpoints" condition that broke in production', async () => {
  await page.goto(`http://127.0.0.1:${port}/index.html`);

  // Phase 1 — establish this device's real (emulator) anonymous Auth
  // identity for its one approved profile, same sequencing the real
  // fresh-join flow now uses (see
  // ui/student-portal/onboarding/StudentDeviceFlow.js). Connects the
  // Auth emulator explicitly in-page first — see this file's own
  // header comment on why that's needed here and nowhere else in this
  // app's own runtime code.
  const { uid } = await page.evaluate(
    async ({ classroomId, studentId, authEmulatorHost }) => {
      const studentDeviceService = await import('/js/services/studentDeviceService.js');
      const studentAuthService = await import('/js/services/studentAuthService.js');
      const { connectAuthEmulator } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js');

      studentDeviceService.addApprovedProfile({ studentId, classroomId });
      studentDeviceService.setActiveProfile({ studentId });

      const slotIndex = studentDeviceService.getSlotForStudent(studentId);
      connectAuthEmulator(studentAuthService.getAuthForSlot(slotIndex), `http://${authEmulatorHost}`, { disableWarnings: true });
      const signedInUid = await studentAuthService.ensureAnonymousSignIn(slotIndex);
      return { uid: signedInUid };
    },
    { classroomId: CLASSROOM_ID, studentId: STUDENT_ID, authEmulatorHost: AUTH_EMULATOR_HOST }
  );

  // Phase 2 — the trusted-server action this device's real join flow
  // would have performed via confirmStudentJoin (see
  // functions/src/studentJoin/studentJoinRepository.js), simulated here
  // directly via the Admin SDK (bypassing rules, exactly as that Cloud
  // Function itself does) — proving the REAL student-side code path
  // (not a stand-in) behaves correctly once a genuine session link
  // exists, same as it would in production.
  await db.collection('classrooms').doc(CLASSROOM_ID).collection('studentSessionLinks').doc(uid).set({
    studentId: STUDENT_ID,
    createdAt: new Date().toISOString(),
  });

  // Phase 3 — the actual parity comparison. Student side: the real,
  // unmodified production path. Teacher side: the Admin SDK directly —
  // equally valid "ground truth" for what this test checks (does the
  // student-computed summary agree with the real document?), and the
  // only new-fact-free way to read a classroom in this harness for its
  // actual owner.
  const studentSideResult = await page.evaluate(async () => {
    const studentPortalDataService = await import('/js/services/studentPortalDataService.js');
    return studentPortalDataService.getNotebookStatusForCurrentStudent();
  });

  const classroomSnap = await db.collection('classrooms').doc(CLASSROOM_ID).get();
  const classroom = classroomSnap.exists ? classroomSnap.data() : null;

  const notebookStatusModule = await import('../../js/services/notebookStatusService.js');
  const teacherSideResult = classroom ? notebookStatusModule.getNotebookStatusForStudent(classroom, STUDENT_ID) : null;

  assert.ok(classroom, 'the emulator-seeded classroom must actually exist');

  // THE ACTUAL BUG, reproduced and fixed: this must be 3, never 0.
  assert.equal(teacherSideResult.summary.awaitingSubmission, 3, 'teacher-side ground truth: three checkpoints with no record are Not Submitted');
  assert.equal(studentSideResult.summary.awaitingSubmission, 3, 'student portal must report the SAME count the teacher sees for this student — this is the literal reported bug');

  assert.deepEqual(studentSideResult.summary, teacherSideResult.summary, 'teacher and student views must never disagree about the same student’s own notebook status');
});
