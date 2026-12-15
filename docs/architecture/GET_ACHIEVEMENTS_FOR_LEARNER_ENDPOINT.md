# Learning Hub Student Experience Migration — ClassMate-side: `getAchievementsForLearner`

**Status:** Implemented in an isolated worktree/branch (`feature/learning-hub-achievements-endpoint`, off `classmate` `main` @ `121a824`), tested against the local Firestore + Auth emulators (22 new tests, plus the full existing `tests/functions/` suite re-run clean — 145/145). **Not pushed, not merged, not deployed.**

## What this is

The next migration slice after Learning Hub's own "My Notebook" (see `learning-hub`'s `docs/architecture/STUDENT_DASHBOARD_MIGRATION_SLICE_1.md` and `WORK-0046` in `classroom-tracker/.claude/supervisor/registry/work-registry.json`). Of the remaining scope listed there — standings, recognition/badges, timeline, dashboard home summary — this covers **recognition/badges**, scoped narrowly to the one piece of it that is already 100% student-facing inside ClassMate's own Student Mode today: **"My Achievements"** (`ui/student-portal/views/StudentAchievementsView.js`'s own `getAchievements()` — a signed-in student's own Behaviour Badges, names only). This endpoint's response is a direct, deliberate mirror of that existing client-side projection.

Deliberately NOT in this slice: the Recognition Wall (weekly computed categories, leaderboard-style, involves comparing against classmates — a materially different, more sensitive surface than a student reading their own badge list) and the Student Growth Dashboard's exam-trajectory/goals data. Both are reasonable next slices but were judged too large to also do safely in this same pass.

## Architecture

```
Learning Hub browser
  -> (new, not yet built this session) app/achievements-ui.js
  -> (new, not yet built this session) app/repository/achievements-client.js
  -> Learning Hub Cloud Function: getAchievements (TO BE ADDED to learning-hub,
     mirroring functions/src/getNotebookObligations.js's own pattern exactly:
     auth -> request-shape allowlist -> local ownership + ACTIVE-membership
     short-circuit -> forward idToken to ClassMate)
  -> ClassMate Cloud Function: getAchievementsForLearner (THIS SLICE, done)
     functions/src/getAchievementsForLearnerEndpoint.js
```

## Request/response contract

```
POST .../getAchievementsForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string" }

-> { ok: true, achievements: [{ id, label, earnedOn: null }, ...] }
-> { ok: false, error: "achievements_unavailable" | "unauthenticated" | "invalid_request" }
```

`studentId` is never an accepted input — resolved exclusively, server-side, from the caller's own ACTIVE `learnerClassroomRelationships/{learnerProfileId}_{classroomId}` record (the exact same resolution mechanism `verifyLearnerConnectionEndpoint.js`'s own bridge already establishes; this endpoint only reads it, never writes it).

## Security posture

Follows `verifyLearnerConnectionEndpoint.js`'s established pattern exactly: `learningHubAuth.js` verifies the caller is a real, signed-in Learning Hub user; `learnerProfileOwnership.js` (the already-provisioned, IAM-impersonated cross-project call) binds the claimed `learnerProfileId` to that identity; every rejection past the 401 gate collapses to the identical `achievements_unavailable` (anti-oracle). New to this endpoint: the classroom document lookup and student projection are scoped to exactly one student (the one resolved from the ACTIVE relationship) — every other student's `badges`, `score`, `history`, and `submissions` in the same classroom document are read into memory (Admin SDK has no partial-document read for a nested array) but never serialized into the response. A dedicated test (`SECURITY PROOF: the response never contains any OTHER student's badges...`) proves this directly rather than only asserting it by code inspection.

No Firestore writes anywhere in this endpoint.

## Known, deliberate scope limitations

1. **Badge names only, no award date.** `earnedOn` is always `null` — ClassMate's own `Student.badges` model doesn't track individual award timestamps yet (see `models/Student.js`'s own comment); this endpoint cannot return data that doesn't exist upstream.
2. **No Learning Hub-side consumer yet.** The proxy Cloud Function, client, and UI screen on Learning Hub's side are not part of this commit — see this doc's own "Architecture" section above for the exact shape the next pass should build, matching `getNotebookObligations.js`'s already-established pattern.
3. **Not deployed.** Same as every prior slice in this migration — deployment is a separate, explicit human decision.
