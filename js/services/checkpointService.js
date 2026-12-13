/**
 * services/checkpointService.js
 *
 * Sibling to workRequestService.js, not a caller of it or an
 * extension of it — see models/Checkpoint.js's own header comment
 * for exactly why WorkRequest itself couldn't be reused (its "one
 * open request at a time" constraint is fundamentally incompatible
 * with checkpoints coexisting permanently).
 *
 * `classroom.checkpoints` is a flat array, exactly mirroring
 * `classroom.workRequests`'s own shape — each checkpoint filtered by
 * `subjectId` + `notebookTypeId` to belong to the correct Notebook,
 * the same way WorkRequest already is. No new nesting pattern
 * introduced.
 *
 * Every mutating function here takes the actual Checkpoint object
 * (found via listCheckpointsForNotebook()/getCheckpointById() by the
 * caller) and mutates it in place, then the caller is responsible for
 * persisting the classroom — mirrors workRequestService.js's own
 * advanceStatus() convention exactly (mutate the passed-in object,
 * no return value, no persistence call inside the service itself).
 */

import { createCheckpoint } from '../models/Checkpoint.js';
import { createStudentCheckpointRecord } from '../models/StudentCheckpointRecord.js';
import * as notebookConfigService from './notebookConfigService.js';
import * as schoolCalendarService from './schoolCalendarService.js';
import { getCurrentIsoDate, getTodayDateKey, shiftDateKey } from '../utils/dateHelpers.js';
import { generateId } from '../utils/idGenerator.js';

/**
 * Single source of truth for one structural fact about this data model,
 * referenced by notebookReadinessChampionService.js's own
 * computeNotebookCompleteness() and by
 * notebookReadinessChampionAuditService.js's historical backfill audit:
 * deleteCheckpoint() below (and deleteAllCheckpointsForNotebook()) is a
 * hard, in-place array filter — no tombstone, no `deletedAt`, no entry
 * written anywhere else in this data model. A checkpoint that no longer
 * appears in `classroom.checkpoints` is therefore indistinguishable from
 * one that never existed, and nothing in this app can recover its
 * `dueDate`/records/award history once it's gone.
 *
 * This is a limitation of the entire historical record, not evidence
 * against any individual notebook, submission, or badge — per explicit
 * product decision, no audit may treat "this checkpoint can't be found"
 * as proof that a specific award is wrong (that would be inferring a
 * rule violation from an absence of data, not from evidence). Every
 * audit that surfaces this gap must disclose it exactly once, clearly,
 * and must classify individual records only from whatever surviving,
 * concrete evidence those records still carry.
 */
export const CHECKPOINT_DELETION_STRUCTURAL_LIMITATION =
  'Checkpoint deletion is undetectable in this data model: deleteCheckpoint() removes a ' +
  'checkpoint and every student record attached to it with no tombstone, no deletedAt flag, ' +
  'and no trace left anywhere else. A notebook\'s own "required checkpoints" list is always ' +
  'derived from whichever checkpoints currently survive — this audit cannot confirm whether ' +
  'any additional checkpoints once existed and were later deleted, which could mean a ' +
  'notebook reported complete here was not actually complete against its full original ' +
  'checkpoint list, or vice versa. This is a structural limitation of the entire historical ' +
  'audit, not evidence that any individual notebook, submission, or award below is ' +
  'incomplete, late, or otherwise suspect. Every result in this report is classified strictly ' +
  'from concrete, surviving evidence; this caveat applies uniformly to the whole audit and is ' +
  'not a finding about any one result in particular, and is never, on its own, grounds to ' +
  'revoke an existing award.';

export function listCheckpointsForNotebook(classroom, subjectId, notebookTypeId) {
  return (classroom.checkpoints || [])
    .filter((c) => c.subjectId === subjectId && c.notebookTypeId === notebookTypeId)
    .sort((a, b) => a.order - b.order);
}

export function getCheckpointById(classroom, checkpointId) {
  return (classroom.checkpoints || []).find((c) => c.id === checkpointId) || null;
}

