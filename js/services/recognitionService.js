/**
 * services/recognitionService.js
 *
 * "Recognition, comments, and testimonials" — the completion-star and
 * work-item-scoped badge half of that feature (private comments and
 * testimonials themselves live in services/commentService.js, a
 * separate file, since they go through a genuinely different
 * persistence path — see that file's own header comment).
 *
 * Owns exactly one thing this app didn't already have: turning a
 * notebook/assignment-checkpoint submission into a "completion star" on
 * services/timelineService.js's own append-only history log, correctly
 * and idempotently, and distinguishing those AUTOMATIC awards from a
 * teacher's own MANUAL star awards so either can be reversed/corrected
 * independently. Reuses, never replaces:
 *   - services/timelineService.js's own logEntry()/getNetPoints() — a
 *     "completion star" IS a `kind: 'points'`, `delta: 1` timeline
 *     entry; "Stars" anywhere else in this app (Recognition Wall, Star
 *     Performer, studentProgressService.js's own getStarsInRange())
 *     already means exactly this, so this file invents no new score
 *     concept, just a new, auditable way of logging one.
 *   - services/notebookService.js's own setEntry() for the actual
 *     notebook write — this file only watches the submission
 *     transition around that call, never duplicates it.
 *   - services/assignmentCheckpointService.js's own setSubmission() —
 *     same wrapping pattern, for Assignment Checkpoints.
 *   - services/badgeService.js's own awardBadge() for the actual badge
 *     award — this file only supplies the optional `workItemRef`/
 *     `commentId` metadata that function's own `meta` parameter already
 *     supports.
 *
 * WORK ITEM IDENTITY — the key every function below keys an award
 * against, so multiple worksheets/checkpoints are never conflated:
 *   { type: 'notebook', subjectId, notebookTypeId, dateKey }
 *   { type: 'assignment_checkpoint', assignmentId, checkpointId }
 * Deliberately the exact same compound keys notebookService.js and
 * assignmentCheckpointService.js already use to key their own records
 * — see buildNotebookWorkItemRef()/buildAssignmentCheckpointWorkItemRef()
 * below.
 *
 * AUTOMATIC STAR IDEMPOTENCY/REVERSAL — a student's own history is
 * append-only (matching this app's established convention: see
 * badgeService.js's own revokeBadge() header comment — "Participation
 * History is an append-only record of what happened"), so an automatic
 * star is never deleted from history, even when reversed. Instead:
 *   - Every automatic-star entry for one exact work item carries
 *     `source: 'auto'` and that work item's own `workItemRef`.
 *   - "Is this work item's automatic star currently active?" is the
 *     NET of every such entry's own `delta` (+1 when awarded, -1 when
 *     reversed) — never a boolean flag anywhere else, so the full
 *     history of award/reversal for this one work item stays fully
 *     auditable from the log alone.
 *   - Awarding again when the net is already >= 1 is a deliberate
 *     no-op (idempotent: marking "done" twice never double-awards).
 *   - Reversing when the net is already <= 0 is also a no-op (marking
 *     "undone" twice, or undoing something never awarded, does
 *     nothing) — and reversal can never touch a MANUAL award, because
 *     it only ever looks at `source: 'auto'` entries for this exact
 *     workItemRef.
 *
 * MANUAL STAR CORRECTION — mirrors the same append-only-reversal shape:
 * undoing a manual award appends a `source: 'manual_correction'` entry
 * referencing the original entry's own id (`correctsEntryId`), rather
 * than deleting it, and is itself idempotent (undoing the same manual
 * award twice is a no-op).
 *
 * COMPLETION STAR ELIGIBILITY (corrected — WORK-0038, 2026-11-05;
 * TIMELINESS FIX layered on top — WORK-0038 follow-up, 2026-11-06):
 * a Completion Star is now awarded ONLY once a checkpoint's own review
 * is genuinely marked 'complete' (services/checkpointService.js /
 * services/assignmentCheckpointService.js's own reviewStatus), AND the
 * underlying submission was on time (services/checkpointService.js's
 * own isLate(), the exact same due-date comparison Readiness Champion
 * already uses — never a second, independently-defined notion of
 * lateness). Submitted + 'incomplete': no star. Submitted + 'complete'
 * + on time: award one star. Submitted + 'complete' + late: never
 * awarded, and if an already-active star's own submission is later
 * corrected to late (a re-saved 'complete' review now reads as no
 * longer on time), that star is automatically reversed — a star that is
 * no longer honest once the real submission date is known must not
 * survive a re-save. This mirrors Organization/Punctuation Champion's
 * own established trigger shape (awarded only once a review reaches
 * 'complete') — see notebookBadgeAwardService.js's own header comment
 * for why that trigger is correct and why "submission alone" never was.
 * Each checkpoint system below (Notebook Checkpoints / Assignment
 * Checkpoints) gets TWO wrapper functions, not one:
 *   - record*CheckpointReview() — the PRIMARY trigger: awards on a
 *     genuine not_reviewed/incomplete -> complete transition, reverses
 *     on complete -> anything-else (covers "Complete -> Incomplete" and
 *     covers re-completion correctly, since reversal only ever nets the
 *     work item back to 0, never blocking a later fresh award).
 *   - record*CheckpointSubmission() — now never AWARDS a star, but
 *     still must REVERSE one: checkpointService.setSubmission()/
 *     assignmentCheckpointService.setSubmission() each silently reset
 *     reviewStatus back to 'not_reviewed' whenever a submission is
 *     withdrawn (status -> 'not_submitted'), entirely bypassing
 *     setReview()/record*CheckpointReview() — so a withdrawal while
 *     review was genuinely 'complete' must independently reverse any
 *     active star here, or it would survive as a star for a submission
 *     that functionally no longer exists.
 * The legacy, retired Notebook Register path (recordNotebookSubmission()
 * below, services/notebookService.js) has no review-status concept at
 * all (confirmed: that entry model only ever had a `submission` field) —
 * it cannot be review-gated, so it simply never awards a star anymore,
 * full stop (this route is unreachable via the router today regardless —
 * see ui/router.js's own "register and Timeline routes are retired
 * entirely" comment — but the correction applies here too, for
 * consistency and in case the route is ever reconnected).
 *
 * TEACHER REMOVAL (WORK-0038): removeCompletionStar() is the explicit,
 * OWNER/TEACHER-gated counterpart to the automatic reversal paths above
 * — mirrors notebookReadinessChampionService.js's own
 * revokeReadinessChampionForNotebook() exactly: throws (never silently
 * no-ops) on an unauthorized uid or on
 * "nothing active to remove," since silently no-op-ing would hide a
 * teacher's own mistaken belief that a star existed. Reuses the SAME
 * reverseAutomaticCompletionStar() ledger mechanics as every other
 * reversal path — the net-of-append-only-entries invariant is the one
 * and only source of truth for "is this work item's star currently
 * active," so an explicit removal, an automatic un-complete reversal,
 * and a withdrawal-triggered reversal can never double-reverse or drift
 * out of sync with each other.
 */

