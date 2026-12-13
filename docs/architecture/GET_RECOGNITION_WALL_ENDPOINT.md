# Recognition Wall for Learner — WORK-0046 Recognition Wall slice

**Status:** Implemented in an isolated worktree/branch
(`feature/learning-hub-recognition-wall-endpoint`, off
`feature/learning-hub-recognition-standings-endpoint` @ `1a8794c`, off
`origin/main` @ `52a4d94`), tested against the local Firestore + Auth
emulators and pure-Node parity tests. **Not committed to `main`, not
pushed, not merged, not deployed.**

## What this is

The next slice of the Student Mode → Learning Hub migration (see
`WORK-0046`). Of the recognition/standings/timeline/dashboard scope this
migration still has open, this covers the five established **Recognition
Wall** categories — Star Performer, Longest Learning Streak, Notebook
Champion, Biggest Climber, Team Champion — for a caller-selected period
(This Week / This Month / All Time), building directly on the already-shipped
`getStandingsForLearner`/`getStudentTimelineForLearner` endpoints without
touching either.

## Investigation findings (read before trusting any claim elsewhere about this feature)

- **Real source of the five categories:** `js/services/studentProgressService.js`'s
  `getLeaderboard()`/`getRecognitionWinners()` dispatch, driven by
  `js/config/recognitionCategories.js`'s plain-data category list
  (`resolverId` per category: `stars`, `streak`, `notebook_completion`,
  `biggest_climber`, `team_stars`).
- **Persistent vs. dynamic:** strictly **dynamic** — nothing is stored.
  Every call recomputes from `student.history` (append-only, survives a
  scoreboard reset) and the legacy Notebook Register. `js/services/recognitionService.js`
  is a *different* feature (Completion Stars / badge-award mechanics,
  already-persisted `student.history`/`student.badges[]` writes) —
  confirmed by reading it in full; it does not compute Recognition Wall
  winners and was correctly **not** reused here.
- **Period computation:** `resolveRangeForPeriod()` — `week`/`month` via
  `getWeekRange()`/`getMonthRange()`, `all_time` via a fixed
  `{start:'0000-01-01', end:'9999-12-31'}` sentinel. `anchorDateKey`
  (defaults to today) is what makes this testable deterministically.
- **NON-OBVIOUS FINDING, preserved exactly as found:** Longest Streak and
  Notebook Champion read the **legacy Notebook Register**
  (`classroom.notebooks[subjectId][notebookTypeId][dateKey][studentId]`,
  via `notebookService.js`'s `getStudentHistory()`) — a different,
  older data model than the **Checkpoint** system
  (`classroom.notebookChecks`-shaped) the already-shipped "My Notebook"
  endpoint reads. This is confirmed deliberate, not an inconsistency to
  "fix": `notebookService.js`'s own header comment names
  `studentProgressService`/Star Performer as the Register's intended
  downstream consumer. Recognition criteria are reproduced exactly as
  ClassMate computes them today, including this dependency.
- **Team Champion vs. Team Standings — related but genuinely different
  metrics, confirmed by reading both real services:** `teamStatisticsService.js`'s
  own header comment states its `getStudentScoreInPeriod()` counts "both
  positive and negative entries... unlike `studentProgressService.js`'s
  own 'stars' (positive-only) convention." Team Champion's `stars` and
  Team Standings' `score` are not the same number for the same team in
  the same period — reusing one for the other would silently change
  Team Champion's result. They share no helper function.
- **A real, non-obvious structural difference also preserved exactly:**
  `getTeamRankInRange()` (Team Champion) does **not** filter out the
  "Ungrouped" team the way `teamStatisticsService.js`'s
  `getRealTeams()`/live Team Standings does — confirmed directly in the
  real source, proven by a dedicated test, not assumed.
- **Visibility precedent, confirmed from `js/ui/views/RecognitionScreenView.js`:**
  every category's full leaderboard (every student's/team's own
  name+value+rank) already renders to any classroom member who opens
  Recognition today — a classroom-wide leaderboard is the feature, not
  an incidental exposure.

## Reuse-vs-new-endpoint decision

Considered and rejected, with reasons:
- **Extending `getStandingsForLearner`:** rejected — conflates two
  genuinely different metrics (net score vs. positive-only stars) and
  two different date semantics (live-since-reset vs. caller-selectable
  period), which the real app's own source code keeps deliberately
  separate.
- **Extending `getAchievementsForLearner`:** rejected — that endpoint
  surfaces `student.badges[]` (teacher-awarded, persisted, free-text), a
  structurally unrelated feature that happens to share the word
  "recognition" in casual conversation only.
- **A new `getRecognitionForLearner` endpoint:** the one option that
  doesn't conflate anything, and matches the human requirement to keep
  period-based leaderboards a distinct screen from general standings —
  built.

## Current architecture

```
Learning Hub browser (not built this slice — ClassMate-side only)
  -> (future) app/repository/recognition-client.js
  -> (future) Learning Hub Cloud Function: getRecognition
     -> ClassMate Cloud Function: getRecognitionForLearner
        (functions/src/getRecognitionForLearnerEndpoint.js)
        -> functions/src/recognitionProjection.js (NEW, deploy-boundary
           duplicate of studentProgressService.js's dispatch + its pure
           dependencies)
        -> functions/src/recognitionCategoriesData.js (NEW, duplicate of
           config/recognitionCategories.js — pure data)
```

## Request/response contract

