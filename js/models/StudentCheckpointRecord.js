/**
 * models/StudentCheckpointRecord.js
 *
 * One student's own activity on one Checkpoint (see that model) —
 * created ONLY when something genuinely happens for that specific
 * student/checkpoint pair (a submission, a review, a note), never
 * upfront for every student the moment a checkpoint is created. This
 * is the sparse convention Checkpoint.js's own header comment
 * describes, applied concretely here — mirrors models/Goal.js's own
 * "no row until something is actually entered" pattern.
 *
 * `submissionStatus` — 'not_submitted' | 'submitted' | 'absent_awaiting_submission'.
 * `reviewStatus` — 'not_reviewed' | 'complete' | 'incomplete'.
 *
 * ABSENCE (2026-11-29 addition) — 'absent_awaiting_submission' marks a
 * student who was absent when this checkpoint was due. It is a THIRD,
 * independent value of `submissionStatus` (never a flag layered on top
 * of 'not_submitted') because it must never be classified, displayed,
 * or counted as a failure to submit (see
 * services/checkpointService.js's own getCheckpointSummary() and
 * services/notebookStatusService.js's own classifyCheckpoint()).
 *
 * `absenceDate` — the LAST school day the student was absent for this
 * checkpoint (never the first day of a multi-day absence — see
 * checkpointService.js's own computeRevisedDueDate() header comment for
 * exactly why that distinction matters, and
 * ui/views/NotebookCheckpointsView.js's "Last day absent" field label/
 * helper text, which exists specifically to steer a teacher toward
 * entering the right one). Like `submittedDate`/`reviewedDate` below, a
 * directly-correctable scalar fact, not derived from `history`. Left in
 * place (never nulled) once set, even after the record later resolves
 * to 'submitted' or 'not_submitted' — a historical fact about this
 * checkpoint, and the reason isLate() (see checkpointService.js) treats
 * any record that was ever marked absent as never late, regardless of
 * how long submission ultimately took.
 *
 * `revisedDueDate` (2026-12-02 correction — this comment previously,
 * incorrectly, said this field stays `null` pending a future attendance
 * integration; that was already stale the moment the computation below
 * shipped) — this student's own individual revised deadline, computed
 * and stored by checkpointService.js's own markAbsent() every time it
 * is called, via computeRevisedDueDate() (schoolCalendarService's
 * getNextWorkingDate() from the day after `absenceDate`, so weekends
 * and holidays are genuinely skipped). ClassMate still has no general
 * per-student daily attendance feed to auto-detect "the student's first
 * day back" — that remains a real product decision, not an oversight —
 * so this is always derived from whichever `absenceDate` the teacher
 * entered, never from an independent attendance signal. Deliberately
 * NOT read by isLate() — see that function's own comment for why an
 * eventual on-return submission is never retroactively penalized
 * against it; it is instead the explicit, enforceable signal
 * isRevisedDeadlinePassed() reads while the obligation is STILL open.
 *
 * `history` — append-only audit trail, mirroring
 * services/workRequestService.js's own established
 * `entry.history.push({status, date})` convention (the only existing
 * audit-trail precedent in this codebase), extended with
 * `previousStatus`/`newStatus`/`changedBy`/the due dates in effect at
 * the time. An entry is appended for every genuine submission-status
 * transition AND (2026-12-02 correction) for every genuine correction to
 * `absenceDate`/`revisedDueDate` even when `submissionStatus` itself
 * stays 'absent_awaiting_submission' (a teacher moving the known
 * last-absent-day forward, or correcting it, changes what the
 * obligation actually requires, and must be just as auditable — see
 * checkpointService.js's own markAbsent() comment) — each such entry
 * also carries `previousAbsenceDate`/`absenceDate` and
 * `previousRevisedDueDate`/`revisedDueDate` alongside
 * `previousStatus`/`newStatus`. Never rewritten or trimmed — a
 * correction (e.g. Absent -> Not Submitted, or Absent with one date ->
 * Absent with a later date) appends a new entry; it never edits or
 * removes the entry that recorded the original fact. An identical
 * re-save (nothing actually changed) appends nothing at all.
 *
 * These are genuinely two independent dimensions, per explicit
 * product decision — but NOT every combination is valid. Exactly
 * four real workflow states exist:
 *   not_submitted + not_reviewed   (the default, and the only valid
 *                                   state while nothing has happened)
 *   submitted     + not_reviewed
 *   submitted     + complete
 *   submitted     + incomplete
 *
 * `not_submitted + complete` and `not_submitted + incomplete` are
 * explicitly disallowed — reviewing is something that happens to a
 * submission; a teacher can attach a note to a student who hasn't
 * submitted anything yet (see `teacherNote` below), but that is not
 * the same act as reviewing their work, and must never be represented
 * as one. This restriction is enforced by services/checkpointService.js's
 * own setReview() — see that function's own comment for the exact
 * check — never by this model, matching this app's own established
 * "model defines shape, service enforces the state machine" split
 * (see models/WorkRequest.js's own "only one open request" comment
 * for the same division of responsibility elsewhere in this app).
 *
 * `submittedDate`/`reviewedDate` are independently, directly
 * editable facts, not derived from `history` or any append-only log
 * — a genuine, deliberate difference from WorkRequestEntry.js's own
 * `updatedAt`, which gets silently overwritten by every later
 * transition and can't serve as a stable, correctable "date
 * submitted." A teacher must be able to correct either date later
 * without that correction being misread as a new event.
 *
 * "Late" is never stored on this record at all — always derived by
 * comparing `submittedDate` against the parent Checkpoint's own
 * `dueDate` at read time (see checkpointService.js's isLate()).
 *
 * `teacherNote` is optional and independent of both status
 * dimensions — a teacher may leave a note on a student who has not
 * submitted anything at all.
 *
 * `badgeAwards` — this submission's own audit trail for Notebook
 * Tracker Organization / Punctuation Champion badges ONLY (see
 * services/notebookBadgeAwardService.js). Sparse, append-only,
 * SUBMISSION-scoped: one entry per award actually granted for THIS
 * checkpoint/student pair, never a classroom- or student-wide log
 * (that's services/notebookBadgeService.js's own aggregate count, which
 * this feeds). Each entry:
 *   { id, badgeTypeId, source, awardedBy, awardedAt,
 *     revoked, revokedBy, revokedAt, revokedReason }
 * `source` is always 'manual' here (awarded by a teacher right after
 * marking this review Complete) — Readiness Champion is NOT tracked in
 * this field (notebook-level redesign, 2026-11-06): it lives entirely
 * on the STUDENT's own append-only `history` ledger instead (see
 * services/notebookReadinessChampionService.js's own header comment for
 * why one checkpoint's own record is the wrong place to track a
 * notebook-wide fact), with its own `source` values ('automatic' |
 * 'override' | 'retroactive_backfill') on THAT ledger, not this one.
 * Entries here are never deleted — a revocation sets `revoked: true`
 * plus `revokedBy`/`revokedAt`/`revokedReason` in place, preserving the
 * fact an award once existed, exactly like `submittedDate`/
 * `reviewedDate` above are corrected in place rather than replaced by a
 * new record. `revokedReason` is 'teacher_revoked' (an explicit Revoke
 * action) — Organization/Punctuation Champion are never auto-revoked by
 * withdrawal (see notebookBadgeAwardService.js's own header comment);
 * null while an entry is still active. Never more than one ACTIVE (non-
 * revoked) entry per badgeTypeId on one record — that is the
 * duplicate-prevention invariant notebookBadgeAwardService.js enforces
 * before ever pushing a new entry here, including across a withdraw/
 * resubmit cycle (checkpointService.js reuses this SAME record rather
 * than creating a new one per submission attempt — see that service's
 * own header comment, and notebookBadgeAwardService.js's own
 * "SUBMISSION ATTEMPT IDENTITY" comment, for why that still keeps this
 * invariant correct with no separate attempt-id needed).
 */

import { generateId } from '../utils/idGenerator.js';
import { getCurrentIsoDate } from '../utils/dateHelpers.js';

export function createStudentCheckpointRecord({
  id,
  studentId,
  submissionStatus = 'not_submitted',
  submittedDate = null,
  reviewStatus = 'not_reviewed',
  reviewedDate = null,
  teacherNote = '',
  badgeAwards = [],
  absenceDate = null,
  revisedDueDate = null,
  history = [],
  updatedAt,
} = {}) {
  return {
    id: id || generateId(),
    studentId,
    submissionStatus,
    submittedDate,
    reviewStatus,
    reviewedDate,
    teacherNote,
    badgeAwards,
    absenceDate,
    revisedDueDate,
    history,
    updatedAt: updatedAt || getCurrentIsoDate(),
  };
}
