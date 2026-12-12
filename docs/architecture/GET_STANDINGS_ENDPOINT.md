# Learning Hub Recognition Bridge — Standings for Learner

**Status:** Implemented in an isolated worktree/branch (`feature/learning-hub-recognition-standings-endpoint`, off `classroom-tracker` `origin/main` @ `52a4d94`), tested against the local Firestore + Auth emulators and pure-Node unit tests. **Not committed to `main`, not pushed, not deployed.**

## What this is

Part of WORK-0046's remaining scope — standings, recognition, and timeline — identified during the 2026-12-12 migration reassessment as not yet exposed cross-project. This covers **Team / Scoreboard Standings** specifically: a signed-in learner with an ACTIVE classroom connection can see their classroom's LIVE team standings (the current scoring period, since the last scoreboard reset) and their own live standing within their own team.

This endpoint computes nothing of its own. Every number is produced by `standingsProjection.js`, a deploy-boundary duplicate of the real, already-live `js/services/teamStatisticsService.js`/`js/services/timelineService.js` functions that already power ClassMate's own shared `TeamStandingsBoard.js` component ("one component, two consumers" — teacher dashboard and student portal) — never a second, competing scoring engine.

## Current architecture

```
Learning Hub backend (future consumer — not built in this slice)
  -> ClassMate Cloud Function: getStandingsForLearner
     (functions/src/getStandingsForLearnerEndpoint.js)
     -> functions/src/standingsProjection.js (deploy-boundary duplicate)
        -> mirrors js/services/teamStatisticsService.js's
           getLiveTeamStandingsWithMovement()/getLiveStudentStandings()
           and js/services/timelineService.js's
           getNetPointsInCurrentPeriod(), verbatim
```

## Request/response contract

```
POST .../getStandingsForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string" }

-> { ok: true, standings: {
       teams: [ { teamId, teamName, score, rank, previousRank, movement, movementAmount }, ... ],
       student: { studentId, studentName, score, rank, teamId, teamName, isUngroupedTeam }
     } }
-> { ok: false, error: <code> }  (uniform anti-oracle failure, every rejection reason collapses to this)
```

`studentId` is never an accepted input — resolved exclusively from the caller's own ACTIVE `learnerClassroomRelationships` record, matching `getAchievementsForLearnerEndpoint.js`'s/`getNotebookObligationsForLearnerEndpoint.js`'s established convention exactly.

## What's exposed, and why — reasoned, not asserted

- **`teams` includes every real team's own name, score, rank, and movement** — including every OTHER team's name and score. This is deliberate: the Student Mode capability audit confirms the live "Team / Scoreboard Standings" bottom-nav tab already shows this exact team-level leaderboard to every student, in every classroom, today — it is classroom-wide-visible by original product design, not per-student private data. Mirroring it cross-project at the identical trust level a signed-in classroom member already has in ClassMate itself does not weaken anything, the same reasoning `getClassroomRosterForLearnerEndpoint.js`'s own header comment already applies to roster names.
- **`student` is always exactly one row: the caller's own** — even though `standingsProjection.js`'s `getLiveStudentStandings()` can compute a full per-team roster (every teammate's own name + score), this endpoint deliberately never returns anyone else's row. The Student Mode capability audit is explicit that ClassMate's own live Team Detail screen is "deliberately minimal today... Milestone 2 scope — navigation works, not full roster/stat exploration" — i.e. ClassMate itself does not yet show a student their teammates' individual scores. Returning that here would expose MORE than the live product currently does, which the "render-only projection of what already exists" principle forbids. This is the one place this endpoint's exposure is narrower than what the underlying pure function can compute.
- **`Ungrouped`** is excluded from the `teams` leaderboard (matching `getRealTeams()`'s own established exclusion), but a student who is themselves in `Ungrouped` still gets their own `student` row, flagged via `isUngroupedTeam: true`, rather than a confusing failure.

## Security posture

Identical pattern to `getAchievementsForLearnerEndpoint.js`: caller ID-token verification, local ownership + active-membership short-circuit, strict request-field allowlist (`studentId` injection rejected outright), anti-oracle failure collapsing, explicit field-by-field response construction (never a spread). A dedicated test (`SECURITY PROOF: no individual teammate score/name ever appears...`) proves no teammate's own identity/score ever appears in the response, beyond the intentionally-shared team-level leaderboard.

## Testing

- `tests/functions/standingsProjection.test.js` — 7/7, pure Node, no emulator. Proves `standingsProjection.js` stays byte-for-byte behaviorally identical to the real `js/services/teamStatisticsService.js`/`timelineService.js` it was duplicated from.
- `tests/functions/getStandingsForLearnerEndpoint.test.js` — 12/12, emulator-backed (Firestore + Auth), mirrors `getAchievementsForLearnerEndpoint.test.js`'s own structure.
- Full existing regression suite re-run clean — see this slice's own implementation report for exact counts (191 test files total across the repo).

## Known, deliberate scope limitations

1. **LIVE (current scoring period) standings only.** The "This Week / This Month / All Time" period-scoped Team/Class leaderboards (`getTeamStandings`/`getClassLeaderboard`/`*WithMovement` in `js/services/teamStatisticsService.js`) are explicitly **not** duplicated in this slice. Those functions are self-contained and would port cleanly on their own, but were judged out of scope for this pass to keep the diff reviewable — a natural, small follow-up.
2. **The five Recognition Wall categories (Star Performer, Longest Learning Streak, Notebook Champion, Biggest Climber, Team Champion) are deliberately NOT built in this slice.** `js/services/studentProgressService.js`'s `getLeaderboard()`/`getRecognitionWinners()` stack has ~15 interdependent pure functions (date-range resolution, per-notebook streak scanning across every subject/notebook type, biggest-climber baseline comparison) plus `config/recognitionCategories.js`'s own category data. Safely porting all of it across the same Cloud Functions packaging boundary, with a parity test proving every one of the 5 categories at all 3 periods matches the real implementation, is real, separate, larger work — explicitly flagged here as the next dependency rather than attempted under this slice's own time-box or silently approximated.
3. **No classroom-side deploy.** This endpoint is not deployed to production — a separate, explicit human decision, same as every prior slice.
4. **No Learning Hub-side consumer built in this slice.** This is the ClassMate-side endpoint only, matching exactly how Slice 2's ClassMate-side achievements endpoint was built in its own separate worktree before a Learning Hub-side client/UI consumed it.

## What is explicitly NOT in this slice

The five Recognition Wall categories, period-scoped (Week/Month/All-Time) team/class leaderboards, Weekly Reports, and the Winning Team Member achievement engine (`js/services/achievementEngine.js` — confirmed teacher-only with zero student-facing surface in the existing capability audit, and not reconsidered here since no new evidence suggests otherwise).

## Deploy status

**Nothing in this slice is deployed.** Deployment of any of the backend pieces is a separate, explicit human decision outside this session's authority.