/**
 * `order` defaults to one past the current highest order within this
 * exact Notebook, so a newly-created checkpoint lands at the end of
 * the existing list by default — a teacher can still freely
 * reorder afterward via reorderCheckpoints().
 */
export function createNewCheckpoint(classroom, { subjectId, notebookTypeId, title, description, givenDate, dueDate }) {
  if (!classroom.checkpoints) classroom.checkpoints = [];

  const existingInNotebook = listCheckpointsForNotebook(classroom, subjectId, notebookTypeId);
  const nextOrder = existingInNotebook.length > 0 ? Math.max(...existingInNotebook.map((c) => c.order)) + 1 : 0;

  const checkpoint = createCheckpoint({
    subjectId,
    notebookTypeId,
    title,
    description,
    givenDate,
    dueDate,
    order: nextOrder,
  });
  classroom.checkpoints.push(checkpoint);
  return checkpoint;
}

/** Metadata only — title/description/givenDate/dueDate. Never touches `records`, `order`, or `id`; use reorderCheckpoints() for ordering. */
export function updateCheckpoint(checkpoint, { title, description, givenDate, dueDate }) {
  if (title !== undefined) checkpoint.title = title;
  if (description !== undefined) checkpoint.description = description;
  if (givenDate !== undefined) checkpoint.givenDate = givenDate;
  if (dueDate !== undefined) checkpoint.dueDate = dueDate;
}

export function deleteCheckpoint(classroom, checkpointId) {
  if (!classroom.checkpoints) return;
  classroom.checkpoints = classroom.checkpoints.filter((c) => c.id !== checkpointId);
}

/**
 * Everything this Notebook's own checkpoints would lose if the Subject
 * or Notebook Type that owns them were deleted right now — the data a
 * caller (ui/views/SettingsView.js) needs to build an honest,
 * SPECIFIC confirmation message rather than the old generic "this
 * cannot be undone," which said nothing about checkpoints at all. Pure
 * read, no mutation.
 */
export function countCheckpointImpactForNotebook(classroom, subjectId, notebookTypeId) {
  const checkpoints = listCheckpointsForNotebook(classroom, subjectId, notebookTypeId);
  const recordCount = checkpoints.reduce((sum, c) => sum + (c.records || []).length, 0);
  return { checkpointCount: checkpoints.length, recordCount };
}

/**
 * Cascade-deletes every checkpoint belonging to one Notebook (Subject +
 * Notebook Type) — the safe-delete half of fixing "deleting a Subject/
 * Notebook Type silently orphans its checkpoints" (see
 * notebookConfigService.js's removeSubject()/removeNotebookType(),
 * which only ever strip the config entry and never touch
 * `classroom.checkpoints` at all). Must be called BEFORE that removal,
 * while subjectId/notebookTypeId can still resolve this Notebook's own
 * checkpoints. Reuses deleteCheckpoint() per checkpoint rather than a
 * bespoke bulk filter, so this stays exactly as safe as deleting one
 * checkpoint by hand, just applied to all of them.
 */
export function deleteAllCheckpointsForNotebook(classroom, subjectId, notebookTypeId) {
  listCheckpointsForNotebook(classroom, subjectId, notebookTypeId).forEach((checkpoint) => {
    deleteCheckpoint(classroom, checkpoint.id);
  });
}

/** Reassigns `order` for every checkpoint in one Notebook to match `orderedIds`'s own sequence — a checkpoint id present in this Notebook but omitted from `orderedIds` keeps its own existing order, rather than being silently dropped or reset. */
export function reorderCheckpoints(classroom, subjectId, notebookTypeId, orderedIds) {
  const checkpointsInNotebook = listCheckpointsForNotebook(classroom, subjectId, notebookTypeId);
  orderedIds.forEach((id, index) => {
    const checkpoint = checkpointsInNotebook.find((c) => c.id === id);
    if (checkpoint) checkpoint.order = index;
  });
}

/**
 * The one existing record for this student on this checkpoint, or
 * null — a MISSING record means exactly not_submitted + not_reviewed,
 * per explicit product decision (not to be confused with the
 * 'absent_awaiting_submission' submissionStatus value a real,
 * present record can hold — see models/StudentCheckpointRecord.js's
 * own comment). Never creates a record as a side effect of reading.
 */
