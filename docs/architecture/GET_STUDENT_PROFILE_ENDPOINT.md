# Student Profile for Learner — WORK-0046 Priority 1 (Student Profile)

**Status:** Implemented in an isolated worktree/branch
(`feature/student-profile-endpoint`, off
`feature/achievement-engine-and-assignments` @ `0fa67e1`, off
`feature/learning-hub-recognition-wall-endpoint` + `feature/learning-hub-achievements-endpoint`
merged, off `origin/main` @ `52a4d94`), tested against the local
Firestore + Auth emulators and pure-Node parity tests. **Not committed
to `main`, not pushed, not merged, not deployed.**

## What this is

The ClassMate-side aggregation endpoint behind Learning Hub's complete
Student Profile (WORK-0046 Priority 1). Confirmed directly against
`js/ui/student-portal/views/StudentProfileView.js` and
`js/services/studentPortalDataService.js`'s own `getCurrentStudentProfile()`/
`getAchievementBadgesForCurrentStudent()`/`getAssignmentProgressForCurrentStudent()`/
`getNotebookStatusForCurrentStudent()` — the exact four reads that real
view already does in one `Promise.all()`. This endpoint computes
**nothing of its own** beyond a handful of small, verbatim-duplicated
pure functions (bucket pass-through, 6-stat summary, weekly points
graph) — every other section reuses an **already-built** projection
file directly:

| Section | Reuses |
|---|---|
| Achievements | `achievementEngineProjection.js`'s `summarizeStudentBadges()` — the SAME function `getAchievementEngineForLearnerEndpoint.js` calls. **Leveled Achievement Engine badges only** — matches `StudentProfileView.js`'s own Achievements section exactly; the legacy `student.badges[]` free-text system is never rendered as cards here either, only as the "Badges Earned" stat count. |
| Notebooks | `notebookStatusProjection.js`'s `getNotebookStatusForStudent()` — the SAME function `getNotebookObligationsForLearnerEndpoint.js` calls. |
| Assignments | `assignmentsProjection.js`'s `getStudentAssignmentSummary()`/`getAssignmentsForStudent()`/`getStudentCheckpointProgress()`/`getCompletionStatus()` — the SAME functions `getAssignmentsForLearnerEndpoint.js` calls. |
| Recent Recognition | `studentTimelineProjection.js`'s `getEventsForStudent()`, sliced to 3. **Confirmed from real source this is NOT Recognition Wall category data** — "Recent Recognition" on Profile is the student's own recent event feed (the same source `getStudentTimelineForLearnerEndpoint.js` reads), just a shorter list. This corrects an assumption in the planning audit that the section meant Recognition Wall winners — it does not. |

## New computation (genuinely not available from any existing endpoint)

`functions/src/studentProfileProjection.js` — verbatim duplicates of:
- `js/services/timelineService.js`'s `getTotalPositivePoints()`/`getTotalNegativePoints()`/`getNetPoints()` (all-time, operate on the student record directly, never `student.score`).
- `js/services/studentProgressService.js`'s `getBestActiveStreakAcrossNotebooks()` (the **current**, non-range-scoped streak — distinct from `recognitionProjection.js`'s own range-scoped variant, which answers a different question) and `getWeeklyNetPoints()` (the Mon–Fri bar-chart source).
- `js/services/teamStatisticsService.js`'s current-month, student-level leaderboard-with-movement computation (`getCurrentMonthPeriod()` + `MOVEMENT_BASELINES.sincePeriodStart` + `attachMovement()`), used only to derive `biggestClimb` exactly as `getCurrentStudentProfile()` does — **not** the same computation `standingsProjection.js` already has (that one is team-scoped and live-since-reset, a different metric).

`bucket` is a raw field pass-through (`student.bucket`) — ClassMate's `config/bucketConfig.js` label/color mapping is a pure display concern, not duplicated here; Learning Hub's own UI owns how it's rendered.

## Architecture decision: one aggregating endpoint, not separate reads

Considered returning only the genuinely-new fields and leaving Learning
Hub's Profile screen to separately call the already-built Achievements/
Assignments/Notebook/Timeline endpoints itself. **Rejected**:
`StudentProfileView.js`'s own real behavior already treats all of this
as one cohesive screen (its own `Promise.all` fetches all four pieces
together for one render), and Learning Hub's Profile screen would
otherwise need to orchestrate 4+ separate round trips through 4+
separate Learning-Hub-side proxies just to paint one screen. **Built**:
one `getStudentProfileForLearner` endpoint. This is additive — the
narrower, already-shipped endpoints (My Notebook, My Achievements, My
Standings/Timeline/Recognition) are untouched and remain independently
useful for the screens that only need one piece.

