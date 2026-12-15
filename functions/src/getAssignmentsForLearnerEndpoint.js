/**
 * functions/src/getAssignmentsForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their own real, student-facing Assignments —
 * confirmed directly against js/services/studentPortalDataService.js's
 * own getAssignmentProgressForCurrentStudent() (the exact function
 * js/ui/student-portal/views/StudentProfileView.js's "Assignments"
 * section already calls), NOT the original Student Mode capability
 * audit's "no student consumer exists, either side" finding — that
 * finding is now stale; ClassMate's own Student Profile has since
 * gained a real Assignments tab. This endpoint computes NOTHING of its
 * own: every field comes from assignmentsProjection.js's verbatim
 * duplicate of the same real js/services/assignmentService.js /
 * assignmentCheckpointService.js functions that studentPortalDataService.js
 * itself already calls — never a second, competing assignment engine.
 *
 * WHAT "ASSIGNMENTS" ACTUALLY MEANS HERE, confirmed from real source,
 * not assumed: a per-category worksheet/activity
 * (title/description/givenDate/dueDate/conceptIds/resourceUrl), tracked
 * against each student via a StudentAssignmentRecord carrying THREE
 * independent axes — (1) per-aspect ratings (`not_yet`/`developing`/`met`,
 * rolled up into an overall cell status of not_started/in_progress/
 * needs_attention/complete), (2) a separate Done/Not Done/Not Recorded
 * `completionStatus` flag (which, on ClassMate's own side, drives an
 * automatic Completion Star — this endpoint only ever READS that flag,
 * never anything that could trigger one), and (3) AssignmentCheckpoint
 * submission/review progress (a separate sub-structure, same
 * submitted/reviewed shape as Notebook Checkpoints). All three axes are
 * returned; none are invented or collapsed into one another.
 *
 * "Historical" assignment records: there is no separate historical
 * store — a StudentAssignmentRecord simply persists once any of the
 * three axes above has ever been touched, whether the assignment is
 * still open or long past its due date. getAssignmentsForStudent()
 * returns every Assignment this student has ANY record on at all,
 * most-recently-updated first, which already includes everything
 * "historical" in this data model — there is nothing further to migrate
 * here, and inventing a second, separate historical endpoint would be
 * exactly the kind of duplicate engine this migration must not create.
 *
 * Follows the exact same trust model as every other endpoint: Learning
 * Hub ID-token verification, learnerProfileId ownership binding,
 * studentId resolved exclusively from the caller's own ACTIVE
 * learnerClassroomRelationships record, roster-membership confirmed,
 * then return ONLY this student's own assignment records — never
 * another student's. Like getAchievementEngineForLearner (and unlike
 * Recognition/Standings), this is inherently private per-student data,
 * not a classroom-wide leaderboard — the query itself is always scoped
 * to exactly one studentId's own records, by construction.
 *
 * NO FIRESTORE WRITES ANYWHERE — strictly a read. Never calls
 * setRating()/setTeacherNote()/setCompletionStatus() or anything else
 * that mutates a StudentAssignmentRecord.
 *
 * FAILS CLOSED, uniformly, for every failure category.
 *
 * NEVER logs: the bearer token, learnerProfileId, classroomId,
 * studentId, or any assignment/rating/completion data.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';
import { getAssignmentsForStudent, getStudentAssignmentSummary, getStudentCheckpointProgress, getCompletionStatus } from './assignmentsProjection.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'assignments_unavailable' });
const UNAUTHENTICATED = Object.freeze({ ok: false, error: 'unauthenticated' });
const INVALID_REQUEST = Object.freeze({ ok: false, error: 'invalid_request' });

const MAX_ID_LENGTH = 200;
const ALLOWED_BODY_FIELDS = ['learnerProfileId', 'classroomId'];

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function findStudentTeam(classroomData, studentId) {
  const teams = Array.isArray(classroomData?.teams) ? classroomData.teams : [];
  for (const team of teams) {
    const students = Array.isArray(team?.students) ? team.students : [];
    const found = students.find((student) => student && student.id === studentId);
    if (found) return team;
  }
  return null;
}

/** Field-by-field only, never a spread — and never the raw `record`/`category` objects, which may carry other students' data in shared arrays elsewhere in the model; only this student's own derived fields are ever projected. */
function projectAssignmentEntry(entry, studentId, classroomData) {
  return {
    assignmentId: entry.assignment.id,
    title: entry.assignment.title,
    description: entry.assignment.description,
    givenDate: entry.assignment.givenDate,
    dueDate: entry.assignment.dueDate,
    code: entry.assignment.code,
    categoryId: entry.assignment.categoryId,
    categoryName: entry.category ? entry.category.name : null,
    status: entry.status,
    completionStatus: getCompletionStatus(entry.assignment, studentId),
    ratings: entry.record.ratings || {},
    teacherNote: entry.record.teacherNote || null,
    updatedAt: entry.record.updatedAt,
    checkpointProgress: getStudentCheckpointProgress(classroomData, entry.assignment.id, studentId),
  };
}