export function getRecordForStudent(checkpoint, studentId) {
  return (checkpoint.records || []).find((r) => r.studentId === studentId) || null;
}

/**
 * Finds or lazily creates this student's own record — the ONE place
 * a StudentCheckpointRecord is ever created, called only from
 * setSubmission()/setReview()/setTeacherNote() below, each of which
 * represents a genuine, real action a teacher just took. Never called
 * merely to read a value; getRecordForStudent() (above) is what
 * read-only callers use, and correctly returns null rather than
 * fabricating a record for a student nothing has happened to yet.
 */
function findOrCreateRecord(checkpoint, studentId) {
  if (!checkpoint.records) checkpoint.records = [];
  let record = checkpoint.records.find((r) => r.studentId === studentId);
  if (!record) {
    record = createStudentCheckpointRecord({ studentId });
    checkpoint.records.push(record);
  }
  return record;
}

/**
 * Appends one audit-trail entry to a StudentCheckpointRecord — the
 * single place every submission-status transition in this file (via
 * setSubmission() or markAbsent() below) gets logged, mirroring
 * services/workRequestService.js's own established
 * `entry.history.push({status, date})` convention (the only existing
 * audit-trail precedent in this codebase) rather than inventing a new
 * one. Only ever called when something is genuinely changing — never
 * for a no-op re-save of the same status (setSubmission()'s own check)
 * or the same absenceDate/revisedDueDate (markAbsent()'s own check, see
 * that function's own comment). Append-only: a later correction adds a
 * new entry, never edits or removes an earlier one, so a correction can
 * never silently erase the record of an earlier mistake.
 *
 * `previousAbsenceDate`/`previousRevisedDueDate` (2026-11-29 addition)
 * — the absence-side counterpart to `previousStatus`/`newStatus`,
 * always read against `record.absenceDate`/`record.revisedDueDate` as
 * they stand AFTER the caller's own mutation (never re-derived here),
 * exactly like the existing `revisedDueDate` field below already did.
 * For a pure status transition that never touches absence fields (every
 * setSubmission() call), `previousAbsenceDate` equals the record's own
 * current `absenceDate` — there was no absence-side change to report,
 * and this entry correctly reflects that rather than fabricating a
 * `null` that would misrepresent an absence date genuinely still in
 * effect (see setSubmission()'s own comment on why `absenceDate` is
 * deliberately never cleared by that function).
 */
function appendStatusHistory(checkpoint, record, { previousStatus, newStatus, previousAbsenceDate, previousRevisedDueDate, actingUid }) {
  if (!record.history) record.history = [];
  record.history.push({
    id: generateId(),
    previousStatus,
    newStatus,
    previousAbsenceDate: previousAbsenceDate ?? null,
    absenceDate: record.absenceDate ?? null,
    previousRevisedDueDate: previousRevisedDueDate ?? null,
    changedBy: actingUid ?? null,
    changedAt: getCurrentIsoDate(),
    checkpointDueDate: checkpoint.dueDate || null,
    revisedDueDate: record.revisedDueDate ?? null,
  });
}