import * as timelineService from './timelineService.js';
import * as notebookService from './notebookService.js';
import * as checkpointService from './checkpointService.js';
import * as assignmentCheckpointService from './assignmentCheckpointService.js';
import * as assignmentService from './assignmentService.js';
import * as badgeService from './badgeService.js';
import { canPerformAsUid } from './permissionService.js';
import { PERMISSIONS } from '../config/memberRoles.js';

// ---------------------------------------------------------------------
// Work item identity
// ---------------------------------------------------------------------

export function buildNotebookWorkItemRef({ subjectId, notebookTypeId, dateKey }) {
  return { type: 'notebook', subjectId, notebookTypeId, dateKey };
}

export function buildAssignmentCheckpointWorkItemRef({ assignmentId, checkpointId }) {
  return { type: 'assignment_checkpoint', assignmentId, checkpointId };
}

/**
 * Notebook Checkpoints' own work-item identity (services/checkpointService.js
 * — the system ui/views/NotebookCheckpointsView.js actually uses today,
 * distinct from the legacy, retired `buildNotebookWorkItemRef()` above).
 * A checkpoint's own identity is (subjectId, notebookTypeId,
 * checkpointId), never a date — multiple checkpoints coexist permanently
 * on the same notebook (Unit 1, Unit 2, Question Paper), unlike a dated
 * daily Register entry — so this is its own distinct `type`, never
 * conflated with either existing ref shape. Deliberately the exact same
 * field shape PR #3 (feature/student-profile-notebook-tracking,
 * currently on hold — see CONFLICT-0006) independently arrived at, so a
 * future rebase/reconciliation of that branch recognizes this as the
 * same identity concept rather than a competing one.
 */
export function buildNotebookCheckpointWorkItemRef({ subjectId, notebookTypeId, checkpointId }) {
  return { type: 'notebook_checkpoint', subjectId, notebookTypeId, checkpointId };
}

