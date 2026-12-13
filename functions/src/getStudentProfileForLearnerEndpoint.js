/**
 * functions/src/getStudentProfileForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their own real ClassMate Student Profile —
 * confirmed directly against js/ui/student-portal/views/StudentProfileView.js
 * and js/services/studentPortalDataService.js's own
 * getCurrentStudentProfile()/getAchievementBadgesForCurrentStudent()/
 * getAssignmentProgressForCurrentStudent()/getNotebookStatusForCurrentStudent() —
 * the exact four reads that real view already does in one Promise.all().
 * This endpoint computes NOTHING of its own beyond what
 * studentProfileProjection.js's verbatim duplicates provide; every other
 * section reuses an ALREADY-BUILT projection file directly — never a
 * second, competing computation:
 *   - Achievements -> achievementEngineProjection.js's summarizeStudentBadges()
 *     (the SAME function getAchievementEngineForLearnerEndpoint.js calls) —
 *     this is the leveled Achievement Engine ONLY, matching
 *     StudentProfileView.js's own Achievements section exactly (it does
 *     not render the legacy student.badges[] array as cards either —
 *     that legacy count only ever appears as the "Badges Earned" stat
 *     chip below, never duplicated here).
 *   - Notebooks -> notebookStatusProjection.js's getNotebookStatusForStudent()
 *     (the SAME function getNotebookObligationsForLearnerEndpoint.js calls).
 *   - Assignments -> assignmentsProjection.js's getStudentAssignmentSummary()/
 *     getAssignmentsForStudent()/getStudentCheckpointProgress()/
 *     getCompletionStatus() (the SAME functions getAssignmentsForLearnerEndpoint.js
 *     calls).
 *   - Recent Recognition -> studentTimelineProjection.js's getEventsForStudent(),
 *     sliced to 3 — confirmed from real source this is NOT Recognition
 *     Wall category data at all, but the student's own recent event
 *     feed (the exact same source getStudentTimelineForLearnerEndpoint.js
 *     reads), just a shorter list. This corrects an assumption from the
 *     planning audit that "Recent Recognition" meant Recognition Wall
 *     winners — it does not.
 *
 * ARCHITECTURE DECISION (one aggregating endpoint, not separate reads):
 * considered returning only the genuinely-new fields (bucket/6-stat/
 * weekly graph) and leaving Learning Hub's Profile screen to separately
 * call the already-built Achievements/Assignments/Notebook/Timeline
 * endpoints itself. Rejected: StudentProfileView.js's own real behavior
 * already treats all of this as ONE cohesive screen (its own Promise.all
 * fetches all four pieces together for one render), and Learning Hub's
 * Profile screen would otherwise need to orchestrate 4+ separate round
 * trips through 4+ separate LH-side proxies just to paint one screen.
 * This endpoint is ADDITIVE — the narrower, already-shipped endpoints
 * (My Notebook, My Achievements, My Standings/Timeline/Recognition) are
 * untouched and remain independently useful for the screens that only
 * need one piece.
 *
 * Follows the exact same trust model as every other endpoint: Learning
 * Hub ID-token verification, learnerProfileId ownership binding,
 * studentId resolved exclusively from the caller's own ACTIVE
 * learnerClassroomRelationships record, roster-membership confirmed,
 * then return ONLY this student's own profile — never another
 * student's. NO FIRESTORE WRITES ANYWHERE. FAILS CLOSED uniformly.
 * NEVER logs the bearer token or any identifying/profile data.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';
import { getNotebookStatusForStudent } from './notebookStatusProjection.js';
import { getStudentAssignmentSummary, getAssignmentsForStudent, getStudentCheckpointProgress, getCompletionStatus } from './assignmentsProjection.js';
import { getEventsForStudent } from './studentTimelineProjection.js';
import { getStarsInRange } from './recognitionProjection.js';
import { summarizeStudentBadges } from './achievementEngineProjection.js';
import {
  getTotalPositivePoints,
  getTotalNegativePoints,
  getNetPoints,
  getBestActiveStreakAcrossNotebooks,
  getWeeklyNetPoints,
  getBiggestClimb,
} from './studentProfileProjection.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'profile_unavailable' });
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
    if (found) return { team, student: found };
  }
  return null;
}

/** Field-by-field only, never a spread. Mirrors exactly what StudentProfileView.js's own Achievements section renders — nothing more. */
function projectBadgeSummary(summary) {
  return {
    family: summary.definition.family,
    recognitionType: summary.definition.recognitionType,
    title: summary.definition.title,
    theme: summary.definition.theme,
    level: summary.level,
  };
}