/**
 * Sets this student's own submission — `status` is 'not_submitted',
 * 'submitted', or 'absent_awaiting_submission' (see markAbsent() below
 * for the dedicated, preferred entry point for that third status;
 * this function accepts it too so the cell editor's single Submission
 * dropdown — which lets a teacher pick any of the three values
 * directly, per "allow the teacher to correct the status" — can keep
 * calling one function for all three). Setting anything other than
 * 'submitted' does NOT delete the record outright (unlike
 * goalCompletionService.js's own delete-to-unset convention) — a
 * record may still carry a genuine teacherNote worth keeping even if
 * a submission is walked back, and only the submission/review fields
 * themselves reset. `submittedDate` is cleared automatically unless
 * status is 'submitted'.
 *
 * Also resets reviewStatus/reviewedDate back to 'not_reviewed'/null
 * in that same case — not optional cleanup. Without this, correcting
 * an already-reviewed record back to not_submitted would leave
 * reviewStatus still set, landing exactly on the one explicitly
 * disallowed state (not_submitted + reviewed) via a different path
 * than setReview()'s own direct check guards against. The constraint
 * must hold regardless of which function reaches it.
 *
 * `absenceDate` is deliberately left untouched here (never cleared)
 * when moving AWAY from 'absent_awaiting_submission' — per explicit
 * product decision, once a student was genuinely absent for this
 * checkpoint, that fact (and its isLate() consequence — see that
 * function's own comment) stays true forever, even if the status is
 * later corrected to 'not_submitted' because the student returned and
 * still didn't submit. Only markAbsent() (below) ever sets
 * `absenceDate`.
 *
 * This function itself has no concept of badges at all. Under the
 * permanent, per-inspection Readiness Champion redesign (2026-11-07,
 * see services/notebookReadinessChampionService.js's own header
 * comment), a withdrawal (or any other change here) never triggers any
 * Readiness Champion re-evaluation at all — a permanent badge, once
 * earned, is never revoked, and the only award trigger left is a fresh
 * checkpoint's own creation (ui/views/NotebookCheckpointsView.js's own
 * onSaveCheckpoint create branch). This function's own caller has
 * nothing further to do here for that badge type.
 */
export function setSubmission(checkpoint, studentId, { status, submittedDate = null, actingUid } = {}) {
  const record = findOrCreateRecord(checkpoint, studentId);
  const previousStatus = record.submissionStatus;
  const previousAbsenceDate = record.absenceDate;
  const previousRevisedDueDate = record.revisedDueDate;
  record.submissionStatus = status;
  if (status === 'submitted') {
    record.submittedDate = submittedDate;
  } else {
    record.submittedDate = null;
    record.reviewStatus = 'not_reviewed';
    record.reviewedDate = null;
  }
  if (previousStatus !== status) {
    appendStatusHistory(checkpoint, record, { previousStatus, newStatus: status, previousAbsenceDate, previousRevisedDueDate, actingUid });
  }
  record.updatedAt = getCurrentIsoDate();
}

/**
 * The revised, individual deadline for a student marked absent on
 * `absenceDate` — "the first working day on/after the day right after
 * the recorded absence," reusing schoolCalendarService.getNextWorkingDate()
 * so weekends and holidays are skipped exactly the same way the rest of
 * the app already resolves "the next real school day" (Dashboard
 * scheduling, Timetable views). NOT a per-student attendance lookup —
 * ClassMate has no daily per-student attendance feed (confirmed by
 * direct code audit — see markAbsent()'s own comment) — this answers
 * only "assuming the student returns at the first opportunity, which
 * calendar date is that," the same assumption the teacher is already
 * making by choosing `absenceDate` in the first place.
 *
 * Returns `null` for a missing `classroom` or `absenceDate` (this file's
 * own established "never crash on missing optional context" convention
 * — a caller that doesn't yet have a real classroom in scope gets a
 * safe `null`, never a thrown error), and in the practical-impossible
 * case getNextWorkingDate() itself returns null (no working day at all
 * within its own 120-day horizon) — never fabricated, matching this
 * file's own "never guess" convention (see isLate()'s own comment on
 * the same principle for `dueDate`).
 */
export function computeRevisedDueDate(classroom, absenceDate) {
  if (!classroom || !absenceDate) return null;
  return schoolCalendarService.getNextWorkingDate(classroom, shiftDateKey(absenceDate, 1));
}

