# Test Suite Organization

How this repo's `tests/` directory is organized, how to run each group
correctly, and the two incidents that made this document necessary.
This is the canonical reference — update it here first; the
per-feature docs that used to carry this knowledge in fragments
(`CLASSROOM_INVITATION_VERIFICATION_BRIDGE.md` §14,
`NOTEBOOK_OBLIGATIONS_ENDPOINT.md`'s own "Testing" section) now point
back to this file rather than repeating it.

## The three conventions

Every file under `tests/` is one of three kinds, by its own filename
suffix — this suffix is load-bearing, not decorative:

- **`*.rules.test.js`** — Firestore Rules Emulator tests
  (`@firebase/rules-unit-testing`). Always emulator-backed, by
  definition.
- **`*.emulator.test.js`** — real Firestore and/or Auth emulator tests
  via `firebase-admin`/the real Firebase SDK against a running
  emulator. Always emulator-backed.
- **Plain `*.test.js`** — everything else. Must have **zero** emulator
  dependency: no `firebase-admin` import, no
  `FIRESTORE_EMULATOR_HOST`/`FIREBASE_AUTH_EMULATOR_HOST`, no
  `@firebase/rules-unit-testing`, no `mintEmulatorIdToken`. If a file
  needs any of these, it must carry the `.emulator.test.js` suffix —
  see "Incident 1" below for what happens when this drifts.

## Running tests

```
npm run test:unit                        # every plain, non-emulator test file
npm run test:emulator:learner-connection # the learner-connection / Learning-Hub-bridge clusters (see below)
```

`test:unit` (`scripts/runUnitTests.mjs`) does not just trust the naming
convention — it scans every file it's about to run for the same
emulator tells listed above, and refuses to run (listing exactly which
file) if any plain-suffixed file matches. A file that trips this check
needs renaming to `.emulator.test.js`, not silently skipping.

Every other `*.rules.test.js` and `*.emulator.test.js` file not covered
by `test:emulator:learner-connection` is still run the way its own
header comment documents — e.g.
`tests/functions/deviceSignIn/*.emulator.test.js`,
`tests/functions/studentJoin/studentJoinEndpoints.emulator.test.js`,
`tests/functions/studentHandoff/*.emulator.test.js`,
`tests/rules/classroomReadSecurity.rules.test.js`. Those suites have
no known concurrency conflict with each other today — consolidating
them into a shared script is explicitly out of scope for this change;
do it if and when a real conflict is found, not speculatively.

## Shared-emulator-project clusters (serialize, don't run loose)

Two groups of files deliberately share one Firestore emulator project
across files (to prove cross-suite consistency, e.g. "the same ruleset
version is live for both the rules test and the admin-SDK test"). Node's
test runner executes separate test **files** concurrently by default;
when multiple files mutate/clear the same shared Firestore project
concurrently, that produces flaky, order-dependent failures (transaction
lock timeouts, spurious `PERMISSION_DENIED`) — **a test-infrastructure
property, not a product defect**: every file below is 100% green run
completely alone, in any order.

`scripts/testLearnerConnectionEmulatorSuites.mjs` runs both clusters
correctly (`--test-concurrency=1`, one `firebase emulators:exec` per
cluster, its own project each):

- **`demo-classmate-bridge-test`** (Firestore only):
  `tests/rules/learnerConnection.rules.test.js`,
  `tests/server/activateLearnerConnection.emulator.test.js`,
  `tests/server/verifyLearnerConnection.emulator.test.js`.
- **`demo-classmate-bridge-test-endpoint`** (Firestore + Auth):
  `tests/functions/learningHubAuth.emulator.test.js`,
  `tests/functions/verifyLearnerConnectionEndpoint.emulator.test.js`,
  `tests/functions/activateLearnerConnectionEndpoint.emulator.test.js`,
  `tests/functions/getClassroomRosterForLearnerEndpoint.emulator.test.js`,
  `tests/functions/getNotebookObligationsForLearnerEndpoint.emulator.test.js`.

If you add a new file to either project, add it to the matching
cluster array in `scripts/testLearnerConnectionEmulatorSuites.mjs` —
don't invent a third, unserialized way to run it alongside its
siblings.

## Incident 1 — misclassified emulator tests produced ~65 false failures

A whole-repo sweep that selected "everything not named `*.emulator.test.js`
or `*.rules.test.js`" picked up 7 files that genuinely required the
Firestore/Auth emulators but had never been given that suffix:
`activateLearnerConnectionEndpoint`, `getClassroomRosterForLearnerEndpoint`,
`getNotebookObligationsForLearnerEndpoint`, `learningHubAuth`,
`verifyLearnerConnectionEndpoint` (all under `tests/functions/`), and
`tests/server/activateLearnerConnection` / `verifyLearnerConnection`.
Run with no emulator reachable, they failed closed — ~65 "regression"
failures across an otherwise fully green release, none of them real.
Fixed by renaming all 7 to `*.emulator.test.js` (content unchanged) and
adding `scripts/runUnitTests.mjs`'s own content scan so this can't
silently recur.

## Incident 2 — shared-project concurrency races

Documented independently, twice, before this file existed —
`CLASSROOM_INVITATION_VERIFICATION_BRIDGE.md` §14 (the
`demo-classmate-bridge-test` cluster) and
`NOTEBOOK_OBLIGATIONS_ENDPOINT.md`'s "Testing" section (the
`demo-classmate-bridge-test-endpoint` cluster) — each found the same
root cause independently and each wrote down the same fix
(`--test-concurrency=1`), but neither fix was ever promoted into
something that runs by default. Combined with Incident 1's
misclassification, a later whole-repo run that combined both clusters
under one project flag with no concurrency guard produced 23 further
false failures on top of the ~65 from Incident 1. `scripts/
testLearnerConnectionEmulatorSuites.mjs` is that promotion — confirmed
deterministic (both clusters 100% green) across repeated runs.

## What this document does not cover

- The 4 genuinely pre-existing, unrelated failures this investigation
  also surfaced (`tests/config/firestoreIndexes.test.js`,
  `tests/services/assessmentService.test.js`,
  `tests/services/assessmentTimetableLinkService.test.js`,
  `tests/services/notebookReviewService.test.js`) and the 2
  already-known UI baseline failures
  (`tests/ui/programmeSessionView.test.js`,
  `tests/ui/workRequestReviewRollback.test.js`) are real, reproducible
  defects in unrelated features — deliberately not touched here.
- Wiring any of this into GitHub Actions CI. This repo's CI
  (`.github/workflows/firebase-hosting-*.yml`) does not run tests
  today at all; adding that is a separate, larger decision, not an
  incidental part of this fix.
