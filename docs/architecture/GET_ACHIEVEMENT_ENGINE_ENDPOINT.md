# Achievement Engine for Learner — WORK-0046 Student Profile foundation (Priority 2)

**Status:** Implemented in an isolated worktree/branch
(`feature/achievement-engine-and-assignments`, built on top of
`feature/learning-hub-achievements-endpoint` merged with
`feature/learning-hub-recognition-wall-endpoint`), tested against the
local Firestore + Auth emulators and pure-Node parity tests. **Not
committed to `main`, not pushed, not merged, not deployed.**

## What this is

One of two prerequisite data sources for the authorised "Complete
Student Profile" phase of WORK-0046. ClassMate now has **two distinct,
structurally unrelated achievement systems** sharing the word
"achievement"/"badge" in casual conversation only:

1. **Legacy free-text badges** (`student.badges[]`) — teacher-awarded,
   no levels, no catalog. Already reproduced by the existing
   `getAchievementsForLearner` endpoint. **Untouched by this slice.**
2. **The Badge & Achievement Engine** (`services/achievementEngine.js` /
   `services/achievementService.js`) — persisted Achievement Events,
   a real catalog (`config/badgeDefinitions.js`), derived levels,
   themes, visual stages, and progression milestones. Confirmed, via
   fresh investigation (not assumed from the prior parity audit), to
   have a real student-facing consumer today:
   `js/services/studentPortalDataService.js`'s
   `getAchievementBadgesForCurrentStudent()`, called by
   `js/ui/student-portal/views/StudentProfileView.js`'s own
   "Achievements" section. The original 34-capability audit's "teacher-
   only, zero student surface" finding for this engine is **confirmed
   stale** — ClassMate's own Student Profile has since gained this.

This endpoint migrates #2 only, exactly as it exists — nothing about
#1 was read, modified, or touched.

## Investigation findings (read before trusting any claim elsewhere about this feature)

- **Only one badge is currently awarded automatically:** of the 4
  `weekly-standing` recognitionTypes defined in the catalog
  (`winning-team-member`, `team-topper`, `climber`, `helper`), only
  `winning-team-member` has a real award rule wired up
  (`AWARD_RULES` in `achievementEngine.js`, via
  `badgeAwardRules/winningTeamMemberRule.js`) — the other three exist
  in the catalog (so the UI never assumes "exactly one badge exists")
  but nothing awards them yet. A second family, `notebook-habits` (3
  types), is defined for teacher-manual award via
  `services/notebookBadgeService.js` — not independently re-verified
  this pass; this endpoint reproduces whatever events exist in the
  real collection, regardless of which family/mechanism produced them.
- **Persistent vs. dynamic, precisely:** Achievement Events themselves
  ARE persisted — `classrooms/{id}/achievementEvents/{eventId}`, one
  document per award, deterministic id (student + badge + cycle),
  idempotent by construction (confirmed directly in
  `js/repositories/firestoreClassroomRepository.js`'s
  `saveAchievementEvent()`/`listAchievementEvents()`). The **level**,
  **stage**, and **next milestone** a learner sees are never
  themselves stored — `summarizeStudentBadges()` derives them fresh
  on every call: level = a plain count of that student's own events
  for that badge type (confirmed directly in
  `js/services/achievementEngine.js`'s own header comment — "never a
  separately-stored counter").
- **Themes = 4 named colour palettes** (amber/blue/green/purple, each
  a 5-value palette: primary/dark/light/surface/accent), reused
  directly from `ui/components/Icon.js`'s own category colours — not
  a separate colour system invented for badges.
- **Visual stages = 5 tiers** (Starting Out ≥1, Building ≥3,
  Established ≥5, Elite ≥10, Master ≥20) and **milestones** = `[1, 5,
  10, 20, 50]` (progression markers for "X more to next," never a
  level cap — level 51 is valid and still reads as Master).
- **Current Firestore rule on `achievementEvents`** (confirmed
  directly): `allow read, create, update: if request.auth != null &&
  request.auth.uid in memberUids` — **teacher-only, no student read
  path exists in ClassMate itself today.** This endpoint is the first
  student-facing read of this collection, anywhere — it does not rely
  on or need this rule to change (Admin SDK bypasses it, same as
  every other endpoint in this bridge), and never writes to it.

## Current architecture

```
Learning Hub (future slice, not built here)
  -> (future) functions/src/getAchievementEngine.js
  -> ClassMate Cloud Function: getAchievementEngineForLearner
     (functions/src/getAchievementEngineForLearnerEndpoint.js)
     -> functions/src/achievementEngineProjection.js (NEW, verbatim
        duplicate of js/services/achievementEngine.js's
        summarizeStudentBadges() + js/config/badgeDefinitions.js's
        catalog data)
```

## Request/response contract

```
POST .../getAchievementEngineForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string" }

-> { ok: true, badges: [
     { family, recognitionType, title, description, icon, theme,
       level, stage: { id, label } | null, nextMilestone,
       firstEarnedAt, lastEarnedAt, historyCount },
     ...
   ] }
-> { ok: false, error: <code> }  (uniform anti-oracle failure)
```

A badge the student has never earned simply doesn't appear (mirrors
the real `summarizeStudentBadges()`'s own sparse convention — never
rendered at level 0). `historyCount` is included instead of the full
event history array — every field `StudentProfileView.js`'s own
Achievements section actually renders is present; the raw event
documents (ids, cycleIds) are not relayed.