/**
 * The dedicated entry point for marking a student absent for this
 * checkpoint — "an exceptional, secondary action" (mirroring
 * services/workRequestService.js's own markAbsent(), the only
 * existing precedent for this exact teacher action in this codebase),
 * never part of the primary Mark Submitted workflow.
 *
 * NO AUTOMATIC ATTENDANCE INTEGRATION: ClassMate has no general
 * per-student daily attendance feed (confirmed by direct code audit —
 * schoolCalendarService.js only resolves classroom-wide working-day
 * status; the only per-student Present/Absent tracking that exists at
 * all, services/programmeSessionService.js, is scoped to a Learning
 * Programme's own sessions, structurally unrelated to a Notebook
 * Checkpoint). Rather than inventing a new, duplicate attendance
 * system (explicitly out of scope) or quietly pretending to read one
 * that doesn't exist, this function covers however many days the
 * absence actually lasts with ONE teacher action: marking absent
 * leaves the obligation open (submissionStatus stays
 * 'absent_awaiting_submission') until a teacher takes one of two
 * further, explicit actions: calling setSubmission() with 'submitted'
 * (the student came back and handed it in) or with 'not_submitted'
 * (the student came back and still hasn't submitted — the one
 * teacher-driven equivalent of "attended but didn't submit," since no
 * automatic attendance signal exists to detect that transition on its
 * own). No DAILY re-marking is ever required — see
 * isRevisedDeadlinePassed()'s own comment for how an open, aging
 * absence stays visibly actionable without one.
 *
 * `revisedDueDate` (2026-11-29 — made functional): computed fresh via
 * computeRevisedDueDate() every time this is called, including a
 * SECOND markAbsent() call on an already-absent record (the teacher
 * confirming "still absent" after checking in again) — each call moves
 * it forward from whatever `absenceDate` is passed THIS time, which is
 * exactly "if the student is absent again, the deadline must continue
 * moving forward," without any daily polling. isLate() (below) does NOT
 * compare against this on an eventual late-looking submission — see
 * that function's own comment for why "record the submission normally"
 * on return means absence continues to suppress lateness entirely, by
 * explicit product decision. `revisedDueDate` is instead the
 * EXPLICIT, ENFORCEABLE signal for the obligation while it is STILL
 * open — see isRevisedDeadlinePassed().
 *
 * AUDIT TRAIL ON RE-MARKING (2026-12-02 correction): a second
 * markAbsent() call that keeps `submissionStatus` at
 * 'absent_awaiting_submission' but changes `absenceDate` (and therefore
 * `revisedDueDate`) is just as real a correction as a status transition
 * — a teacher moving the known last-absent-day forward (or correcting
 * it) changes what this student's own obligation actually requires, and
 * must be just as auditable. This is checked as its own, separate
 * condition from the status-transition check below (never folded into
 * it), so EITHER a status change OR an absence-date change appends an
 * entry — but an IDENTICAL re-save (same status, same absenceDate,
 * hence the same recomputed revisedDueDate) appends nothing, exactly
 * mirroring setSubmission()'s own "never for a no-op re-save" rule
 * (see appendStatusHistory()'s own comment). `revisedDueDateChanged` is
 * checked too, not just `absenceDateChanged`, for the one case where
 * they could genuinely diverge without the other changing: the
 * classroom's own calendar (a holiday added/removed) changing between
 * two markAbsent() calls that happen to repeat the same absenceDate.
 *
 * Resets submittedDate/reviewStatus/reviewedDate exactly like
 * setSubmission()'s own non-'submitted' branch (a student can't be
 * simultaneously absent and mid-review) — this function does not call
 * setSubmission() internally only because it also needs to set
 * `absenceDate`, which that function deliberately never touches (see
 * that function's own comment).
 */
export function markAbsent(classroom, checkpoint, studentId, { absenceDate, actingUid } = {}) {
  const record = findOrCreateRecord(checkpoint, studentId);
  const previousStatus = record.submissionStatus;
  const previousAbsenceDate = record.absenceDate;
  const previousRevisedDueDate = record.revisedDueDate;

  record.submissionStatus = 'absent_awaiting_submission';
  record.absenceDate = absenceDate || getCurrentIsoDate();
  record.revisedDueDate = computeRevisedDueDate(classroom, record.absenceDate);
  record.submittedDate = null;
  record.reviewStatus = 'not_reviewed';
  record.reviewedDate = null;

  const statusChanged = previousStatus !== 'absent_awaiting_submission';
  const absenceDateChanged = previousAbsenceDate !== record.absenceDate;
  const revisedDueDateChanged = previousRevisedDueDate !== record.revisedDueDate;
  if (statusChanged || absenceDateChanged || revisedDueDateChanged) {
    appendStatusHistory(checkpoint, record, {
      previousStatus,
      newStatus: 'absent_awaiting_submission',
      previousAbsenceDate,
      previousRevisedDueDate,
      actingUid,
    });
  }
  record.updatedAt = getCurrentIsoDate();
  return record;
}

