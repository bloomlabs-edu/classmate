/**
 * functions/src/studentTimelineProjection.js
 *
 * Deploy-boundary duplicate of exactly the one pure, self-contained
 * function `getStudentTimelineForLearnerEndpoint.js` needs from
 * js/services/studentEventService.js — getEventsForStudent(). Same
 * packaging-boundary reason as standingsProjection.js's own header
 * comment (Cloud Functions only packages functions/ itself).
 *
 * studentEventService.js's own getEventsForStudent() is already fully
 * self-contained (no imports of its own needed) — unlike that file's
 * other exports (markEventReadForCurrentStudent, etc.), which
 * dynamically import studentAuthService.js/
 * firestoreStudentEventReadStateRepository.js specifically because
 * those transitively touch the Firebase browser CDN. None of that
 * applies here: this file duplicates only the one read-only projection
 * function, verbatim, proven identical by
 * tests/functions/studentTimelineProjection.test.js (same parity-test
 * shape as standingsProjection.test.js).
 *
 * Also duplicates getEventCopyForViewer()'s 'self' branch only — the
 * ONLY viewer context this endpoint will ever need, since a learner can
 * only ever request their own timeline (see
 * getStudentTimelineForLearnerEndpoint.js: studentId is resolved from
 * the caller's own ACTIVE relationship, never accepted as input). The
 * 'teacher'/'peer' neutral-copy tables in the real
 * studentEventService.js are deliberately NOT duplicated — this
 * endpoint has no use for them and duplicating unused logic would be
 * duplication for its own sake, not for a real packaging need.
 */

/** Verbatim copy of studentEventService.js's getEventsForStudent() — this student's own event feed, newest first. */
export function getEventsForStudent(classroom, studentId) {
  return (classroom.studentEvents || [])
    .filter((event) => event.studentId === studentId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}