## Security posture

Identical trust model to every prior endpoint in this bridge: caller
ID-token verification, local ownership + ACTIVE-membership
short-circuit, `studentId` resolved exclusively from the caller's own
ACTIVE `learnerClassroomRelationships` record (never accepted as
input), strict request-field allowlist (`studentId` injection
rejected outright), anti-oracle failure collapsing, explicit
field-by-field response construction (never a spread).

**Narrower than Recognition/Standings, by design, reasoned not
asserted:** those two endpoints return classroom-wide leaderboards
because ClassMate's own live screens already show them to every
classroom member. Achievement Events have no such live-visibility
precedent (confirmed teacher-only above) — so this endpoint never
returns another student's data under any circumstance; the
Firestore query is always scoped to exactly one server-resolved
`studentId`, and a dedicated test proves the response never contains
another seeded student's id even when multiple students' events
exist in the same classroom.

## Testing

- `tests/functions/achievementEngineProjection.test.js` — **9/9**,
  pure Node, no emulator. Parity-tested directly against the real
  `js/services/achievementEngine.js` + `js/config/badgeDefinitions.js`
  (catalog data equality, every stage/milestone boundary, multi-badge
  grouping, catalog-removed-badge skip behaviour).
- `tests/functions/getAchievementEngineForLearnerEndpoint.test.js` —
  **11/11**, emulator-backed (Firestore + Auth). Auth/request
  validation, identity-scoping/anti-oracle proofs (including an
  explicit cross-student leak check), response-shape validation, an
  empty-events honest-empty-array proof.
- Full repository regression (`firebase emulators:exec --only
  firestore,auth --project demo-classmate-bridge-test-endpoint "node
  --test --test-concurrency=1 tests/**/*.test.js"`): **2586/2612**,
  26 pre-existing failures (deviceSignIn rate-limiter timing,
  firestoreIndexes, assessmentService, assessmentTimetableLinkService,
  notebookReviewService, workspaceService, programmeSessionView,
  workRequestReviewRollback) — confirmed identical to the baseline
  failure set measured before any new code in this slice was written;
  zero new failures.

## Known, deliberate scope limitations

1. **No Learning Hub-side client/UI built in this slice** — ClassMate-
   side endpoint only, matching how every prior endpoint in this
   bridge was built in its own worktree first, consumed by Learning
   Hub in a separate, later slice (the Student Profile aggregation).
2. **No classroom-side deploy.** Nothing in this slice is deployed.
3. **First active classroom only** — same documented cut as every
   prior slice.
4. **The `notebook-habits` badge family's real teacher-award flow
   (`notebookBadgeService.js`) was not independently re-verified this
   pass** — this endpoint faithfully reproduces whatever Achievement
   Events exist for a student regardless of family, so it does not
   need that flow to be correct to be correct itself, but a reviewer
   should not assume this doc confirms that flow's own behaviour.

## What is explicitly NOT in this slice

Any change to `student.badges[]`/`getAchievementsForLearnerEndpoint.js`
(the legacy system); any award/write logic (`buildEventsForCycle()`,
`awardForCycle()`); a Learning Hub-side consumer; any change to
Firestore security rules; any work on the separately-tracked
classroom-read `|| true` security remediation.

## Deploy status

**Nothing in this slice is deployed.** Deployment of any of the
backend pieces is a separate, explicit human decision outside this
session's authority.