/**
 * Whether an absence's own revised deadline has already passed while
 * the obligation is STILL open (`submissionStatus` still
 * 'absent_awaiting_submission') — `false` once resolved either way
 * (`submitted` or `not_submitted`), since at that point there is
 * nothing left to flag as overdue. This is the "explicit and
 * enforceable" half of the revised-deadline requirement: rather than
 * leaving an open absence silently unflagged indefinitely, a teacher
 * can see exactly when one has aged past its own revised deadline
 * without that fact ever retroactively penalizing the eventual
 * submission (see isLate()'s own comment on why that stays separate).
 * `false`, never thrown, if `revisedDueDate` couldn't be resolved at
 * all (see computeRevisedDueDate()'s own comment on its one `null`
 * case) — absence of a date is never treated as "overdue."
 */
export function isRevisedDeadlinePassed(record, { today = getTodayDateKey() } = {}) {
  if (!record || record.submissionStatus !== 'absent_awaiting_submission') return false;
  if (!record.revisedDueDate) return false;
  return today > record.revisedDueDate;
}

/**
 * Sets this student's own review outcome — `status` is 'not_reviewed'
 * | 'complete' | 'incomplete'. Enforces the one explicitly disallowed
 * state directly here, per explicit product decision: a student who
 * has not submitted cannot be marked 'complete' or 'incomplete' —
 * reviewing is something that happens to a submission. Throws rather
 * than silently clamping or ignoring the call, matching this app's
 * own "surface a genuine misuse, don't paper over it" convention
 * (see workRequestService.js's own createNewWorkRequest(), which
 * throws rather than silently no-op-ing on its own invalid-state
 * attempt).
 */
export function setReview(checkpoint, studentId, { status, reviewedDate = null }) {
  const existingSubmissionStatus = getRecordForStudent(checkpoint, studentId)?.submissionStatus ?? 'not_submitted';

  if (status !== 'not_reviewed' && existingSubmissionStatus !== 'submitted') {
    throw new Error(
      `Cannot mark a review outcome ("${status}") for a student who has not submitted this checkpoint. Record a submission first.`
    );
  }

  const record = findOrCreateRecord(checkpoint, studentId);
  record.reviewStatus = status;
  record.reviewedDate = status === 'not_reviewed' ? null : reviewedDate;
  record.updatedAt = getCurrentIsoDate();
}

/** A note is independent of both status dimensions — may be set on a student who has not submitted anything at all, per explicit product decision. Does not itself count as reviewing. */
export function setTeacherNote(checkpoint, studentId, note) {
  const record = findOrCreateRecord(checkpoint, studentId);
  record.teacherNote = note;
  record.updatedAt = getCurrentIsoDate();
}

/**
 * Pure derivation, never stored — true only when a real submission
 * date exists AND the checkpoint has a real due date AND the
 * submission genuinely came after it. A checkpoint with no dueDate
 * can never produce a late submission at all, by construction (the
 * `checkpoint.dueDate` check below is not optional/defensive
 * dressing — it is the entire point of this guard, per explicit
 * product decision: "a submission cannot be classified as late if
 * there is no due date").
 *
 * ABSENCE GUARD (2026-11-29, reconfirmed unchanged by the revised-
 * deadline feature below): a record that was ever marked absent
 * (`record.absenceDate` set — see markAbsent()'s own header comment)
 * is NEVER late, unconditionally, regardless of how far past
 * `checkpoint.dueDate` its eventual `submittedDate` falls. This is the
 * concrete mechanism behind "absence postpones a student's submission
 * obligation; it never cancels it" and the spec's own explicit
 * instruction that an on-return submission is "recorded... normally" —
 * never "recorded as late." Deliberately NOT compared against
 * `record.revisedDueDate` either, even though that field is now a
 * real, computed date (see computeRevisedDueDate()) — `revisedDueDate`
 * is this feature's EXPLICIT/ENFORCEABLE signal for the obligation
 * while it is still OPEN (see isRevisedDeadlinePassed()), not a second,
 * stricter due date applied retroactively once the student actually
 * submits. A multi-day absence resolved well after its own revised
 * deadline (the obligation sitting open and visibly overdue in the
 * meantime, per isRevisedDeadlinePassed()) still must not be
 * reclassified as late the moment it's finally resolved — that would
 * silently reintroduce the exact daily-tracking burden this feature
 * was built to remove, penalizing exactly the multi-day-absence case
 * the feature exists for. This check must come before the dueDate
 * comparison below, not after — it is a full override, not an
 * adjustment to it.
 */