/**
 * @param {object} params
 * @param {string|undefined} params.authorizationHeader
 * @param {unknown} params.body
 * @param {object} params.deps
 * @param {import('firebase-admin/firestore').Firestore} params.deps.adminDb
 * @param {(idToken: string) => Promise<string|null>} [params.deps.verifyLearningHubIdToken]
 * @param {(uid: string, learnerProfileId: string) => Promise<boolean>} [params.deps.verifyLearnerProfileOwnership]
 * @returns {Promise<{httpStatus: number, body: object}>}
 */
export async function handleGetAssignmentsForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetAssignmentsForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
  }
  const verifyIdToken = deps.verifyLearningHubIdToken ?? defaultVerifyLearningHubIdToken;
  const verifyOwnership = deps.verifyLearnerProfileOwnership ?? defaultVerifyLearnerProfileOwnership;

  if (typeof authorizationHeader !== 'string' || !authorizationHeader.startsWith('Bearer ')) {
    return { httpStatus: 401, body: UNAUTHENTICATED };
  }
  const idToken = authorizationHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    return { httpStatus: 401, body: UNAUTHENTICATED };
  }
  let verifiedUid = null;
  try {
    verifiedUid = await verifyIdToken(idToken);
  } catch {
    verifiedUid = null;
  }
  if (!verifiedUid) {
    return { httpStatus: 401, body: UNAUTHENTICATED };
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  if (Object.prototype.hasOwnProperty.call(body, 'studentId')) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  const hasOnlyAllowedFields = Object.keys(body).every((key) => ALLOWED_BODY_FIELDS.includes(key));
  if (!hasOnlyAllowedFields) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }
  const { learnerProfileId, classroomId } = body;
  if (!isBoundedString(learnerProfileId, MAX_ID_LENGTH) || !isBoundedString(classroomId, MAX_ID_LENGTH)) {
    return { httpStatus: 400, body: INVALID_REQUEST };
  }

  let ownsProfile = false;
  try {
    ownsProfile = await verifyOwnership(verifiedUid, learnerProfileId);
  } catch {
    ownsProfile = false;
  }
  if (!ownsProfile) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  let relationshipSnap;
  try {
    relationshipSnap = await deps.adminDb
      .collection('learnerClassroomRelationships')
      .doc(buildRelationshipId(learnerProfileId, classroomId))
      .get();
  } catch (err) {
    console.error('[getAssignmentsForLearner] relationship lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!relationshipSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const relationship = relationshipSnap.data();
  if (
    relationship.status !== RELATIONSHIP_STATUS.ACTIVE ||
    !relationship.studentId ||
    relationship.classroomId !== classroomId
  ) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  let classroomSnap;
  try {
    classroomSnap = await deps.adminDb.collection('classrooms').doc(classroomId).get();
  } catch (err) {
    console.error('[getAssignmentsForLearner] classroom lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!classroomSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const classroomData = classroomSnap.data();

  const studentTeam = findStudentTeam(classroomData, relationship.studentId);
  if (!studentTeam) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }

  const studentId = relationship.studentId;
  const summary = getStudentAssignmentSummary(classroomData, studentId);
  const entries = getAssignmentsForStudent(classroomData, studentId).map((entry) =>
    projectAssignmentEntry(entry, studentId, classroomData)
  );

  return {
    httpStatus: 200,
    body: {
      ok: true,
      summary,
      assignments: entries,
    },
  };
}