```
POST .../getRecognitionForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string", "period": "week" | "month" | "all_time" }

-> { ok: true, period, viewerStudentId,
     categories: [
       { categoryId, label, icon, group, reasonText,
         winners: [ ...rank-1 co-winners, shape varies by category... ],
         leaderboard: [ ...full ranked list, same shape... ] },
       ...
     ] }
-> { ok: false, error: <code> }  (uniform anti-oracle failure, every rejection reason collapses to this)
```

`categories` only includes categories that support the requested
`period` (`biggest_climber` is omitted for `all_time`, matching
`listRecognitionCategoriesForPeriod()`). Per-category entry shape, by
resolver (never a spread — explicit field-by-field projection):
- `stars` (Star Performer): `{studentId, studentName, teamId, bucket, stars, rank}`
- `streak` (Longest Streak): `{studentId, studentName, teamId, bucket, streak, rank}`
- `notebook_completion` (Notebook Champion): `{studentId, studentName, teamId, bucket, completionPercent, rank}`
- `team_stars` (Team Champion): `{teamId, teamName, stars, rank}`
- `biggest_climber` (Biggest Climber): `{studentId, studentName, teamId, bucket, previousRank, currentRank, movement, stars}` (no `rank` field — matches the real resolver, which has none)

## Security posture

Identical trust model to every prior endpoint: caller ID-token
verification, local ownership + ACTIVE-membership short-circuit,
`studentId` resolved exclusively from the caller's own ACTIVE
`learnerClassroomRelationships` record (never accepted as input), strict
request-field allowlist (`studentId` injection rejected outright, and —
new for this endpoint — `period` validated against the real
`RECOGNITION_PERIODS` enum, never silently coerced to a default),
anti-oracle failure collapsing, explicit field-by-field response
construction.

**What "entitled to see" means here, reasoned, not asserted:** every
category's full leaderboard — including every other student's/team's own
name and value — is returned. This is **not** an over-exposure relative
to `getStandingsForLearner`'s own-row-only `student` field: that
restriction existed because ClassMate's live Team Detail screen is
"deliberately minimal... not full roster/stat exploration" (per the
capability audit). Recognition Wall has no equivalent restriction in the
live product — `RecognitionScreenView.js` already shows every
classmate's name/rank for every category, confirmed directly, not
assumed. Mirroring that exactly is the correct projection; restricting it
further would under-expose relative to what ClassMate already shows.

`viewerStudentId` is the caller's own already-known identity, included so
a future UI can highlight "this is you" inside a shared leaderboard
without a second round trip — never another student's id.

## Testing

- `tests/functions/recognitionProjection.test.js` — **39/39**, pure Node,
  no emulator. Parity-tested directly against the real
  `js/services/studentProgressService.js` (not a hand-written "expected"
  fixture) for every one of the 5 categories across every period each one
  supports, plus the low-level building blocks (`getStarsInRange`,
  `getTeamRankInRange`, `getBestActiveStreakAcrossNotebooksInRange`,
  `getOverallNotebookCompletionInRange`, `getBiggestClimber`) and a
  category-data parity check against `js/config/recognitionCategories.js`
  itself.
- `tests/functions/getRecognitionForLearnerEndpoint.test.js` —
  **17/17**, emulator-backed (Firestore + Auth). Auth/request-validation,
  identity-scoping/anti-oracle proofs (mirroring the sibling endpoints'
  own battery), a dedicated period-filtering proof (`all_time` correctly
  omits Biggest Climber), a dedicated proof that two different callers
  bound to different students see the *same* shared leaderboard but a
  different `viewerStudentId`, a dedicated proof that Team Champion's
  leaderboard includes "Ungrouped" (unlike Team Standings), a dedicated
  proof that Notebook Champion/Longest Streak reflect the legacy Register
  and not the Checkpoint system, and an empty-classroom proof that
  nobody is crowned Star Performer with zero stars.
- Full regression (`firebase emulators:exec --only firestore,auth
  --project demo-classmate-bridge-test-endpoint "node --test
  tests/**/*.test.js"` across both `tests/functions/` and the repo's
  other suites) — see this slice's own commit message for the exact,
  real, observed totals; any pre-existing failures found were
  root-caused to files this slice never touched.

## Known, deliberate scope limitations

1. **No Learning Hub-side client/UI built in this slice** — ClassMate-side
   endpoint only, matching how the Standings/Timeline endpoints were
   each built in their own worktree first, consumed by Learning Hub in a
   separate, later slice.
2. **No classroom-side deploy.** Nothing in this slice is deployed —
   a separate, explicit human decision, same as every prior slice.
3. **No `anchorDateKey` parameter exposed over the wire** — the endpoint
   always uses "today." The real `getLeaderboard()`/`getRecognitionWinners()`
   support browsing an older week/month (`services/weeklyReportService.js`'s
   own use case) — that's a real, separate feature (historical Weekly
   Reports) this slice doesn't attempt to bridge.
4. **First active classroom only**, same documented cut as every prior
   slice — no classroom chooser yet.

## What is explicitly NOT in this slice

A Learning Hub-side consumer (client/UI/screen) for this endpoint;
historical (non-"today") Weekly Reports; any change to
`js/services/studentProgressService.js`, `js/config/recognitionCategories.js`,
or any other real ClassMate source file (read-only investigation, zero
production-code changes); any change to Firestore security rules; any
work on the separately-tracked classroom-read `|| true` security
remediation.

## Deploy status

**Nothing in this slice is deployed.** Deployment of any of the backend
pieces is a separate, explicit human decision outside this session's
authority.