/**
 * Workstream 4C's own addition — a worksheet/Assignment's own
 * assignment-LEVEL completion (services/assignmentService.js's own
 * setCompletionStatus()), as distinct from
 * buildAssignmentCheckpointWorkItemRef() above (one specific checkpoint
 * WITHIN an assignment). An assignment with zero checkpoints is
 * identified here by its own `assignmentId` alone — there is no
 * checkpoint to key against — so this is its own `type`, never
 * conflated with the checkpoint ref shape even for an assignment that
 * also happens to have checkpoints (both can independently earn their
 * own stars; see recordAssignmentCompletion() below). Has no due-date
 * or review concept at all — never touched by the timeliness gate
 * record*CheckpointReview() enforces, by construction, since nothing
 * here is a checkpoint submission.
 */
export function buildAssignmentCompletionWorkItemRef({ assignmentId }) {
  return { type: 'assignment_completion', assignmentId };
}

/** Deep-equal for the small, flat workItemRef shapes above — deliberately strict about `type` first, so a notebook ref and a checkpoint ref are never accidentally treated as equal even if other keys happened to collide. */
export function workItemRefsEqual(a, b) {
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => a[key] === b[key]);
}

// ---------------------------------------------------------------------
// Automatic completion stars
// ---------------------------------------------------------------------

/** The net (award minus reversal) delta of every automatic-star entry logged for this exact work item — see this file's own header comment. 0 means "not currently active," whether that's because it was never awarded or because it was awarded then reversed. */
export function getAutomaticStarNetForWorkItem(student, workItemRef) {
  return (student.history || [])
    .filter((entry) => entry.kind === 'points' && entry.source === 'auto' && workItemRefsEqual(entry.workItemRef, workItemRef))
    .reduce((sum, entry) => sum + entry.delta, 0);
}

/**
 * Awards exactly one automatic completion star for this work item —
 * idempotent: a second call for the same, still-active work item is a
 * deliberate no-op (returns null) rather than a second +1 entry.
 */
export function awardAutomaticCompletionStar(student, workItemRef, { label = 'Completion Star' } = {}) {
  if (getAutomaticStarNetForWorkItem(student, workItemRef) >= 1) return null;
  return timelineService.logEntry(student, { kind: 'points', label, delta: 1, source: 'auto', workItemRef });
}

/**
 * Reverses this work item's own automatic star — a no-op (returns
 * null) if it isn't currently active, so undoing an already-undone (or
 * never-awarded) submission never creates a runaway negative balance.
 * Never touches a manually-awarded star: only ever sums/appends
 * `source: 'auto'` entries for this exact workItemRef.
 *
 * `...meta` (e.g. `reason`, `removedBy`) rides straight through to
 * timelineService.logEntry()'s own purely-additive escape hatch — lets
 * every caller below (automatic un-complete, withdrawal side effect,
 * explicit teacher removal) tag WHY a reversal happened without this
 * function needing to know about any of those cases itself.
 */
export function reverseAutomaticCompletionStar(student, workItemRef, { label = 'Completion Star Reversed', ...meta } = {}) {
  if (getAutomaticStarNetForWorkItem(student, workItemRef) < 1) return null;
  return timelineService.logEntry(student, { kind: 'points', label, delta: -1, source: 'auto', workItemRef, ...meta });
}

// ---------------------------------------------------------------------
// Manual star awards + corrections
// ---------------------------------------------------------------------

/**
 * A teacher explicitly awarding an extra star — never idempotency-
 * guarded like the automatic path above, by design: a teacher may
 * genuinely want to award several manual stars to the same student for
 * the same work item (e.g. one for completion, a separate one for
 * exceptional effort), each its own auditable entry.
 */
export function awardManualStar(student, { label = 'Manual Star', workItemRef = null, commentId = null } = {}) {
  return timelineService.logEntry(student, { kind: 'points', label, delta: 1, source: 'manual', workItemRef, commentId });
}

/**
 * Corrects (reverses) one specific manual star award by its own entry
 * id — never a blanket "remove the last manual star," so a teacher
 * undoing one mistaken award can never accidentally reverse a
 * different, legitimate one. Idempotent: undoing the same entry twice
 * is a no-op (returns null) — detected by checking whether a
 * `manual_correction` entry already references this exact
 * `correctsEntryId`.
 */
export function undoManualStarAward(student, entryId) {
  const original = (student.history || []).find((entry) => entry.id === entryId && entry.kind === 'points' && entry.source === 'manual');
  if (!original) return null;

  const alreadyCorrected = (student.history || []).some((entry) => entry.source === 'manual_correction' && entry.correctsEntryId === entryId);
  if (alreadyCorrected) return null;

  return timelineService.logEntry(student, {
    kind: 'points',
    label: `Corrected: ${original.label}`,
    delta: -original.delta,
    source: 'manual_correction',
    correctsEntryId: entryId,
  });
}