/** Field-by-field only, never a spread, never the raw record/category objects — matches getAssignmentsForLearnerEndpoint.js's own projectAssignmentEntry() exactly. */
function projectAssignmentEntry(entry, studentId, classroomData) {
  return {
    assignmentId: entry.assignment.id,
    title: entry.assignment.title,
    dueDate: entry.assignment.dueDate,
    givenDate: entry.assignment.givenDate,
    categoryName: entry.category ? entry.category.name : null,
    status: entry.status,
    completionStatus: getCompletionStatus(entry.assignment, studentId),
    checkpointProgress: getStudentCheckpointProgress(classroomData, entry.assignment.id, studentId),
  };
}

/** Field-by-field only, never a spread — a student's own recent event, as StudentProfileView.js's own Recent Recognition section renders it. */
function projectRecentEvent(event) {
  return {
    id: event.id,
    type: event.type,
    title: event.title,
    message: event.message,
    createdAt: event.createdAt,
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
export async function handleGetStudentProfileForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetStudentProfileForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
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
    console.error('[getStudentProfileForLearner] relationship lookup failed, failing closed:', err && err.message);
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
    console.error('[getStudentProfileForLearner] classroom lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  if (!classroomSnap.exists) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const classroomData = classroomSnap.data();

  const found = findStudentTeam(classroomData, relationship.studentId);
  if (!found) {
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const { team, student } = found;
  const studentId = relationship.studentId;

  let eventsSnap;
  try {
    eventsSnap = await deps.adminDb.collection('classrooms').doc(classroomId).collection('achievementEvents').get();
  } catch (err) {
    console.error('[getStudentProfileForLearner] achievement events lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const studentAchievementEvents = eventsSnap.docs.map((doc) => doc.data()).filter((event) => event.studentId === studentId);

  const notebookStatus = getNotebookStatusForStudent(classroomData, studentId);
  const assignmentSummary = getStudentAssignmentSummary(classroomData, studentId);
  const assignmentEntries = getAssignmentsForStudent(classroomData, studentId).map((entry) =>
    projectAssignmentEntry(entry, studentId, classroomData)
  );
  const badges = summarizeStudentBadges(studentAchievementEvents).map(projectBadgeSummary);
  const recentEvents = getEventsForStudent(classroomData, studentId).slice(0, 3).map(projectRecentEvent);

  return {
    httpStatus: 200,
    body: {
      ok: true,
      profile: {
        name: student.name,
        classroomName: classroomData.classroomName || null,
        groupName: team.isUngrouped ? null : team.name,
        bucket: student.bucket,
        netScore: getNetPoints(student),
        totalStars: getTotalPositivePoints(student),
        negativePoints: getTotalNegativePoints(student),
        badgeCount: (student.badges || []).length,
        currentStreak: getBestActiveStreakAcrossNotebooks(classroomData, studentId),
        biggestClimb: getBiggestClimb(classroomData, studentId, getStarsInRange),
        weeklyNetPoints: getWeeklyNetPoints(classroomData, studentId, getStarsInRange),
      },
      achievementBadges: badges,
      notebookStatus,
      assignments: { summary: assignmentSummary, entries: assignmentEntries },
      recentEvents,
    },
  };
}
