/**
 * functions/src/getAchievementEngineForLearnerEndpoint.js
 *
 * The trusted, read-only endpoint Learning Hub's own backend calls to
 * show a signed-in learner their own leveled Badge & Achievement Engine
 * summary — a genuinely different system from getAchievementsForLearner
 * (which surfaces `student.badges[]`, the older teacher-awarded
 * free-text array). This endpoint computes NOTHING of its own: every
 * number comes from achievementEngineProjection.js's verbatim duplicate
 * of js/services/achievementEngine.js's own summarizeStudentBadges(),
 * fed this student's own real Achievement Events — never a second,
 * competing achievement engine.
 *
 * WHY A SEPARATE ENDPOINT, NOT AN EXTENSION OF getAchievementsForLearner
 * (considered explicitly, not defaulted to): confirmed directly against
 * js/services/achievementService.js's own header comment and
 * js/config/badgeDefinitions.js's own header comment — these are two
 * structurally unrelated systems that happen to both be called
 * "achievements"/"badges" in casual conversation. `student.badges[]` is
 * a plain free-text array, written directly by a teacher action, no
 * levels, no catalog, no history. This engine's badges are persisted
 * Achievement Events (one per award, in a dedicated subcollection),
 * deterministic-id and idempotent, with a real catalog
 * (family+recognitionType), levels (a derived count of events, never a
 * stored counter), visual stages, and progression milestones. Folding
 * them together would conflate two systems the real app's own source
 * code keeps structurally distinct, and getAchievementsForLearner's own
 * existing response shape (`{id, label, earnedOn}`) has no field for
 * level/stage/history at all.
 *
 * PERSISTENT VS. DYNAMIC: Achievement Events themselves ARE persisted
 * (classrooms/{id}/achievementEvents, one per award, deterministic id —
 * see js/repositories/firestoreClassroomRepository.js's own
 * saveAchievementEvent()/listAchievementEvents()). The level/stage/
 * nextMilestone a learner sees is NEVER itself stored — summarizeStudentBadges()
 * derives it fresh, every call, from this student's own events (a plain
 * count), confirmed directly against js/services/achievementEngine.js's
 * own summarizeStudentBadges() header comment ("never a separately-stored
 * counter").
 *
 * Follows the exact same trust model as every other endpoint in this
 * bridge: authenticate the caller's own Learning Hub ID token, bind the
 * claimed learnerProfileId to that identity via the cross-project
 * ownership check, resolve studentId exclusively from the caller's own
 * ACTIVE learnerClassroomRelationships record (never accepted as a
 * request input), confirm the student is still really on this
 * classroom's roster, then return ONLY this student's own badge
 * summary — never another student's. Unlike Recognition Wall/Standings
 * (which are classroom-wide leaderboards by design), a student's own
 * Achievement Events are confirmed, directly against the real Firestore
 * rule guarding this collection (`allow read ... if request.auth.uid in
 * memberUids` — teacher-only, no student read path exists in ClassMate
 * itself today), to be private, per-student data with no live
 * classroom-wide-visible precedent to mirror — so this endpoint is
 * strictly narrower than Recognition/Standings: it never returns any
 * other student's events, by construction (the query itself is always
 * scoped to exactly one studentId, server-resolved).
 *
 * NO FIRESTORE WRITES ANYWHERE — strictly a read. Never awards, never
 * touches buildEventsForCycle()/awardForCycle().
 *
 * FAILS CLOSED, uniformly, for every failure category — matches this
 * bridge's established anti-oracle convention.
 *
 * NEVER logs: the bearer token, learnerProfileId, classroomId, studentId,
 * or any badge/level data.
 */
import { verifyLearningHubIdToken as defaultVerifyLearningHubIdToken } from './learningHubAuth.js';
import { verifyLearnerProfileOwnership as defaultVerifyLearnerProfileOwnership } from './learnerProfileOwnership.js';
import { buildRelationshipId, RELATIONSHIP_STATUS } from './learnerVerification/learnerConnectionShared.js';
import { summarizeStudentBadges } from './achievementEngineProjection.js';

const GENERIC_FAILURE = Object.freeze({ ok: false, error: 'achievement_engine_unavailable' });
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

/** Field-by-field only, never a spread. Mirrors the shape summarizeStudentBadges() itself returns, minus nothing — every field here is something js/ui/views/StudentProfileView.js's own Achievements section already renders. */
function projectBadgeSummary(summary) {
  return {
    family: summary.definition.family,
    recognitionType: summary.definition.recognitionType,
    title: summary.definition.title,
    description: summary.definition.description,
    icon: summary.definition.icon,
    theme: summary.definition.theme,
    level: summary.level,
    stage: summary.stage ? { id: summary.stage.id, label: summary.stage.label } : null,
    nextMilestone: summary.nextMilestone,
    firstEarnedAt: summary.firstEarnedAt,
    lastEarnedAt: summary.lastEarnedAt,
    historyCount: summary.history.length,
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
export async function handleGetAchievementEngineForLearnerRequest({ authorizationHeader, body, deps }) {
  if (!deps || !deps.adminDb) {
    throw new Error('handleGetAchievementEngineForLearnerRequest requires deps.adminDb (ClassMate\'s own Firestore Admin instance)');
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
    console.error('[getAchievementEngineForLearner] relationship lookup failed, failing closed:', err && err.message);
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
    console.error('[getAchievementEngineForLearner] classroom lookup failed, failing closed:', err && err.message);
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

  // Every Achievement Event for THIS classroom, filtered down to only
  // this server-resolved student's own — never another student's,
  // matching js/services/achievementService.js's own listEventsForStudent()
  // exactly (fetch-all-then-filter, same established convention this
  // repository has never needed a where() query for — see that file's
  // own header comment).
  let eventsSnap;
  try {
    eventsSnap = await deps.adminDb
      .collection('classrooms')
      .doc(classroomId)
      .collection('achievementEvents')
      .get();
  } catch (err) {
    console.error('[getAchievementEngineForLearner] achievement events lookup failed, failing closed:', err && err.message);
    return { httpStatus: 200, body: GENERIC_FAILURE };
  }
  const studentEvents = eventsSnap.docs
    .map((doc) => doc.data())
    .filter((event) => event.studentId === relationship.studentId);

  const badges = summarizeStudentBadges(studentEvents).map(projectBadgeSummary);

  return {
    httpStatus: 200,
    body: {
      ok: true,
      badges,
    },
  };
}