// ---------------------------------------------------------------------
// Teacher removal of an automatic Completion Star
// ---------------------------------------------------------------------

/**
 * Real, OWNER/TEACHER-only gate for Completion Star management — both
 * the AUTOMATIC award's own grant (see record*CheckpointReview() below)
 * and explicit teacher removal. Reuses PERMISSIONS.AWARD_POINTS, the
 * same scope every other points-affecting teacher action in this app
 * already uses. AUTOMATIC REVERSALS (Complete -> Incomplete,
 * withdrawal) are deliberately NEVER gated by this — see
 * record*CheckpointReview()/record*CheckpointSubmission()'s own header
 * comments for why, mirroring notebookReadinessChampionService.js's own
 * automatic-revoke-on-no-longer-honest precedent (see
 * evaluateReadinessChampionForNotebook()) exactly: a reversal
 * is a deterministic data-integrity correction, never a discretionary
 * grant, so gating it the same way would risk a stale, factually-wrong
 * star surviving because the acting uid happened to lack this
 * permission.
 */
export function canManageCompletionStar(classroom, uid) {
  return canPerformAsUid(classroom, uid, PERMISSIONS.AWARD_POINTS);
}

/**
 * Explicit teacher removal of an active Completion Star — mirrors
 * notebookReadinessChampionService.js's own
 * revokeReadinessChampionForNotebook() exactly: throws for an
 * unauthorized uid, and throws (rather than silently
 * no-op-ing) when there is nothing active to remove, since a silent
 * no-op here would hide a teacher's own mistaken belief that a star
 * existed. Reverses the EXACT associated +1 points event via the same
 * ledger mechanics every other reversal in this file uses (net of
 * append-only entries) — never deletes or edits the original award
 * entry, only appends a new, labeled, attributed reversal entry.
 */
export function removeCompletionStar(classroom, student, workItemRef, actingUid) {
  if (!canManageCompletionStar(classroom, actingUid)) {
    throw new Error("Not authorized to remove a Completion Star — must be this classroom's owner or a co-teacher.");
  }
  if (getAutomaticStarNetForWorkItem(student, workItemRef) < 1) {
    throw new Error('No active Completion Star to remove for this submission.');
  }
  return reverseAutomaticCompletionStar(student, workItemRef, { label: 'Completion Star Removed', reason: 'teacher_removed', removedBy: actingUid });
}

// ---------------------------------------------------------------------
// Badge awards tied to a specific work item
// ---------------------------------------------------------------------

/** Thin pass-through to badgeService.awardBadge() with this work item's own reference attached — see that function's own `meta` parameter. Reused, not reimplemented: the badge catalog, the "already has this badge" guard, and the timeline entry itself are all still badgeService.js's own. */
export function awardBadgeForWorkItem(student, badgeName, { workItemRef = null, commentId = null } = {}) {
  return badgeService.awardBadge(student, badgeName, { workItemRef, commentId });
}

// ---------------------------------------------------------------------
// Notebook / Assignment Checkpoint submission wrappers
// ---------------------------------------------------------------------

/**
 * Wraps notebookService.setEntry() for a Submission change specifically
 * — kept as the one place Notebook Register submission writes happen
 * (see ui/views/NotebookRegisterView.js, the one caller), for callers
 * that still depend on this exact function existing and writing the
 * submission field correctly. CORRECTED (WORK-0038): no longer touches
 * Completion Star state in either direction — this entry model has no
 * review-status concept at all to gate a star on (see this file's own
 * header comment), and "submission alone" is no longer a valid
 * Completion Star trigger for ANY system, so this never awards one.
 * This route is also unreachable via the router today regardless (see
 * ui/router.js's own "register and Timeline routes are retired
 * entirely" comment) — this correction applies anyway, for consistency
 * and in case the route is ever reconnected.
 */
export function recordNotebookSubmission(classroom, { subjectId, notebookTypeId, dateKey, studentId, submission }, actingUid) {
  return notebookService.setEntry(classroom, subjectId, notebookTypeId, dateKey, studentId, { submission }, actingUid);
}

// ---------------------------------------------------------------------
// Notebook Checkpoints (services/checkpointService.js) — the system
// ui/views/NotebookCheckpointsView.js actually uses today. See this
// file's own header comment ("COMPLETION STAR ELIGIBILITY") for exactly
// why this needs two wrapper functions, not one.
// ---------------------------------------------------------------------

