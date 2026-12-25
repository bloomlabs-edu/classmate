/**
 * tests/services/workspaceServiceMappingRepair.test.js
 *
 * PR #35 adversarial review, Medium finding: the self-heal mapping
 * writes (repairJoinCodeMapping / repairStudentJoinCodeMapping, added
 * alongside StudentAccessView.js's own Copy/Share handlers) call the
 * exact same create-only setDoc() the original createJoinCodeMapping()/
 * createStudentJoinCodeMapping() use (see firestoreClassroomRepository.js)
 * — for a mapping that already exists and is already correct, Firestore
 * classifies that write as an update, and firestore.rules denies it
 * unconditionally (`allow update, delete: if false` — see
 * tests/rules/joinCodesReadSecurity.rules.test.js for the real-rules
 * proof of that denial, and of the mapping-hijack protection it buys).
 * That denial is an expected, intentional no-op here, not a real
 * error — these tests prove workspaceService.js's own error
 * classification logic directly, by mocking the repository call each
 * function makes, rather than re-deriving the rules behavior.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import '../helpers/domGlobalsStub.mjs';
import * as workspaceService from '../../js/services/workspaceService.js';
import { firestoreClassroomRepository as repository } from '../../js/repositories/firestoreClassroomRepository.js';

function permissionDeniedError() {
  const error = new Error('Missing or insufficient permissions.');
  error.code = 'permission-denied';
  return error;
}

function unavailableError() {
  const error = new Error('The service is currently unavailable.');
  error.code = 'unavailable';
  return error;
}

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('repairJoinCodeMapping: missing mapping — repository call succeeds, no error logged', async (t) => {
  t.mock.method(repository, 'createJoinCodeMapping', () => Promise.resolve());
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.repairJoinCodeMapping('R775Q6', 'classroom-a', 'teacher');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 0, 'a successful repair (the genuinely-missing-mapping case) must never log anything');
});

test('repairJoinCodeMapping: mapping already exists and is already correct — permission-denied is swallowed as an expected no-op, never logged', async (t) => {
  t.mock.method(repository, 'createJoinCodeMapping', () => Promise.reject(permissionDeniedError()));
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.repairJoinCodeMapping('R775Q6', 'classroom-a', 'teacher');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 0, 'this is the common case this fix targets — must not spam production logs on every Copy/Share of an already-working classroom');
});

test('repairJoinCodeMapping: an unexpected failure (not permission-denied) is still logged, never silently swallowed', async (t) => {
  t.mock.method(repository, 'createJoinCodeMapping', () => Promise.reject(unavailableError()));
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.repairJoinCodeMapping('R775Q6', 'classroom-a', 'teacher');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 1, 'a genuinely unexpected error must remain observable');
  assert.equal(errorMock.mock.calls[0].arguments[1]?.code, 'unavailable');
});

test('repairStudentJoinCodeMapping: missing mapping — repository call succeeds, no error logged', async (t) => {
  t.mock.method(repository, 'createStudentJoinCodeMapping', () => Promise.resolve());
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.repairStudentJoinCodeMapping('ZW4R4C', 'classroom-a');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 0);
});

test('repairStudentJoinCodeMapping: mapping already exists and is already correct — permission-denied is swallowed as an expected no-op, never logged', async (t) => {
  t.mock.method(repository, 'createStudentJoinCodeMapping', () => Promise.reject(permissionDeniedError()));
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.repairStudentJoinCodeMapping('ZW4R4C', 'classroom-a');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 0);
});

test('repairStudentJoinCodeMapping: an unexpected failure (not permission-denied) is still logged, never silently swallowed', async (t) => {
  t.mock.method(repository, 'createStudentJoinCodeMapping', () => Promise.reject(unavailableError()));
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.repairStudentJoinCodeMapping('ZW4R4C', 'classroom-a');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 1);
  assert.equal(errorMock.mock.calls[0].arguments[1]?.code, 'unavailable');
});

test('createJoinCodeMapping (first-generation path, unchanged) still logs ANY failure, including permission-denied — proving this fix did not weaken the original function', async (t) => {
  t.mock.method(repository, 'createJoinCodeMapping', () => Promise.reject(permissionDeniedError()));
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.createJoinCodeMapping('R775Q6', 'classroom-a', 'teacher');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 1, 'the original create* function must be untouched by this fix — it has no expected-failure case');
});

test('createStudentJoinCodeMapping (first-generation path, unchanged) still logs ANY failure, including permission-denied — proving this fix did not weaken the original function', async (t) => {
  t.mock.method(repository, 'createStudentJoinCodeMapping', () => Promise.reject(permissionDeniedError()));
  const errorMock = t.mock.method(console, 'error', () => {});

  workspaceService.createStudentJoinCodeMapping('ZW4R4C', 'classroom-a');
  await flushMicrotasks();

  assert.equal(errorMock.mock.calls.length, 1);
});
