/**
 * functions/src/assignmentsProjection.js
 *
 * Deploy-boundary duplicate of js/services/assignmentService.js,
 * js/services/assignmentCheckpointService.js, and
 * js/services/assignmentConfigService.js's own read-only helpers —
 * Cloud Functions only package `functions/`, not `js/`, so a real
 * import across that boundary isn't possible; same pattern every prior
 * endpoint's own *Projection.js file already uses. Parity-tested
 * directly against the real js/ source in
 * tests/functions/assignmentsProjection.test.js.
 *
 * Deliberately duplicates ONLY the read path js/services/
 * studentPortalDataService.js's own getAssignmentProgressForCurrentStudent()
 * already calls for a student's own Profile — getStudentAssignmentSummary(),
 * getAssignmentsForStudent(), getStudentCheckpointProgress(), and
 * getCompletionStatus(). Does NOT duplicate anything that WRITES
 * (setRating/setTeacherNote/setCompletionStatus/createNewAssignment/etc.)
 * — this endpoint is strictly read-only, matching this bridge's
 * established "no Firestore writes anywhere" convention.
 *
 * `classroom` below is always the real, already-fetched classroom
 * document (Admin SDK) — these functions never touch Firestore
 * themselves, exactly like their real js/ counterparts.
 */

function getCategoryById(classroom, categoryId) {
  const categories = classroom.assignmentConfig && Array.isArray(classroom.assignmentConfig.categories)
    ? classroom.assignmentConfig.categories
    : [];
  return categories.find((c) => c.id === categoryId) || null;
}

function listAspects(category) {
  return (category && category.aspects) || [];
}

function getRecordForAssignment(assignment, studentId) {
  return (assignment.records || []).find((r) => r.studentId === studentId) || null;
}

/** Verbatim duplicate of assignmentService.js's own getAssignmentCellStatus(). */
function getAssignmentCellStatus(category, record) {
  const aspects = listAspects(category);
  if (aspects.length === 0 || !record) return 'not_started';

  const ratings = aspects.map((aspect) => record.ratings?.[aspect.id]).filter(Boolean);
  if (ratings.length === 0) return 'not_started';
  if (ratings.length < aspects.length) return 'in_progress';
  return ratings.every((r) => r === 'met') ? 'complete' : 'needs_attention';
}

/** Verbatim duplicate of assignmentService.js's own getCompletionStatus(). */
function getCompletionStatus(assignment, studentId) {
  const record = getRecordForAssignment(assignment, studentId);
  return record?.completionStatus || 'not_recorded';
}

function listCheckpointsForAssignment(classroom, assignmentId) {
  return (classroom.assignmentCheckpoints || [])
    .filter((c) => c.assignmentId === assignmentId)
    .sort((a, b) => a.order - b.order);
}

function getCheckpointRecordForStudent(checkpoint, studentId) {
  return (checkpoint.records || []).find((r) => r.studentId === studentId) || null;
}

/** Verbatim duplicate of assignmentCheckpointService.js's own getStudentCheckpointProgress(). */
function getStudentCheckpointProgress(classroom, assignmentId, studentId) {
  const checkpoints = listCheckpointsForAssignment(classroom, assignmentId);
  if (checkpoints.length === 0) return { totalCount: 0, submittedCount: null, completeCount: null };

  const records = checkpoints.map((checkpoint) => getCheckpointRecordForStudent(checkpoint, studentId));
  return {
    totalCount: checkpoints.length,
    submittedCount: records.filter((r) => r?.submissionStatus === 'submitted').length,
    completeCount: records.filter((r) => r?.reviewStatus === 'complete').length,
  };
}

/**
 * Verbatim duplicate of assignmentService.js's own getAssignmentsForStudent()
 * — every Assignment this student has an actual record on (across every
 * category, classroom-wide, including past/closed ones — there is no
 * separate "historical" store; a record simply persists once it exists),
 * most-recently-updated first, the same sparse "nothing shown until
 * something real happened" convention the real service uses.
 */
function getAssignmentsForStudent(classroom, studentId) {
  return (classroom.assignments || [])
    .map((assignment) => ({ assignment, record: getRecordForAssignment(assignment, studentId) }))
    .filter(({ record }) => record !== null)
    .map(({ assignment, record }) => {
      const category = getCategoryById(classroom, assignment.categoryId);
      return { assignment, category, record, status: category ? getAssignmentCellStatus(category, record) : 'not_started' };
    })
    .sort((a, b) => new Date(b.record.updatedAt) - new Date(a.record.updatedAt));
}

/** Verbatim duplicate of assignmentService.js's own getStudentAssignmentSummary(). */
function getStudentAssignmentSummary(classroom, studentId) {
  const summary = { inProgressCount: 0, needsAttentionCount: 0, completeCount: 0 };
  getAssignmentsForStudent(classroom, studentId).forEach(({ status }) => {
    if (status === 'in_progress') summary.inProgressCount += 1;
    else if (status === 'needs_attention') summary.needsAttentionCount += 1;
    else if (status === 'complete') summary.completeCount += 1;
  });
  return summary;
}

export {
  getCategoryById,
  listAspects,
  getAssignmentCellStatus,
  getCompletionStatus,
  getStudentCheckpointProgress,
  getAssignmentsForStudent,
  getStudentAssignmentSummary,
};