/**
 * Wraps checkpointService.setSubmission() — never AWARDS a star (see
 * recordNotebookCheckpointReview() below for the real trigger), but
 * must still REVERSE one: setSubmission() silently resets reviewStatus
 * to 'not_reviewed' whenever a submission is withdrawn, bypassing
 * setReview() entirely — so a withdrawal while review was genuinely
 * 'complete' must reverse any active star here, or it would survive for
 * a submission that functionally no longer exists.
 *
 * ABSENCE (2026-11-29): `status === 'absent_awaiting_submission'`
 * routes to checkpointService.markAbsent() instead of setSubmission()
 * — the only one of the two that also stamps `absenceDate` (required
 * for isLate()'s own absence override — see that function's own
 * comment). This is the single call site the full cell editor uses
 * for every submission-status change (unlike the grid's own quick
 * "Mark Absent" button, which calls checkpointService.markAbsent()
 * directly since a not_submitted record can never have an active star
 * to reverse — see NotebookCheckpointsView.js's own onQuickMarkAbsent
 * comment) — so correcting a record directly from Submitted+Complete
 * to Absent (a real, teacher-reachable path through this editor) still
 * reverses any active Completion Star exactly like withdrawing to
 * Not Submitted already does, never leaving a star stranded on a
 * submission that functionally no longer exists.
 */
export function recordNotebookCheckpointSubmission(classroom, checkpoint, studentId, { status, submittedDate = null, absenceDate, actingUid } = {}) {
  const workItemRef = buildNotebookCheckpointWorkItemRef({
    subjectId: checkpoint.subjectId,
    notebookTypeId: checkpoint.notebookTypeId,
    checkpointId: checkpoint.id,
  });
  const wasComplete = checkpointService.getRecordForStudent(checkpoint, studentId)?.reviewStatus === 'complete';

  if (status === 'absent_awaiting_submission') {
    checkpointService.markAbsent(classroom, checkpoint, studentId, { absenceDate, actingUid });
  } else {
    checkpointService.setSubmission(checkpoint, studentId, { status, submittedDate, actingUid });
  }

  if (status !== 'submitted' && wasComplete) {
    const found = findStudentById(classroom, studentId);
    if (found) reverseAutomaticCompletionStar(found.student, workItemRef, { label: 'Completion Star Reversed', reason: 'submission_withdrawn' });
  }
}

/**
 * Wraps checkpointService.setReview() — THE real Completion Star
 * trigger for Notebook Checkpoints. Awards on a genuine
 * not_reviewed/incomplete -> complete transition; reverses on
 * complete -> anything else (covers Complete -> Incomplete, and
 * correctly supports re-completion, since a reversal only ever nets
 * this work item back to 0, never blocking a later fresh award — same
 * net-of-append-only-entries mechanics as every other star here). An
 * edit that re-saves an already-'complete' record as 'complete' again
 * is a no-op by construction (awardAutomaticCompletionStar()'s own
 * idempotency guard), never a double award.
 *
 * `actingUid` gates the AWARD only (mirrors
 * notebookReadinessChampionService.evaluateReadinessChampionForNotebook()
 * exactly): an
 * unauthorized uid silently skips the star — never throws, and never
 * blocks the underlying setReview() write itself, since marking a
 * review Complete is a side effect this function reacts to, not a
 * primary command it owns. The REVERSAL branch is deliberately never
 * gated — see canManageCompletionStar()'s own header comment.
 */
export function recordNotebookCheckpointReview(classroom, checkpoint, studentId, { status, reviewedDate = null }, actingUid) {
  const workItemRef = buildNotebookCheckpointWorkItemRef({
    subjectId: checkpoint.subjectId,
    notebookTypeId: checkpoint.notebookTypeId,
    checkpointId: checkpoint.id,
  });
  const recordBefore = checkpointService.getRecordForStudent(checkpoint, studentId);
  const isOnTime = !checkpointService.isLate(checkpoint, recordBefore);

  checkpointService.setReview(checkpoint, studentId, { status, reviewedDate });

  const isNowComplete = status === 'complete';
  const found = findStudentById(classroom, studentId);
  if (found) {
    // Keyed off the recognition ledger's own net-sum (the same
    // "never a boolean flag" invariant this file's own header comment
    // establishes for every other star here) — NEVER off
    // checkpointService's own `reviewStatus`, which stays 'complete'
    // across a late-then-corrected-back-to-on-time re-save and would
    // otherwise permanently block a legitimately-re-earned star from
    // ever being re-awarded (found and fixed during the
    // recognition-integrity reconciliation review, 2026-11-07).
    const isActive = getAutomaticStarNetForWorkItem(found.student, workItemRef) >= 1;
    if (isNowComplete && isOnTime && !isActive) {
      if (canManageCompletionStar(classroom, actingUid)) {
        awardAutomaticCompletionStar(found.student, workItemRef);
      }
    } else if (!isNowComplete && isActive) {
      reverseAutomaticCompletionStar(found.student, workItemRef, { label: 'Completion Star Reversed', reason: 'review_uncompleted' });
    } else if (isNowComplete && !isOnTime && isActive) {
      reverseAutomaticCompletionStar(found.student, workItemRef, { label: 'Completion Star Reversed', reason: 'late_submission_ineligible' });
    }
  }
}

