#!/usr/bin/env node
/**
 * scripts/testLearnerConnectionEmulatorSuites.mjs
 *
 * Runs the two learner-connection / cross-project-bridge emulator
 * clusters, each against its own dedicated Firestore (+ Auth, for one
 * of them) project, serialized with --test-concurrency=1.
 *
 * THE ACTUAL BUG THIS CLOSES: both clusters already had this exact fix
 * documented (CLASSROOM_INVITATION_VERIFICATION_BRIDGE.md §14 and
 * NOTEBOOK_OBLIGATIONS_ENDPOINT.md's own "Testing" section) — node's
 * test runner executes separate test FILES concurrently by default,
 * and when multiple files share one real Firestore emulator project
 * (clearing/mutating the same collections), that concurrency produces
 * flaky, order-dependent failures (transaction lock timeouts, spurious
 * PERMISSION_DENIEDs) with NO code defect behind them — proven by every
 * file in both clusters passing 100% individually, in any order,
 * everywhere this was re-checked. The documented fix was never promoted
 * out of two separate feature docs into something anyone (human or
 * agent) would actually run — this script is that promotion.
 *
 * Cluster A — project demo-classmate-bridge-test (Firestore only):
 *   tests/rules/learnerConnection.rules.test.js
 *   tests/server/activateLearnerConnection.emulator.test.js
 *   tests/server/verifyLearnerConnection.emulator.test.js
 *
 * Cluster B — project demo-classmate-bridge-test-endpoint (Firestore + Auth):
 *   tests/functions/learningHubAuth.emulator.test.js
 *   tests/functions/verifyLearnerConnectionEndpoint.emulator.test.js
 *   tests/functions/activateLearnerConnectionEndpoint.emulator.test.js
 *   tests/functions/getClassroomRosterForLearnerEndpoint.emulator.test.js
 *   tests/functions/getNotebookObligationsForLearnerEndpoint.emulator.test.js
 *
 * Each `firebase emulators:exec` invocation is built as ONE command
 * string (not an argv array) and run via `spawnSync(cmd, {shell:
 * true})` — the same shape as this repo's own manual
 * `firebase emulators:exec --only ... "node --test ..."` doc examples,
 * just assembled in code. An argv array + shell:true was tried first
 * and rejected: Node only concatenates array elements for the shell,
 * it does not quote them (see Node's own DEP0190), so the inner
 * "node --test ..." command's spaces got re-split into separate
 * firebase-tools flags ("unknown option '--test'"). Building one
 * pre-quoted string sidesteps that entirely.
 *
 * Usage:
 *   node scripts/testLearnerConnectionEmulatorSuites.mjs
 *   npm run test:emulator:learner-connection
 */
import { spawnSync } from 'node:child_process';

const REPO_ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const CLUSTERS = [
  {
    name: 'learner-connection-bridge (rules + server, Firestore only)',
    project: 'demo-classmate-bridge-test',
    only: 'firestore',
    files: [
      'tests/rules/learnerConnection.rules.test.js',
      'tests/server/activateLearnerConnection.emulator.test.js',
      'tests/server/verifyLearnerConnection.emulator.test.js',
    ],
  },
  {
    name: 'learning-hub-endpoint-bridge (functions, Firestore + Auth)',
    project: 'demo-classmate-bridge-test-endpoint',
    only: 'firestore,auth',
    files: [
      'tests/functions/learningHubAuth.emulator.test.js',
      'tests/functions/verifyLearnerConnectionEndpoint.emulator.test.js',
      'tests/functions/activateLearnerConnectionEndpoint.emulator.test.js',
      'tests/functions/getClassroomRosterForLearnerEndpoint.emulator.test.js',
      'tests/functions/getNotebookObligationsForLearnerEndpoint.emulator.test.js',
    ],
  },
];

let overallExitCode = 0;

for (const cluster of CLUSTERS) {
  console.log(`\n[testLearnerConnectionEmulatorSuites] Running cluster: ${cluster.name}`);
  const nodeTestCommand = `node --test --test-concurrency=1 ${cluster.files.join(' ')}`;
  const fullCommand = `firebase emulators:exec --project ${cluster.project} --only ${cluster.only} "${nodeTestCommand}"`;
  const result = spawnSync(fullCommand, { cwd: REPO_ROOT, stdio: 'inherit', shell: true });
  const exitCode = result.status ?? 1;
  if (exitCode !== 0) overallExitCode = exitCode;
}

process.exit(overallExitCode);