## Current architecture

```
Learning Hub (future slice, not built here)
  -> Learning Hub Cloud Function: getStudentProfile (not built here)
     -> ClassMate Cloud Function: getStudentProfileForLearner
        (functions/src/getStudentProfileForLearnerEndpoint.js)
        -> functions/src/studentProfileProjection.js (NEW — bucket/6-stat/weekly-graph/biggestClimb)
        -> functions/src/achievementEngineProjection.js (REUSED, unmodified)
        -> functions/src/notebookStatusProjection.js (REUSED, unmodified)
        -> functions/src/assignmentsProjection.js (REUSED, unmodified)
        -> functions/src/studentTimelineProjection.js (REUSED, unmodified)
        -> functions/src/recognitionProjection.js's getStarsInRange (REUSED, unmodified)
```

## Request/response contract

```
POST .../getStudentProfileForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string" }

-> { ok: true,
     profile: {
       name, classroomName, groupName, bucket,
       netScore, totalStars, negativePoints, badgeCount,
       currentStreak, biggestClimb, weeklyNetPoints: [{dayLabel, value}, ...]
     },
     achievementBadges: [{ family, recognitionType, title, theme, level }, ...],
     notebookStatus: { summary: {...}, items: {...} },
     assignments: { summary: {...}, entries: [{assignmentId, title, dueDate, givenDate, categoryName, status, completionStatus, checkpointProgress}, ...] },
     recentEvents: [{ id, type, title, message, createdAt }, ...]  // newest-first, capped at 3
   }
-> { ok: false, error: <code> }  (uniform anti-oracle failure, every rejection reason collapses to this)
```

## Security posture

Identical trust model to every prior endpoint: caller ID-token
verification, `learnerProfileId` ownership binding, `studentId`
resolved exclusively from the caller's own ACTIVE
`learnerClassroomRelationships` record (never accepted as input), roster
membership confirmed, strict request-field allowlist (`studentId`
injection rejected outright), anti-oracle failure collapsing, explicit
field-by-field response construction (never a spread). Achievement
events are read from the `achievementEvents` subcollection and
server-side filtered to this student's own — proven by a dedicated test
that no other student's events, assignment records, or event-feed
entries ever appear in the response, even though they live in the same
classroom document/subcollection.

## Testing

- `tests/functions/studentProfileProjection.test.js` — **6/6**, pure
  Node, no emulator. Parity-tested directly against the real
  `js/services/timelineService.js`, `js/services/studentProgressService.js`,
  and `js/services/teamStatisticsService.js` functions (not hand-written
  "expected" fixtures).
- `tests/functions/getStudentProfileForLearnerEndpoint.test.js` —
  **7/7**, emulator-backed (Firestore + Auth). Auth rejection,
  ownership rejection, strict-allowlist rejection, a full success case
  confirming every section's real values, a cross-student security
  proof, a second-student identity-scoping proof, and an empty-data
  honesty proof.
- Full regression suite re-run after both parts — see this slice's own
  commit message for the exact, real, observed totals.

## Known, deliberate scope limitations

1. **No Learning Hub-side client/UI built in this task** — ClassMate-side endpoint only, matching how every prior endpoint was built in its own worktree first, consumed by Learning Hub in a separate, later slice.
2. **No classroom-side deploy.** Nothing in this slice is deployed — a separate, explicit human decision, same as every prior slice.
3. **First active classroom only**, same documented cut as every prior slice — no classroom chooser yet.
4. **Avatar, "Manage Students," and "Customize Avatar" are not part of this endpoint** — those are device-local, Learning-Hub-side-only concerns per `StudentProfileView.js`'s own header comment (avatar config lives in `localStorage`, never Firestore); nothing server-side to reuse there.

## What is explicitly NOT in this slice

A Learning Hub-side consumer (client/UI/screen) for this endpoint; any
change to `js/services/studentPortalDataService.js`, `js/ui/student-portal/views/StudentProfileView.js`,
or any other real ClassMate source file (read-only investigation, zero
production-code changes); any change to Firestore security rules; any
work on the separately-tracked classroom-read `|| true` security
remediation.

## Deploy status

**Nothing in this slice is deployed.** Deployment of any of the backend
pieces is a separate, explicit human decision outside this session's
authority.