// ---------------------------------------------------------------------
// Assignment Checkpoints (services/assignmentCheckpointService.js) —
// exact mirror of the Notebook Checkpoints pair above, same reasoning.
// ---------------------------------------------------------------------

/** Mirrors recordNotebookCheckpointSubmission() exactly, for Assignment Checkpoints — never awards, only reverses on a withdrawal that silently un-completes an already-'complete' review. */
export function recordAssignmentCheckpointSubmission(classroom, checkpoint, studentId, { status, submittedDate = null }) {
  const workItemRef = buildAssignmentCheckpointWorkItemRef({ assignmentId: checkpoint.assignmentId, checkpointId: checkpoint.id });
  const wasComplete = assignmentCheckpointService.getRecordForStudent(checkpoint, studentId)?.reviewStatus === 'complete';

  assignmentCheckpointService.setSubmission(checkpoint, studentId, { status, submittedDate });

  if (status !== 'submitted' && wasComplete) {
    const found = findStudentById(classroom, studentId);
    if (found) reverseAutomaticCompletionStar(found.student, workItemRef, { label: 'Completion Star Reversed', reason: 'submission_withdrawn' });
  }
}

/** Mirrors recordNotebookCheckpointReview() exactly, for Assignment Checkpoints — THE real Completion Star trigger for this system. `actingUid` gates the AWARD only, same reasoning. */
export function recordAssignmentCheckpointReview(classroom, checkpoint, studentId, { status, reviewedDate = null }, actingUid) {
  const workItemRef = buildAssignmentCheckpointWorkItemRef({ assignmentId: checkpoint.assignmentId, checkpointId: checkpoint.id });
  const recordBefore = assignmentCheckpointService.getRecordForStudent(checkpoint, studentId);
  const isOnTime = !assignmentCheckpointService.isLate(checkpoint, recordBefore);

  assignmentCheckpointService.setReview(checkpoint, studentId, { status, reviewedDate });

  const isNowComplete = status === 'complete';
  const found = findStudentById(classroom, studentId);
  if (found) {
    // Keyed off the recognition ledger's own net-sum, never off
    // assignmentCheckpointService's own `reviewStatus` — see
    // recordNotebookCheckpointReview()'s own comment for why.
    const isActive = getAutomaticStarNetForWorkItem(found.student, workItemRef) >= 1;
    if (isNowComplete && isOnTime && !isActive) {
      if (canManageCompletionStar(classroom, actingUid)) {
        awardAutomaticCompletionStar(found.student, workItemRef);
      }
    } else if (!isNowComplete && isActive) {
      reverseAutomaticCompletionStar(found.student, workItemRef, { label: 'Completion Star Reversed', reason: 'review_uncompleted' });
    } else if (isNowComplete && !isOnTime && isActive) {
      reverseAutomaticCompletionStar(found.student, workItemRef, { label: 'Completion Star Reversed', reason: 'late_submission_ineligible' });
    }
  }
}

// ---------------------------------------------------------------------
// Assignment-level completion (Workstream 4C) — a worksheet's own
// direct Done/Not Done toggle, entirely independent of both checkpoint
// systems above (its own `assignment_completion` workItemRef type —
// see buildAssignmentCompletionWorkItemRef()'s own header comment).
// Has no due-date/timeliness concept at all, so it is never gated by
// isLate() the way record*CheckpointReview() above is — "done" is
// simply done, there is no "late done."
// ---------------------------------------------------------------------