export function isLate(checkpoint, record) {
  if (!record || !record.submittedDate) return false;
  if (record.absenceDate) return false;
  if (!checkpoint.dueDate) return false;
  return record.submittedDate > checkpoint.dueDate;
}

/**
 * Classroom-wide summary counts for one checkpoint — reads
 * `records` directly for the five original/current counts. `roster`
 * (optional, defaults to null) — when provided, also derives
 * notSubmittedCount (roster size minus submittedCount minus
 * absentCount — genuinely requires the full roster, since a student
 * with no record at all is, by sparse-record design, indistinguishable
 * from one on this function's own records array alone) and
 * needsReviewCount (submitted but not yet reviewed). Existing callers
 * passing only `checkpoint` get the same fields as before plus
 * `absentCount`, unchanged otherwise — this extension is fully
 * backward compatible, not a breaking change to an already-tested
 * function.
 *
 * `absentCount` (2026-11-29) is deliberately excluded from
 * `notSubmittedCount` — mirroring services/workRequestService.js's own
 * getStudentSummary(), which excludes its own 'absent' status from all
 * four lifecycle counts with the identical reasoning: "it isn't a
 * stage of the ordinary lifecycle, and folding it into any one of
 * these would misrepresent it." A student awaiting submission after an
 * absence must never inflate the Not Submitted count a teacher reads
 * as "students who failed to submit."
 */
export function getCheckpointSummary(checkpoint, roster = null) {
  const records = checkpoint.records || [];
  const summary = {
    submittedCount: records.filter((r) => r.submissionStatus === 'submitted').length,
    absentCount: records.filter((r) => r.submissionStatus === 'absent_awaiting_submission').length,
    completeCount: records.filter((r) => r.reviewStatus === 'complete').length,
    incompleteCount: records.filter((r) => r.reviewStatus === 'incomplete').length,
    lateCount: records.filter((r) => isLate(checkpoint, r)).length,
  };
  if (roster) {
    summary.notSubmittedCount = roster.length - summary.submittedCount - summary.absentCount;
    summary.needsReviewCount = records.filter((r) => r.submissionStatus === 'submitted' && r.reviewStatus === 'not_reviewed').length;
  }
  return summary;
}
/**
 * Every checkpoint across every configured Notebook (Subject x
 * Notebook Type), grouped by Notebook, resolved against exactly one
 * student's own record — the read-only, student-facing counterpart
 * to the teacher grid. Deliberately filters by `studentId` at the
 * data layer, not left to the caller/view, so a Student Portal
 * screen built on this can never accidentally receive another
 * student's own record.
 *
 * Never creates a record for an untouched checkpoint/student pair —
 * getRecordForStudent() already, correctly returns null for that
 * case; this function simply carries that null straight through
 * rather than substituting a fabricated one, preserving the sparse-
 * record principle for the one new read path this milestone adds.
 */
export function getCheckpointsForStudentAcrossNotebooks(classroom, studentId) {
  const notebooks = [];

  notebookConfigService.listSubjects(classroom).forEach((subject) => {
    notebookConfigService.listNotebookTypes(classroom, subject.id).forEach((notebookType) => {
      const checkpoints = listCheckpointsForNotebook(classroom, subject.id, notebookType.id);
      if (checkpoints.length === 0) return; // an empty Notebook contributes nothing to a student's own view at all

      notebooks.push({
        subject,
        notebookType,
        checkpoints: checkpoints.map((checkpoint) => {
          const record = getRecordForStudent(checkpoint, studentId);
          return { checkpoint, record, late: isLate(checkpoint, record) };
        }),
      });
    });
  });

  return notebooks;
}
