# Learning Hub Recognition Bridge — Student Timeline for Learner

**Status:** Implemented in an isolated worktree/branch (`feature/learning-hub-recognition-standings-endpoint`, off `classroom-tracker` `origin/main` @ `52a4d94`), tested against the local Firestore + Auth emulators and pure-Node unit tests. **Not committed to `main`, not pushed, not deployed.**

## What this is

Part of WORK-0046's remaining scope — standings, recognition, and timeline. This covers **Student Timeline** ("Your Updates" on `StudentJourneyView.js`): a signed-in learner with an ACTIVE classroom connection can read their own event feed (star/badge awards, published assessments, shared lesson feedback, teacher feed posts) exactly as ClassMate's own Student Home screen already shows it to them.

## Current architecture

```
Learning Hub backend (future consumer — not built in this slice)
  -> ClassMate Cloud Function: getStudentTimelineForLearner
     (functions/src/getStudentTimelineForLearnerEndpoint.js)
     -> functions/src/studentTimelineProjection.js (deploy-boundary duplicate)
        -> mirrors js/services/studentEventService.js's
           getEventsForStudent(), verbatim
```

## Request/response contract

```
POST .../getStudentTimelineForLearner
Authorization: Bearer <Learning Hub ID token>
{ "learnerProfileId": "string", "classroomId": "string" }

-> { ok: true, events: [ { id, type, category, title, message, createdAt }, ... ] }
-> { ok: false, error: <code> }  (uniform anti-oracle failure, every rejection reason collapses to this)
```

Events are returned newest-first, capped at the 50 most recent (`MAX_EVENTS_RETURNED`) — a defensive bound on response size, not a product decision; the real `getEventsForStudent()` has no such cap and none was reported as needed by any live caller.

`studentId` is never an accepted input — resolved exclusively from the caller's own ACTIVE `learnerClassroomRelationships` record, matching every sibling endpoint's established convention.

## What's exposed, and why

- `classroom.studentEvents` entries are **per-student by construction** (`models/StudentEvent.js`'s own `studentId` field) — the duplicated `getEventsForStudent()` filters to exactly the resolved `studentId` before anything leaves this endpoint, so no other student's event is ever at risk of leaking, proven by a dedicated security test.
- **Only `self`-viewer copy is returned** (title/message exactly as stored) — the only viewer context this endpoint can ever produce, since a learner can only ever request their own timeline (there is no path to request someone else's). The real `studentEventService.js`'s `teacher`/`peer` neutral-copy tables are deliberately not duplicated — unused logic, not a packaging need.
- **`payload` is omitted** (each event's own internal structured data, e.g. `{ badgeName }`) — nothing in this endpoint's intended consumer (a simple timeline list) reads a type-aware payload yet; omitting it is the smaller, safer surface. **`readAt`/`classroomId`/`studentId` are also omitted** as redundant internal bookkeeping. A future consumer that needs type-aware deep-linking (e.g. "tap to open the published assessment") would need `payload` added back deliberately, not by accident.

## Security posture

Identical pattern to every sibling endpoint: caller ID-token verification, local ownership + active-membership short-circuit, strict request-field allowlist (`studentId` injection rejected outright), anti-oracle failure collapsing, explicit field-by-field response construction (never a spread). A dedicated test proves a different student's event never appears, even though both live in the same `studentEvents` array on the same classroom document.

## Testing

- `tests/functions/studentTimelineProjection.test.js` — 3/3, pure Node, no emulator. Proves the duplicate stays identical to the real `js/services/studentEventService.js`.
- `tests/functions/getStudentTimelineForLearnerEndpoint.test.js` — 8/8, emulator-backed (Firestore + Auth).
- Full existing regression suite re-run clean — see this slice's own implementation report for exact counts.

## Known, deliberate scope limitations

1. **No "mark as read" support.** This is a read-only timeline snapshot; ClassMate's own notification-bell read-state mechanism (`studentEventReadState`) is a separate, per-device Firestore write path this endpoint does not touch or need to.
2. **No classroom-side deploy**, same as every prior slice.
3. **No Learning Hub-side consumer built in this slice** — ClassMate-side endpoint only.

## What is explicitly NOT in this slice

Marking events read, any `payload`-driven deep link (e.g. tapping an event to open its underlying assessment/concept-feedback flow), and anything beyond the flat, already-existing `studentEvents` array (no new event types, no new publishers).

## Deploy status

**Nothing in this slice is deployed.** Deployment of any of the backend pieces is a separate, explicit human decision outside this session's authority.