/**
 * Wraps assignmentService.js's own setCompletionStatus() — the exact
 * same wrapping pattern as every other wrapper in this file. `status`
 * is 'done' | 'not_done' | null. Only a transition INTO 'done' awards a
 * star; only a transition AWAY FROM 'done' (to 'not_done' or back to
 * null/"Not Recorded") reverses it — idempotent and reversible via the
 * same net-of-append-only-entries mechanism every other automatic star
 * in this file already uses.
 *
 * `actingUid` gates the AWARD only, same as every other automatic-star
 * path in this file (canManageCompletionStar()'s own header comment):
 * an unauthorized uid still successfully records the real
 * Done/Not Done status (the write itself is never blocked — a teacher
 * marking a worksheet done is a real classroom fact regardless of who's
 * signed in), it simply never earns a star for it. The REVERSAL branch
 * is deliberately never gated, for the same reason every other
 * reversal here isn't: it is a deterministic data-integrity correction,
 * never a discretionary grant (found and fixed during the Workstream
 * 4C port's own independent review — the original source branch had no
 * actingUid parameter at all, inconsistent with this exact file's own
 * established AWARD_POINTS boundary for every sibling automatic award).
 */
export function recordAssignmentCompletion(classroom, assignment, studentId, status, actingUid) {
  const workItemRef = buildAssignmentCompletionWorkItemRef({ assignmentId: assignment.id });
  const wasDone = assignmentService.getCompletionStatus(assignment, studentId) === 'done';

  assignmentService.setCompletionStatus(assignment, studentId, status);

  const isNowDone = status === 'done';
  const found = findStudentById(classroom, studentId);
  if (found) {
    if (isNowDone && !wasDone) {
      if (canManageCompletionStar(classroom, actingUid)) {
        awardAutomaticCompletionStar(found.student, workItemRef);
      }
    } else if (!isNowDone && wasDone) {
      reverseAutomaticCompletionStar(found.student, workItemRef);
    }
  }
}

function findStudentById(classroom, studentId) {
  for (const team of classroom.teams || []) {
    const student = team.students.find((s) => s.id === studentId);
    if (student) return { student, team };
  }
  return null;
}

// ---------------------------------------------------------------------
// Read-only audit (WORK-0038) — finds ACTIVE automatic Completion Stars
// that are no longer eligible under the corrected rule, WITHOUT
// modifying anything. Deliberately a pure, in-memory function over an
// already-loaded Classroom object — never connects to Firestore itself,
// never writes, never bulk-modifies — so it can be run safely against a
// scoped, read-only snapshot of real data (mirroring this project's own
// established precedent: a prior incident's "purpose-built read-only
// Node/firebase-admin audit script" using a user-supplied, kept-outside-
// the-repo credential, explicit no-writes instruction, dry-run-first
// discipline) without this file itself ever needing write access or
// Firestore knowledge of any kind.
// ---------------------------------------------------------------------

/**
 * CONCRETE_VIOLATION_REASONS vs. structurally-unverifiable (WORK-0038 +
 * recognition-integrity reconciliation, 2026-11-06): resolving WHY an
 * active star is no longer eligible must distinguish a genuine rule
 * violation, backed by surviving concrete evidence (the review record
 * itself still exists and plainly shows 'review_not_complete' or a late
 * submittedDate), from a work item this audit can no longer verify at
 * all because its own checkpoint record was since deleted — deletion
 * leaves no trace (see checkpointService.js's own
 * CHECKPOINT_DELETION_STRUCTURAL_LIMITATION). Per explicit product
 * decision, "the checkpoint is gone" is never, on its own, evidence of
 * a rule violation — it must never be classified or recommended for
 * revocation the same way a concrete violation is.
 */
const CONCRETE_VIOLATION_REASONS = new Set([
  'missing_work_item_ref',
  'review_not_complete',
  'late_submission',
  'unrecognized_work_item_type',
  'completion_status_not_done',
]);

/** Maps each structurally-unverifiable reason to its own disclosure text — never the same generic text for every deletion shape, since "checkpoint deleted" and "assignment deleted" are genuinely different structural facts about two different services. */
const STRUCTURAL_LIMITATIONS_BY_REASON = {
  checkpoint_deleted: () => checkpointService.CHECKPOINT_DELETION_STRUCTURAL_LIMITATION,
  assignment_deleted: () => assignmentService.ASSIGNMENT_DELETION_STRUCTURAL_LIMITATION,
};

/**
 * Resolves WHY `entry` (an active, `source: 'auto'`, `kind: 'points'`
 * Completion Star entry) is no longer eligible under the corrected rule
 * — or `null` if it is still genuinely eligible. The legacy `notebook`
 * work-item type has no review concept at all (see this file's own
 * "COMPLETION STAR ELIGIBILITY" header comment) and so can never be
 * eligible under the corrected rule — every active star of that type is
 * automatically incorrect ('unrecognized_work_item_type'), regardless of
 * any other data. A checkpoint that no longer exists resolves to
 * 'checkpoint_deleted' — structurally unverifiable, never a concrete
 * violation (see CONCRETE_VIOLATION_REASONS above).
 */
