# Assignments for Learner — WORK-0046 Student Profile foundation (Priority 3)

**Status:** Implemented in an isolated worktree/branch
(`feature/achievement-engine-and-assignments`), tested against the
local Firestore + Auth emulators and pure-Node parity tests. **Not
committed to `main`, not pushed, not merged, not deployed.**

## What this is

The second of two prerequisite data sources for the authorised
"Complete Student Profile" phase of WORK-0046. Confirmed, via fresh
investigation (not assumed from the prior parity audit), that
student-facing Assignments **are now real** in ClassMate — correcting
the original 34-capability audit's "no student consumer exists,
either side" finding, which is **now stale**.
`js/services/studentPortalDataService.js`'s
`getAssignmentProgressForCurrentStudent()` (called by
`js/ui/student-portal/views/StudentProfileView.js`'s own "Assignments"
section) reuses the exact same `js/services/assignmentService.js` /
`js/services/assignmentCheckpointService.js` functions the
teacher-facing Assignments view already uses — the same summary
shape, never recalculated independently for the student view.

## Investigation findings — what "Assignments" actually means here, confirmed from real source

- An Assignment is a per-category worksheet/activity
  (`title`/`description`/`givenDate`/`dueDate`/`conceptIds`/
  `resourceUrl`), embedded directly on `classroom.assignments[]` — not
  a separate collection, same "classroom document owns everything"
  shape every other embedded ClassMate model uses.
- Each student's own record on an Assignment carries **three
  genuinely independent axes**, confirmed directly in
  `assignmentService.js`'s own header/function comments — none
  invented, none collapsed into one another:
  1. **Per-aspect ratings** (`not_yet`/`developing`/`met`, against a
     category's own current aspect list), rolled up into an overall
     cell status: `not_started` / `in_progress` / `needs_attention` /
     `complete`.
  2. **A separate Done/Not Done/Not Recorded `completionStatus`
     flag** — on ClassMate's own side this drives an automatic
     Completion Star via `services/recognitionService.js`. This
     endpoint only ever **reads** this flag; nothing here can trigger
     a star.
  3. **AssignmentCheckpoint submission/review progress** — a
     separate sub-structure (`classroom.assignmentCheckpoints[]`,
     filtered by `assignmentId`), same submitted/reviewed shape as
     Notebook Checkpoints, tracked independently of axes 1 and 2.
- **"Historical" records, precisely:** there is no separate
  historical store or flag. A `StudentAssignmentRecord` simply
  persists once any of the three axes above has ever been touched —
  whether the assignment is still open or long past its due date.
  `getAssignmentsForStudent()` already returns every Assignment a
  student has **any** record on at all, most-recently-updated first —
  this already includes everything "historical" in this data model.
  **No second, separate historical endpoint was built** — doing so
  would have been exactly the kind of duplicate engine this migration
  must not create, for data that already has one true read path.

## Current architecture

```
Learning Hub (future slice, not built here)
  -> (future) functions/src/getAssignments.js
  -> ClassMate Cloud Function: getAssignmentsForLearner
     (functions/src/getAssignmentsForLearnerEndpoint.js)
     -> functions/src/assignmentsProjection.js (NEW, verbatim duplicate
        of js/services/assignmentService.js's + assignmentCheckpointService.js's
        own read-only helpers)
```

## Request/response contract

```
POST .../getAssignmentsForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string" }

-> { ok: true,
     summary: { inProgressCount, needsAttentionCount, completeCount },
     assignments: [
       { assignmentId, title, description, givenDate, dueDate, code,
         categoryId, categoryName, status, completionStatus, ratings,
         teacherNote, updatedAt,
         checkpointProgress: { totalCount, submittedCount, completeCount } },
       ...
     ] }
-> { ok: false, error: <code> }  (uniform anti-oracle failure)
```

`assignments` is already sorted most-recently-updated first (matching
the real service's own ordering) and already excludes any Assignment
this student has no record on at all — nothing further is re-sorted
or re-filtered at the endpoint layer.

## Security posture

Identical trust model to every prior endpoint: caller ID-token
verification, local ownership + ACTIVE-membership short-circuit,
`studentId` resolved exclusively from the caller's own ACTIVE
`learnerClassroomRelationships` record, strict request-field
allowlist, anti-oracle failure collapsing, explicit field-by-field
response construction.

Like `getAchievementEngineForLearner` (and unlike Recognition/
Standings), this is inherently private per-student data with no
classroom-wide-leaderboard precedent — the query is always scoped to
exactly one server-resolved `studentId`'s own records, by
construction. A dedicated test proves a second seeded student's data
never appears in the response.

## Testing

- `tests/functions/assignmentsProjection.test.js` — **7/7**, pure
  Node, no emulator. Parity-tested directly against the real
  `assignmentService.js`/`assignmentCheckpointService.js` (cell-status
  derivation, completion-status sparse default, checkpoint progress
  counts including the zero-checkpoints case, the historical/past-due
  inclusion behaviour, empty-summary honesty for a student with no
  records at all).
- `tests/functions/getAssignmentsForLearnerEndpoint.test.js` —
  **8/8**, emulator-backed (Firestore + Auth). Auth/request
  validation, identity-scoping/anti-oracle proofs (including an
  explicit cross-student leak check), response-shape validation.
- Full repository regression: **2586/2612**, 26 pre-existing failures
  (identical set measured at baseline before this slice's own code
  existed — deviceSignIn, firestoreIndexes, assessmentService,
  assessmentTimetableLinkService, notebookReviewService,
  workspaceService, programmeSessionView, workRequestReviewRollback),
  zero new failures.

## Known, deliberate scope limitations

1. **No Learning Hub-side client/UI built in this slice.**
2. **No classroom-side deploy.**
3. **First active classroom only.**
4. **No write path of any kind** — ratings, teacher notes, completion
   status, and checkpoint submission/review all remain exclusively
   ClassMate-side, teacher-entered. This endpoint cannot be used to
   infer or construct a student self-submission feature; none exists
   in the real product today.

## What is explicitly NOT in this slice

Any write path (`setRating`/`setTeacherNote`/`setCompletionStatus`/
checkpoint submission); a separate "historical assignments" endpoint
(deliberately not built — see investigation findings above for why);
a Learning Hub-side consumer; any change to Firestore security rules;
any work on the separately-tracked classroom-read `|| true` security
remediation.

## Deploy status

**Nothing in this slice is deployed.** Deployment of any of the
backend pieces is a separate, explicit human decision outside this
session's authority.
