#!/usr/bin/env node
/**
 * scripts/runUnitTests.mjs
 *
 * Runs every test file in tests/ that does NOT require a Firestore or
 * Auth emulator — i.e. everything except *.rules.test.js (its own,
 * already-reliable convention, always emulator-backed) and
 * *.emulator.test.js (ditto).
 *
 * THE ACTUAL BUG THIS CLOSES: a prior ad hoc "run everything except the
 * two suffixed conventions" sweep (tests/functions/
 * activateLearnerConnectionEndpoint.test.js and 6 siblings — see
 * docs/architecture/TEST_SUITE_ORGANIZATION.md) trusted the *.emulator.
 * test.js suffix to mean "needs an emulator" without ever verifying the
 * converse: that everything NOT carrying that suffix genuinely doesn't.
 * Those 7 files quietly required the Firestore+Auth emulators (real
 * firebase-admin imports, FIRESTORE_EMULATOR_HOST, emulator ID-token
 * minting) but had never been renamed to say so — so a plain sweep ran
 * them with no emulator running, and they failed closed, producing ~65
 * misleading "regression" failures across an otherwise-healthy release.
 *
 * This script doesn't just trust the naming convention either — it
 * verifies it, every run: every file selected as "unit" is scanned for
 * the same tells (FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST,
 * a firebase-admin import, @firebase/rules-unit-testing,
 * mintEmulatorIdToken, connectFirestoreEmulator/connectAuthEmulator). A
 * match means the file needs renaming to *.emulator.test.js (or
 * *.rules.test.js) — this script refuses to run and lists exactly which
 * file(s), rather than silently either skipping them or running them
 * unsupported.
 *
 * Usage:
 *   node scripts/runUnitTests.mjs
 *   npm run test:unit
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const TESTS_ROOT = join(REPO_ROOT, 'tests');

const EMULATOR_TELLS = [
  /FIRESTORE_EMULATOR_HOST/,
  /FIREBASE_AUTH_EMULATOR_HOST/,
  /from ['"]firebase-admin/,
  /@firebase\/rules-unit-testing/,
  /mintEmulatorIdToken/,
  /connectFirestoreEmulator/,
  /connectAuthEmulator/,
  /initializeTestEnvironment/,
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (entry.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const allTestFiles = walk(TESTS_ROOT);
const unitFiles = allTestFiles.filter(
  (f) => !f.endsWith('.rules.test.js') && !f.endsWith('.emulator.test.js')
);

const misclassified = [];
for (const file of unitFiles) {
  const source = readFileSync(file, 'utf8');
  if (EMULATOR_TELLS.some((pattern) => pattern.test(source))) {
    misclassified.push(relative(REPO_ROOT, file));
  }
}

if (misclassified.length > 0) {
  console.error(
    '[runUnitTests] Refusing to run — the following file(s) are classified as plain unit tests ' +
      '(no .rules.test.js or .emulator.test.js suffix) but reference emulator-only APIs:\n'
  );
  for (const f of misclassified) console.error(`  - ${f}`);
  console.error(
    '\nRename each to *.emulator.test.js (or *.rules.test.js if it uses @firebase/rules-unit-testing) ' +
      'and add it to the correct cluster in scripts/testLearnerConnectionEmulatorSuites.mjs or its own ' +
      'firebase emulators:exec invocation — see docs/architecture/TEST_SUITE_ORGANIZATION.md.'
  );
  process.exit(1);
}

const relativeUnitFiles = unitFiles.map((f) => relative(REPO_ROOT, f));
console.log(`[runUnitTests] Running ${relativeUnitFiles.length} non-emulator test files...`);

const result = spawnSync(
  process.execPath,
  [
    '--experimental-loader',
    './tests/helpers/firestoreNetworkImportStub.mjs',
    '--test',
    ...relativeUnitFiles,
  ],
  { cwd: REPO_ROOT, stdio: 'inherit' }
);

process.exit(result.status ?? 1);