function resolveCompletionStarIneligibilityReason(classroom, entry) {
  const ref = entry.workItemRef;
  if (!ref) return 'missing_work_item_ref'; // a manual-looking auto entry with no ref at all — can't verify, treat as incorrect
  if (ref.type === 'notebook_checkpoint') {
    const checkpoint = checkpointService.getCheckpointById(classroom, ref.checkpointId);
    if (!checkpoint) return 'checkpoint_deleted';
    const record = checkpointService.getRecordForStudent(checkpoint, entry.__studentId);
    if (record?.reviewStatus !== 'complete') return 'review_not_complete';
    if (checkpointService.isLate(checkpoint, record)) return 'late_submission';
    return null; // genuinely eligible
  }
  if (ref.type === 'assignment_checkpoint') {
    const checkpoint = assignmentCheckpointService.getCheckpointById(classroom, ref.checkpointId);
    if (!checkpoint) return 'checkpoint_deleted';
    const record = assignmentCheckpointService.getRecordForStudent(checkpoint, entry.__studentId);
    if (record?.reviewStatus !== 'complete') return 'review_not_complete';
    if (assignmentCheckpointService.isLate(checkpoint, record)) return 'late_submission';
    return null; // genuinely eligible
  }
  if (ref.type === 'assignment_completion') {
    // No due-date/review concept at all (see
    // buildAssignmentCompletionWorkItemRef()'s own header comment) — the
    // ONLY concrete evidence this axis ever has is whether the tracked
    // completionStatus still genuinely reads 'done'.
    const assignment = assignmentService.getAssignmentById(classroom, ref.assignmentId);
    if (!assignment) return 'assignment_deleted';
    if (assignmentService.getCompletionStatus(assignment, entry.__studentId) !== 'done') return 'completion_status_not_done';
    return null; // genuinely eligible
  }
  return 'unrecognized_work_item_type'; // 'notebook' (legacy) and any unrecognized type: never eligible under the corrected rule
}

/**
 * Read-only audit across one already-loaded Classroom: every currently
 * ACTIVE (net >= 1) automatic Completion Star that is no longer
 * eligible under the corrected rule (never awarded/revoked/modified by
 * this function — purely a report), split into two buckets per explicit
 * product decision (see CONCRETE_VIOLATION_REASONS above):
 *   - `incorrectActiveStars`: backed by concrete, surviving evidence of
 *     a genuine rule violation.
 *   - `unverifiableActiveStars`: the underlying checkpoint was since
 *     deleted, so this audit cannot confirm either way — each entry
 *     here carries a `structuralLimitation` disclosure, never grounds
 *     for revocation on its own.
 * Each finding: `{ studentId, studentName, workItemRef, entryId,
 * awardedAt, reason[, structuralLimitation] }`. Safe to call repeatedly,
 * safe to call against a read-only snapshot — performs zero writes of
 * any kind, to any object it's given.
 */
export function auditCompletionStarsForClassroom(classroom) {
  const incorrectActiveStars = [];
  const unverifiableActiveStars = [];
  for (const team of classroom.teams || []) {
    for (const student of team.students || []) {
      const activeAutoEntries = new Map(); // workItemRef key -> { entry, net }
      for (const entry of student.history || []) {
        if (entry.kind !== 'points' || entry.source !== 'auto' || !entry.workItemRef) continue;
        const key = JSON.stringify(entry.workItemRef);
        const existing = activeAutoEntries.get(key) || { lastEntry: null, net: 0 };
        existing.net += entry.delta;
        existing.lastEntry = entry.delta > 0 ? entry : existing.lastEntry;
        activeAutoEntries.set(key, existing);
      }
      for (const { lastEntry, net } of activeAutoEntries.values()) {
        if (net < 1 || !lastEntry) continue; // not currently active
        const reason = resolveCompletionStarIneligibilityReason(classroom, { ...lastEntry, __studentId: student.id });
        if (!reason) continue; // genuinely eligible — never flagged
        const finding = {
          studentId: student.id,
          studentName: student.name,
          workItemRef: lastEntry.workItemRef,
          entryId: lastEntry.id,
          awardedAt: lastEntry.recordedAt,
          reason,
        };
        if (CONCRETE_VIOLATION_REASONS.has(reason)) {
          incorrectActiveStars.push(finding);
        } else {
          unverifiableActiveStars.push({ ...finding, structuralLimitation: STRUCTURAL_LIMITATIONS_BY_REASON[reason]() });
        }
      }
    }
  }
  return { incorrectActiveStars, unverifiableActiveStars };
}
