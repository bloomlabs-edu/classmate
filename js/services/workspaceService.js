/**
 * services/workspaceService.js
 *
 * Orchestrates the Workspace: loading every classroom a teacher belongs
 * to from Firestore in real time, creating/updating/deleting them, and
 * migrating existing data forward exactly once per account. This is the
 * module the UI/router layer talks to for anything workspace- or
 * classroom-level — it never touches Firestore directly, only the
 * repository contract (see repositories/classroomRepository.js).
 *
 * Architecture: UI -> workspaceService (here) -> repository -> Firestore.
 *
 * SHARED CLASSROOMS (this phase): a teacher's classrooms are no longer
 * "their own collection" — each classroom is one shared document any
 * member can read/write, and a teacher's *list* of accessible classrooms
 * is a separate pointer collection (users/{uid}/classroomRefs). So this
 * file now runs a "listener of listeners":
 *   1. One live listener on the teacher's classroomRefs (which
 *      classrooms am I a member of right now?).
 *   2. As that list changes, open or close one live listener per
 *      classroom document referenced — never more than the teacher
 *      actually belongs to, never a duplicate of the same document.
 * Every mutation still updates the in-memory copy immediately (instant
 * UI), then fires an async, incremental write for just the one
 * classroom that changed.
 */

import { LEGACY_STORAGE_KEY } from '../config/appConfig.js';
import { localStorageAdapter } from '../storage/localStorageAdapter.js';
import { firestoreClassroomRepository as repository } from '../repositories/firestoreClassroomRepository.js';
import * as classroomService from './classroomService.js';
import * as memberService from './memberService.js';
import { MEMBER_ROLES } from '../config/memberRoles.js';
import * as notificationService from './notificationService.js';
import { NOTIFICATION_CATEGORIES } from '../config/notificationCategories.js';
import { logPersistenceEvent } from './persistenceLogger.js';
import * as workspaceCoordinator from './workspaceCoordinator.js';
import { createSaveStateMachine } from './classroomSaveStateMachine.js';
import * as studentJoinService from './studentJoinService.js';
import * as studentAuthService from './studentAuthService.js';
import * as studentDeviceService from './studentDeviceService.js';
import * as classroomJoinByCodeService from './classroomJoinByCodeService.js';

/**
 * The four fields now being migrated to the Admin-SDK-only
 * `classrooms/{id}/secrets/main` subcollection (see firestore.rules'
 * own comment on that subcollection and
 * functions/src/shared/classroomSecrets.js). Defense in depth, client
 * side: even though the parent classroom document still legitimately
 * carries these fields for now (this release is additive, not a
 * cutover — see that subcollection's own comment), getClassroomOnce()
 * below strips them before handing the result to ANY caller, so no
 * client code path — teacher or student — can come to depend on
 * reading them from here, even while the legacy embedded fields still
 * exist on the server. A teacher's own Settings/Student Access screens
 * continue to see these fields exactly as before via the live
 * `subscribeToClassroom()` subscription, which this stripping does not
 * touch — only this one-time-read path.
 */
const CLASSROOM_SECRET_FIELDS = ['classroomJoinCode', 'classroomStudentJoinCode', 'deviceResetPin', 'visitorAccessCode'];

function stripClassroomSecrets(classroom) {
  if (!classroom) return classroom;
  const stripped = { ...classroom };
  for (const field of CLASSROOM_SECRET_FIELDS) {
    delete stripped[field];
  }
  return stripped;
}

let onChangeCallback = null;
let unsubscribeRefs = null;
const classroomSubscriptions = new Map(); // classroomId -> unsubscribe fn

// Every currently in-flight classroom write, tracked so sign-out can
// wait for all of them to actually settle (success or failure) before
// tearing down the session — see flushPendingSaves() below. Without
// this, save() being fire-and-forget (by design, for instant UI —
// see persistClassroom()'s own comment) meant nothing anywhere ever
// waited for a write to truly finish before a teacher could sign out
// mid-write, a real, reproducible-in-principle gap this closes
// directly rather than papering over with a UI warning.
const pendingSaves = new Set();

/**
 * Temporary explicit-Save workflow state — per explicit product
 * decision, while classroom persistence (especially Subjects) is
 * being stabilized. Deliberately separate from the fire-and-forget
 * autosave path above (persistClassroom/save()), which stays exactly
 * as it was for anything not yet routed through markDirty()/
 * saveExplicitly() below.
 *
 * Per classroom id: { status: 'clean' | 'dirty' | 'saving' | 'saved' | 'failed', error }.
 * 'clean' (the default, for any classroom id never seen here) means
 * no local mutation has happened yet this session that hasn't been
 * explicitly saved — not "we've confirmed nothing changed," just "we
 * have no reason to believe anything did."
 */
const saveStateMachine = createSaveStateMachine();
let saveStateChangeCallback = null;

// Every transition — whether via setSaveState() below or markDirty()
// (which itself transitions to 'dirty') — notifies through here, so
// the UI's own onSaveStateChange() subscriber (see
// ui/views/LearningManagementView.js) fires for both.
saveStateMachine.onChange((classroomId, state) => {
  saveStateChangeCallback?.(classroomId, state);
});

/**
 * Whether a classroom's own working copy is safe to overwrite with an
 * incoming server snapshot right now — a named policy decision, not a
 * raw status check inlined at each call site, specifically so a
 * future condition (a modal dialog editing this classroom, inline
 * editing, a drag operation in progress) can extend this one decision
 * point later without changing anything about how snapshots actually
 * flow through this file.
 *
 * Today: 'clean' or 'saved'. Deliberately not *only* 'clean' —
 * saveExplicitly() leaves a classroom's status at 'saved' indefinitely
 * (so "\u2713 Changes saved" keeps showing until the next edit, not
 * just for an instant); treating only 'clean' as safe would defer
 * every snapshot forever after the very first successful save,
 * including that save's own echo back from the server. Both 'clean'
 * and 'saved' represent the same real thing this function actually
 * cares about: no known discrepancy between the working copy and the
 * server right now.
 */
export function getSaveState(classroomId) {
  return saveStateMachine.getSaveState(classroomId);
}

export function canApplyIncomingServerState(classroomId) {
  return saveStateMachine.canApplyIncomingServerState(classroomId);
}

export function setSaveState(classroomId, status, error = null) {
  const previousStatus = getSaveState(classroomId).status;
  logPersistenceEvent(`Save state transition: ${previousStatus} \u2192 ${status}`, { classroomId });
  const deferredSnapshot = saveStateMachine.setSaveState(classroomId, status, error);
  if (deferredSnapshot) applyIncomingSnapshot(classroomId, deferredSnapshot);
}

/**
 * The one place an incoming server snapshot actually lands in this
 * app's in-memory state — used both for a snapshot applied
 * immediately (see subscribeToClassroom() below) and a previously
 * deferred one applied once safe (see setSaveState() above, and
 * services/classroomSaveStateMachine.js's own reconcilePendingSnapshot()).
 * Updates the canonical in-memory classroom, then hands off
 * to whichever active workspace is showing it (see
 * services/workspaceCoordinator.js) — falling back to this file's own
 * onChangeCallback (today's renderRoute()-triggering path) only when
 * nobody is actively viewing this classroom right now.
 */
function applyIncomingSnapshot(classroomId, classroomData) {
  classroomService.upsertClassroom(classroomData);
  const wasHandledByActiveWorkspace = workspaceCoordinator.notifyActiveWorkspace(classroomId, classroomData);
  console.log('[STATE-LISTENER] applyIncomingSnapshot: classroomService.upsertClassroom() has REPLACED the array entry for this classroom with a new object', {
    wasHandledByActiveWorkspace,
    fallingBackToOnChangeCallback: !wasHandledByActiveWorkspace,
  });
  if (!wasHandledByActiveWorkspace) {
    onChangeCallback?.();
  }
}

/** The one active subscriber to save-state changes — matches this file's own existing single-callback convention (see onChangeCallback above) for the same reason: one workspace UI showing at a time. */
export function onSaveStateChange(callback) {
  saveStateChangeCallback = callback;
}

/**
 * Call after any in-place classroom mutation that should be protected
 * from an incoming stale snapshot until it's saved — originally just
 * the explicit-Save Subject workflow (see ui/components/AddSubjectModal.js's
 * onSubjectAdded/onRemoveSubject/etc.), now also every other Learning
 * Management mutation that autosaves immediately instead of waiting
 * for a manual "Save Changes" click (see
 * ui/views/LearningManagementView.js's onCreateUnit/onCreateConcept
 * and friends) — either way, the actual no-downgrade-during-'saving'
 * rule and the defer-a-stale-snapshot-until-safe behavior live in
 * services/classroomSaveStateMachine.js now; this is a thin,
 * logged wrapper around it.
 */
export function markDirty(classroomId) {
  logPersistenceEvent('markDirty() called', { classroomId });
  saveStateMachine.markDirty(classroomId);
}

/** True while any classroom's explicit save is currently in flight — the gate services/authService.js's caller (see main.js's handleSignOut) checks before letting sign-out proceed uninterrupted. */
export function isAnySaveInProgress() {
  return saveStateMachine.isAnySaveInProgress();
}

/**
 * The explicit "Save Changes" action — genuinely awaited by its
 * caller, unlike save()'s own fire-and-forget shape above. Sets
 * 'saving' immediately, logs every stage (see
 * services/persistenceLogger.js), and resolves only once the real
 * write has actually settled — this is the one function in this file
 * a caller can rely on to mean "this classroom's current in-memory
 * state is now durably on the server" when it resolves successfully.
 * Rethrows on failure so the caller's own UI can show "Save failed" —
 * this workflow's entire purpose is never silently swallowing a
 * failed write the way the old autosave path could.
 */
export async function saveExplicitly(classroom) {
  logPersistenceEvent('Save started', { classroomId: classroom.id });
  setSaveState(classroom.id, 'saving');
  try {
    await repository.saveClassroom(classroom);
    setSaveState(classroom.id, 'saved');
    logPersistenceEvent('Save completed', { classroomId: classroom.id });
  } catch (error) {
    setSaveState(classroom.id, 'failed', error);

    // Raw, unwrapped exception logging — the object-argument form Chrome
    // collapses as "▶ Object" wasn't visible enough on its own; these
    // print directly, no expansion needed. This is workspaceService.js's
    // own saveExplicitly() — the caller of repository.saveClassroom().
    // If the actual throw happened inside doc() or setDoc() themselves,
    // firestoreClassroomRepository.js's own saveClassroom() now logs
    // that distinctly, before this catch ever sees it re-thrown here.
    console.error('[workspaceService] saveExplicitly() caught an error from repository.saveClassroom():');
    console.error(error);
    console.error(error.name);
    console.error(error.code);
    console.error(error.message);
    console.error(error.stack);

    logPersistenceEvent('Save failed', {
      classroomId: classroom.id,
      errorName: error?.name,
      errorCode: error?.code,
      errorMessage: error?.message,
      errorStack: error?.stack,
    });
    throw error;
  }
}

/**
 * Migrates any classroom that isn't in the shared model yet to
 * classrooms/{id} + a classroomRefs pointer, adding ownership/membership
 * fields but changing nothing else about the classroom's content.
 * Covers whichever earlier location this teacher's data might still be
 * sitting in:
 *   - Sprint 5's per-owner cloud location (teachers/{uid}/classrooms),
 *     checked first; or, only if that's empty,
 *   - this device's pre-Sprint-5 local-only data (localStorage), for
 *     anyone who somehow never opened the app between those updates.
 * Guarded by a Firestore transaction (services/workspaceService.js's
 * repository.claimMigration), not localStorage, so two devices signing
 * in around the same time can't both run this and duplicate the upload.
 *
 * De-duplicated per uid at this level too, not just inside
 * claimMigration(): claimMigration() only protects its own transaction
 * from running twice, but if this whole function ran twice concurrently
 * for the same uid, both calls would still see the transaction resolve
 * to the same "you claimed it" result and both would re-run the legacy
 * import loop below, duplicating classroom writes. Two overlapping
 * calls for one uid happen in production when the auth-state listener
 * fires more than once for a single sign-in (see
 * services/authService.js's own diagnostic logging) — the fix is to
 * only ever run one migration per uid at a time and let a second,
 * overlapping caller just await the first's outcome.
 */
const migrationsInFlight = new Map(); // uid -> in-flight Promise

function migrateToSharedClassroomsIfNeeded(uid, displayName) {
  if (migrationsInFlight.has(uid)) return migrationsInFlight.get(uid);

  const migrationPromise = runMigration(uid, displayName).finally(() => migrationsInFlight.delete(uid));
  migrationsInFlight.set(uid, migrationPromise);
  return migrationPromise;
}

async function runMigration(uid, displayName) {
  const claimed = await repository.claimMigration(uid);
  if (!claimed) return; // already migrated (by this device or another)

  let legacyClassrooms = await repository.getLegacyClassroomsOnce(uid);
  let cameFromLegacyCloud = legacyClassrooms.length > 0;

  if (!cameFromLegacyCloud) {
    const legacyLocalData = localStorageAdapter.get(LEGACY_STORAGE_KEY);
    legacyClassrooms = Array.isArray(legacyLocalData?.classrooms) ? legacyLocalData.classrooms : [];
  }

  for (const legacyClassroom of legacyClassrooms) {
    const migrated = { ...legacyClassroom };
    delete migrated.administrators;
    delete migrated.teachers;
    migrated.ownerUid = uid;
    migrated.members = {};
    migrated.memberUids = [];
    memberService.addMember(migrated, uid, MEMBER_ROLES.OWNER, displayName);

    // eslint-disable-next-line no-await-in-loop
    await repository.createClassroomWithOwner(migrated, uid);
  }

  if (cameFromLegacyCloud) {
    // Clean up the legacy cloud location now that everything found
    // there has a shared home. (Nothing to clean up if the data came
    // from localStorage instead — that key is simply never read again,
    // since this migration is now permanently marked complete for this
    // account via the transaction above.)
    await Promise.all(legacyClassrooms.map((classroom) => repository.deleteLegacyClassroom(uid, classroom.id)));
  }
}

function subscribeToClassroom(classroomId) {
  if (classroomSubscriptions.has(classroomId)) return;

  let hasLoggedLoad = false;

  const unsubscribe = repository.subscribeToClassroom(
    classroomId,
    (classroomData) => {
      if (classroomData) {
        if (!hasLoggedLoad) {
          hasLoggedLoad = true;
          logPersistenceEvent('Classroom loaded', { classroomId });
        }
        console.log('[STATE-LISTENER] fired — classrooms/' + classroomId, {
          timestamp: new Date().toISOString(),
          willApplyImmediately: canApplyIncomingServerState(classroomId),
          teams: classroomData.teams?.map((team) => ({
            name: team.name,
            total: team.students.reduce((sum, s) => sum + s.score, 0),
            students: team.students.map((s) => ({ id: s.id, name: s.name, score: s.score })),
          })),
        });
        if (canApplyIncomingServerState(classroomId)) {
          console.log('[STATE-LISTENER] applying — this REPLACES the classroom object in classroomService\u2019s own array; if TrackerView still holds the OLD object reference, this alone will not update the screen, but the NEXT getClassroomById() call will return this new object');
          applyIncomingSnapshot(classroomId, classroomData);
        } else {
          console.log('[STATE-LISTENER] deferred (not applied right now) \u2014 the classroom object in memory is genuinely untouched by this particular snapshot');
          // Not safe to apply right now (unsaved local work — see
          // canApplyIncomingServerState()'s own reasoning) — deferred,
          // not discarded. Only the newest deferred snapshot is ever
          // kept; an older one simply gets replaced here, never
          // queued, since only the most current server state is worth
          // reconciling once it's safe to.
          // Stored as this classroom's own deferred snapshot inside
          // saveStateMachine — canApplyIncomingServerState() already
          // told us this exact snapshot isn't safe to apply yet, so
          // this call takes that same "not safe right now" path
          // itself and simply records it, to be reconciled the next
          // time setSaveState()/markDirty() makes this classroom safe
          // again (see classroomSaveStateMachine.js's own
          // reconcilePendingSnapshot()).
          saveStateMachine.receiveSnapshot(classroomId, classroomData);
        }
      } else {
        // The document is gone, or this teacher lost access to it —
        // applies immediately regardless of save state, unlike a
        // normal update: there is no "local working copy" to protect
        // once the document itself no longer exists for this teacher.
        classroomService.removeClassroomFromMemory(classroomId);
        onChangeCallback?.();
      }
    },
    (error) => {
      console.error(`[workspaceService] Error listening to classroom ${classroomId}:`, error);
    }
  );

  classroomSubscriptions.set(classroomId, unsubscribe);
}

function unsubscribeFromClassroom(classroomId) {
  classroomSubscriptions.get(classroomId)?.();
  classroomSubscriptions.delete(classroomId);
  classroomService.removeClassroomFromMemory(classroomId);
  saveStateMachine.clearClassroom(classroomId);
}

function unsubscribeFromAllClassrooms() {
  classroomSubscriptions.forEach((unsubscribe) => unsubscribe());
  classroomSubscriptions.clear();
}

function persistClassroom(classroom) {
  if (!classroom) return;
  const writePromise = repository.saveClassroom(classroom).catch((error) => {
    console.error('[workspaceService] persistClassroom() caught an error from repository.saveClassroom():');
    console.error(error);
    console.error(error.name);
    console.error(error.code);
    console.error(error.message);
    console.error(error.stack);
    logPersistenceEvent('Autosave failed', {
      classroomId: classroom.id,
      errorName: error?.name,
      errorCode: error?.code,
      errorMessage: error?.message,
      errorStack: error?.stack,
    });
  });
  pendingSaves.add(writePromise);
  writePromise.finally(() => pendingSaves.delete(writePromise));
}

/**
 * Waits for every classroom write currently in flight to actually
 * settle (successfully or not) — call this before signing out (see
 * services/authService.js's signOutUser(), or whatever orchestrates
 * sign-out at the UI layer) so a save triggered moments earlier
 * genuinely finishes reaching the server first, rather than racing an
 * auth-session teardown that could otherwise interrupt or invalidate
 * it mid-flight. A no-op, resolving immediately, when nothing is
 * pending.
 */
export async function flushPendingSaves() {
  await Promise.allSettled(Array.from(pendingSaves));
}

/**
 * Call once per sign-in, with the teacher's uid and display name (their
 * safe profile — see services/authService.js). Subscribes to their
 * classroomRefs immediately, opening/closing one classroom listener per
 * reference as that list changes; `onChange` fires every time anything
 * in the in-memory classroom list changes — a ref appearing/
 * disappearing, or any classroom document updating, from this device or
 * another — so the caller can re-render without the user ever needing
 * to refresh.
 *
 * The one-time legacy-data migration (each stage a no-op after the
 * first time) runs in the background rather than being awaited here —
 * it used to block this function, and by extension the whole app shell
 * (see main.js's `workspaceLoading` gate), on a rare, non-critical
 * bootstrap step. A teacher who has nothing left to migrate (the
 * overwhelming majority of sign-ins) paid no real cost for that, but it
 * meant any hiccup in that one background operation — including a
 * genuine Firestore SDK fault, not just a network error — could keep
 * the whole app stuck on a loading screen or surface as an unhandled
 * rejection. Migration failures are still logged loudly, never
 * swallowed; they simply don't block classroomRefs from loading, and
 * they self-heal next launch since claimMigration()'s transaction only
 * marks an account migrated once it actually completes.
 */
export async function initForUser(uid, displayName, onChange, onError) {
  logPersistenceEvent('workspaceService.initForUser() executing', { uid });
  stopListening();
  onChangeCallback = onChange;

  migrateToSharedClassroomsIfNeeded(uid, displayName).catch((error) => {
    console.error('[workspaceService] Legacy-data migration failed (will retry next launch):', error);
    logPersistenceEvent('Legacy-data migration failed', {
      uid,
      errorName: error?.name,
      errorCode: error?.code,
      errorMessage: error?.message,
    });
  });

  unsubscribeRefs = repository.subscribeToClassroomRefs(
    uid,
    (refs) => {
      const currentIds = new Set(refs.map((ref) => ref.classroomId));

      for (const classroomId of Array.from(classroomSubscriptions.keys())) {
        if (!currentIds.has(classroomId)) unsubscribeFromClassroom(classroomId);
      }
      currentIds.forEach((classroomId) => subscribeToClassroom(classroomId));

      onChangeCallback?.();
    },
    (error) => {
      console.error('[workspaceService] classroomRefs subscription error:', error);
      onError?.(error);
    }
  );
}

/** Call on sign-out. Stops every listener and clears the in-memory workspace. */
export function stopListening() {
  logPersistenceEvent('stopListening() executing', { classroomsCleared: classroomService.listClassrooms().length });
  unsubscribeRefs?.();
  unsubscribeRefs = null;
  unsubscribeFromAllClassrooms();
  onChangeCallback = null;
  classroomService.clearAllClassrooms();
}

export function getState() {
  return { classrooms: classroomService.listClassrooms() };
}

export function getClassroomById(id) {
  return classroomService.getClassroomById(id);
}

/**
 * True once this classroom id has an active Firestore listener open
 * (see subscribeToClassroom() above) — set synchronously, for every
 * ref this teacher has, the moment the classroomRefs list itself
 * arrives, well before that classroom's own first document snapshot
 * necessarily has. This is what lets a caller (see main.js's
 * CLASSROOM_ROUTE_NAMES guard) tell "this classroom is real and just
 * hasn't loaded into memory yet" (subscribed, getClassroomById() still
 * null) apart from "this teacher has no ref to this classroom id at
 * all" (never subscribed) — the exact distinction a refresh/deep-link
 * landing directly on a classroom-scoped route needs, instead of
 * treating both cases as "not found."
 */
export function hasClassroomSubscription(classroomId) {
  return classroomSubscriptions.has(classroomId);
}

/**
 * A direct, one-time Firestore read by classroomId — distinct from
 * getClassroomById() above, which reads from the teacher-side
 * subscription cache (classroomService.listClassrooms()) that a
 * student device never populates. Used by
 * services/studentPortalDataService.js and other student-portal call
 * sites, the same way this always read directly via the repository
 * rather than the cache.
 *
 * Strips the four classroom secret fields (classroomJoinCode/
 * classroomStudentJoinCode/deviceResetPin/visitorAccessCode — see
 * stripClassroomSecrets() above) before returning, as defense in depth:
 * no caller of this specific function should ever need them, now that
 * joining (student or co-teacher) goes through its own dedicated,
 * narrower path (see services/studentJoinService.js,
 * workspaceService.joinClassroomByCode()). A caller with a genuine,
 * reviewed need for one of these four fields reads the repository
 * directly instead (via getClassroomOnceWithDb() or plain
 * getClassroomOnce()), bypassing this stripping deliberately — see
 * verifyDeviceResetPin() below, the one such caller today.
 *
 * IMPORTANT CAVEAT a student-portal caller must account for: this read
 * always goes through the DEFAULT Firebase app's Firestore instance
 * (see repositories/firestoreClassroomRepository.js's own `_getDb()`),
 * which carries the DEFAULT app's own Auth state — NEVER a student
 * device's own per-slot anonymous identity (see
 * services/studentAuthService.js's own header comment on why student
 * auth deliberately lives on separate, named Firebase Apps). Under the
 * new, studentSessionLinks-based `get` rule (see firestore.rules), a
 * read through THIS function therefore succeeds for a signed-in
 * teacher (memberUids) but NOT for a student device, no matter how
 * genuinely linked that device's own slot identity is — a student-
 * portal caller needing an authenticated student read must use
 * getClassroomOnceAsStudent() below instead, which reads through that
 * slot's own Firestore instance so its anonymous uid is actually on the
 * wire.
 */
export async function getClassroomOnce(classroomId) {
  const classroom = await repository.getClassroomOnce(classroomId);
  return stripClassroomSecrets(classroom);
}

/**
 * The student-portal-correct counterpart to getClassroomOnce() above —
 * see that function's own "IMPORTANT CAVEAT" comment for why this one
 * exists at all. Ensures `slotIndex`'s own Firebase Anonymous Auth
 * identity is signed in, then reads through THAT slot's own Firestore
 * instance (services/studentAuthService.js's getFirestoreForSlot()) so
 * its uid is genuinely on the wire for firestore.rules' own
 * studentSessionLinks `exists()` check — a read through the default-app
 * instance getClassroomOnce() uses would carry no student identity at
 * all and simply fail the new rule. Also strips the four classroom
 * secret fields, same as getClassroomOnce().
 */
export async function getClassroomOnceAsStudent(classroomId, slotIndex) {
  await studentAuthService.ensureAnonymousSignIn(slotIndex);
  const db = studentAuthService.getFirestoreForSlot(slotIndex);
  const classroom = await repository.getClassroomOnceWithDb(db, classroomId);
  return stripClassroomSecrets(classroom);
}

/**
 * The student-portal-correct counterpart to subscribeToClassroom()
 * below — same reasoning as getClassroomOnceAsStudent() above, for a
 * LIVE listener instead of a one-time read (see
 * services/studentPortalDataService.js's own startClassroomSubscription(),
 * the Student Portal's single owned subscription). Resolves once
 * `slotIndex`'s own anonymous sign-in has completed and the first
 * snapshot has arrived, mirroring subscribeToClassroom()'s own
 * first-snapshot contract as used by that caller. Every snapshot handed
 * to `onChange` has the four secret fields already stripped.
 */
export async function subscribeToClassroomAsStudent(classroomId, slotIndex, onChange, onError) {
  await studentAuthService.ensureAnonymousSignIn(slotIndex);
  const db = studentAuthService.getFirestoreForSlot(slotIndex);
  return repository.subscribeToClassroomWithDb(
    db,
    classroomId,
    (classroom) => onChange(stripClassroomSecrets(classroom)),
    onError
  );
}

/** See repositories/classroomRepository.js's own appendStudentEvents() for why this is a separate, targeted write rather than going through save(). */
export function appendStudentEvents(classroomId, events) {
  return repository.appendStudentEvents(classroomId, events);
}

/** `owner` is the creating teacher's safe profile: { uid, displayName }. */
export function createClassroom(details, owner) {
  const classroom = classroomService.createEmptyClassroom(details, owner);
  repository.createClassroomWithOwner(classroom, owner.uid).catch((error) => {
    console.error('[workspaceService] Failed to create classroom:', error);
  });
  // A real, pre-existing gap found while testing the new student
  // join-code flow: createEmptyClassroom() sets both join codes on
  // the classroom object itself (via ensureJoinCode/
  // ensureStudentJoinCode), but neither code's separate, public
  // lookup mapping was ever actually created here — only via the
  // Settings "Generate Classroom ID" fallback button, which exists
  // for classrooms that predate these features. That meant a code
  // generated the normal way, at creation, could never actually
  // resolve. Both mappings need creating right here, for both codes,
  // the moment a classroom is created.
  // createdByUid (forged-mapping remediation) is REQUIRED by
  // firestore.rules' own joinCodes/{code} create rule
  // (createdByUid == request.auth.uid) — omitting it here was a real,
  // confirmed bug: the write would be silently denied and swallowed by
  // createJoinCodeMapping()'s own .catch(console.error), leaving a
  // freshly created classroom's co-teacher join code unresolvable until
  // a teacher happened to visit Settings and trigger the self-heal
  // repair path. `owner` is this function's own real creating-teacher
  // parameter (see this function's header comment) — `owner.uid` is the
  // correct, real creator, not a placeholder.
  createJoinCodeMapping(classroom.classroomJoinCode, classroom.id, MEMBER_ROLES.TEACHER, owner.uid);
  // studentJoinCodes has no createdByUid requirement at all (its own
  // create rule is unconditional, `allow create: if request.auth !=
  // null`, unaffected by the forged-mapping remediation — that
  // remediation only ever targeted joinCodes) — unchanged, 2 args only.
  createStudentJoinCodeMapping(classroom.classroomStudentJoinCode, classroom.id);
  return classroom;
}

export function importRosterIntoClassroom(classroomId, teamsWithStudentNames) {
  const classroom = classroomService.getClassroomById(classroomId);
  if (!classroom) return null;
  classroomService.importRoster(classroom, teamsWithStudentNames);
  // markDirty() + saveExplicitly(), not persistClassroom() — the
  // imported roster is a real, teacher-authored mutation of this
  // classroom, exposed to the exact same stale-snapshot race as
  // Create Unit/Concept/Assessment (see
  // ui/views/ClassroomManagementView.js's own "Upload Student List"
  // and ui/views/SetupWizardView.js, both callers of this function):
  // without markDirty(), an incoming snapshot from before the import
  // could silently revert the whole roster back out of memory while
  // this write is still in flight. Neither caller awaits this
  // function today (both rely on the live classroom subscription to
  // re-render once the write actually lands), so this stays
  // fire-and-forget from their point of view — only the *mechanism*
  // changed, not this function's own signature or contract.
  markDirty(classroomId);
  saveExplicitly(classroom).catch(() => {});
  return classroom;
}

export function updateClassroomDetails(id, updates) {
  const classroom = classroomService.updateClassroomDetails(id, updates);
  if (classroom) persistClassroom(classroom);
  return classroom;
}

export function deleteClassroom(id) {
  const classroom = classroomService.getClassroomById(id);
  const memberUids = classroom?.memberUids || [];
  const deleted = classroomService.deleteClassroom(id);
  if (deleted) {
    repository.deleteClassroom(id, memberUids).catch((error) => {
      console.error('[workspaceService] Failed to delete classroom:', error);
    });
  }
  return deleted;
}

/**
 * Call after any in-place mutation to a classroom object obtained via
 * getClassroomById() (adding a team, awarding a star, adding a note,
 * changing a bucket, etc.) to persist the change. Takes the classroom
 * explicitly — a teacher can have many classrooms loaded at once, and
 * we only want to write the one that actually changed, not the whole
 * workspace.
 */
export function save(classroom) {
  persistClassroom(classroom);
}

/**
 * A one-time re-fetch that overwrites the in-memory classroom with
 * whatever is actually saved on the server — used by
 * classSessionService.js's discardSession() to throw away draft
 * mutations that were never written. The normal real-time
 * subscription (subscribeToClassroom above) only fires when the
 * server document changes; since a discarded session never wrote
 * anything, that listener would never naturally re-fire to undo the
 * in-memory drift, so this does the one-time read + overwrite
 * directly instead.
 */
export async function reloadClassroomFromServer(classroomId) {
  const classroomData = await repository.getClassroomOnce(classroomId);
  if (classroomData) {
    classroomService.upsertClassroom(classroomData);
    onChangeCallback?.();
  }
}

/** Fire-and-forget, matching save()'s pattern — called once, alongside saving a classroom that just generated a new join code (see classroomService.ensureJoinCode()/ensureProgramManagerJoinCode()). `role` is baked into the mapping at generation time — see repositories/classroomRepository.js's own createJoinCodeMapping() doc comment. `createdByUid` (joinCodes forged-mapping remediation) must be the real caller's own uid — firestore.rules' create rule rejects anything else. */
export function createJoinCodeMapping(code, classroomId, role, createdByUid) {
  repository.createJoinCodeMapping(code, classroomId, role, createdByUid).catch((error) => {
    console.error('[workspaceService] Failed to create join code mapping:', error);
  });
}

/**
 * Self-heal variant of createJoinCodeMapping() above — same underlying
 * write, for the specific case where the mapping may ALREADY correctly
 * exist (see ui/views/StudentAccessView.js's own Copy-button handler
 * for why this is called on every copy, not just first generation, to
 * repair classrooms whose mapping was never created at all — see that
 * file's own header comment on the real incident this fixes).
 *
 * firestore.rules' own joinCodes/{code} match block allows `create`
 * only for an authenticated, CURRENTLY-authorized classroom member
 * (owner/teacher/program_manager — see that rule's own comment, added
 * by the joinCodes forged-mapping remediation), and denies `update`
 * unconditionally too (`allow update, delete: if false`) — proven,
 * not assumed, via the real Rules Emulator: the `update` denial is
 * what makes an EXISTING mapping impossible to hijack/redirect by
 * anyone, including the classroom's own owner calling this same
 * function again (see tests/rules/joinCodesReadSecurity.rules.test.js).
 * Firestore classifies a plain setDoc() on a document that already
 * exists as an `update`, so re-issuing an already-correct mapping here
 * ALWAYS fails with `permission-denied` — this is the expected,
 * intentional create-only no-op, not a real error, and must never be
 * logged as one. An existence check to skip the write entirely was
 * considered and deliberately rejected: joinCodes/{code} is NOT
 * client-readable at all (`allow read: if false`, same remediation),
 * and neither is studentJoinCodes/{code} (repairStudentJoinCodeMapping()
 * below) — a read-then-skip approach isn't available for either code
 * today, so this function instead classifies the write's own result
 * uniformly for both, keeping the two self-heal paths consistent.
 *
 * Any OTHER error code (network failure, 'unavailable', etc.) is NOT
 * the expected case and is still logged distinctly. ONE KNOWN,
 * UNCHANGED AMBIGUITY carried forward from before this remediation: a
 * caller who has since LOST their authorized role (removed as a
 * teacher/owner/program_manager after the mapping was first created)
 * also gets `permission-denied` on this call, indistinguishable here
 * from the harmless already-exists case — this function still can't
 * tell the two apart without an extra read, the same symmetry
 * trade-off this header comment already explains for the
 * joinCodes/studentJoinCodes read-ability difference. Not addressed
 * here: the resulting Cloud-Function-side re-verification at
 * redemption time (see resolveJoinCodeAdmin()'s own comment) is the
 * real enforcement point regardless of what this repair call silently
 * swallows. `createdByUid` (joinCodes forged-mapping remediation) must
 * be the real caller's own uid, same requirement as
 * createJoinCodeMapping() above.
 */
export function repairJoinCodeMapping(code, classroomId, role, createdByUid) {
  repository.createJoinCodeMapping(code, classroomId, role, createdByUid).catch((error) => {
    if (error && error.code === 'permission-denied') return; // expected: mapping already exists and is already correct — create-only rules deny the resulting update, by design
    console.error('[workspaceService] Unexpected failure repairing join code mapping:', error);
  });
}

/**
 * Every role a join code is ever allowed to grant a SELF-joining user —
 * matches firestore.rules' own isSelfOnlyJoin() allowlist exactly (keep
 * both in sync). Deliberately never OWNER/VIEWER/STUDENT/PARENT/
 * HEAD_MASTER: a self-join must never be able to escalate beyond the two
 * roles this app actually has a real invite tile for
 * (ui/views/StudentAccessView.js's Co-Teacher and Program Manager tiles).
 */
const SELF_JOINABLE_ROLES = [MEMBER_ROLES.TEACHER, MEMBER_ROLES.PROGRAM_MANAGER];

const JOIN_ROLE_COPY = {
  [MEMBER_ROLES.TEACHER]: { notificationTitle: 'New co-teacher joined', joinedLabel: 'joined this classroom', memberLabel: 'Teacher' },
  [MEMBER_ROLES.PROGRAM_MANAGER]: { notificationTitle: 'New Program Manager joined', joinedLabel: 'joined this classroom to review Weekly Plans', memberLabel: 'Program Manager' },
};

/**
 * The "Join a Classroom" action a co-teacher OR a Program Manager uses,
 * from their own account, instead of an email-based invite (this app
 * has no way to look up another account by email).
 *
 * JOINCODES ENUMERATION REMEDIATION: code resolution AND the actual
 * membership write both now happen server-side, atomically, inside the
 * rate-limited `joinClassroomByCode` Cloud Function (see
 * services/classroomJoinByCodeService.js and
 * functions/src/classroomJoin/classroomJoinEndpoints.js's own header
 * comment for the full design and the vulnerability this closes). This
 * function used to call repository.resolveJoinCode() (a direct client
 * Firestore read of joinCodes/{code}) followed by
 * repository.addSelfAsMember() (a direct client `update()` on
 * classrooms/{classroomId}, gated only by firestore.rules' own former
 * isSelfOnlyJoin() — which never verified a valid code had actually
 * been read, making a bare, guessed/enumerated classroomId already
 * sufficient). Both are now `allow read/update: if false` at the rules
 * layer — see firestore.rules' own joinCodes/{code} comment — so those
 * two repository methods are unreachable from this app and intentionally
 * left uncalled here rather than removed from the repository interface.
 *
 * The newly-joined classroom does not need to be added to local state
 * here: the Cloud Function's own addSelfAsMemberAdmin() writes to this
 * uid's own classroomRefs, which the existing
 * subscribeToClassroomRefs() listener (see initForUser() above) already
 * reacts to — the same mechanism that already makes a newly-created
 * classroom appear on Home.
 *
 * `idToken` is supplied by the caller (see main.js's own
 * handleJoinClassroom(), which fetches it via authService.getIdToken()
 * immediately before calling this) rather than fetched by this module
 * itself — this file has never imported authService.js, matching the
 * same call-site-fetches-the-token convention
 * ui/views/ConnectLearningHubView.js already establishes for
 * activateLearnerConnection(), and deliberately avoids pulling
 * authService.js's full Firebase Auth SDK dependency chain into every
 * caller of this already widely-imported service module.
 */
export async function joinClassroomByCode(code, uid, displayName, idToken) {
  const normalizedCode = code.trim().toUpperCase();
  if (!normalizedCode) {
    return { success: false, reason: 'empty' };
  }

  const result = await classroomJoinByCodeService.joinClassroomByCode(idToken, {
    code: normalizedCode,
    displayName,
  });
  if (!result.ok) {
    return { success: false, reason: result.reason };
  }

  const { classroomId, role } = result;
  const copy = JOIN_ROLE_COPY[role];

  // Fire-and-forget, matching this file's own established convention
  // for exactly this kind of non-critical side effect (see
  // createJoinCodeMapping()/createStudentJoinCodeMapping() below) —
  // publishNotification() itself never throws (see
  // notificationService.js's own header comment), so a failure here
  // can never turn an already-successful join into a reported failure.
  // Called only after the Cloud Function above has actually committed
  // the membership write, so this uid is already present in
  // memberUids by the time firestore.rules evaluates this create — see
  // that rule's own comment on this collection.
  notificationService.publishNotification(classroomId, {
    type: 'member_joined',
    category: NOTIFICATION_CATEGORIES.CLASSROOM,
    title: copy.notificationTitle,
    message: `${displayName || copy.memberLabel} ${copy.joinedLabel}.`,
    payload: {},
    createdByUid: uid,
  });

  return { success: true, classroomId, role };
}

/** Fire-and-forget, matching createJoinCodeMapping()'s pattern — called once, alongside saving a classroom that just generated a new student join code (see classroomService.ensureStudentJoinCode()). */
export function createStudentJoinCodeMapping(code, classroomId) {
  repository.createStudentJoinCodeMapping(code, classroomId).catch((error) => {
    console.error('[workspaceService] Failed to create student join code mapping:', error);
  });
}

/**
 * Self-heal variant of createStudentJoinCodeMapping() above — see
 * repairJoinCodeMapping()'s own header comment for the full reasoning
 * (identical create-only rule shape, identical expected-no-op
 * classification, identical rejection of a read-then-skip approach for
 * consistency with the co-teacher code's own self-heal path, even
 * though studentJoinCodes/{code} genuinely cannot be read at all —
 * `allow read: if false` — so no existence check could ever be built
 * here regardless).
 */
export function repairStudentJoinCodeMapping(code, classroomId) {
  repository.createStudentJoinCodeMapping(code, classroomId).catch((error) => {
    if (error && error.code === 'permission-denied') return; // expected: mapping already exists and is already correct — create-only rules deny the resulting update, by design
    console.error('[workspaceService] Unexpected failure repairing student join code mapping:', error);
  });
}

/**
 * Checks a PIN a student (or whoever's holding the device) entered
 * against this classroom's Device Reset PIN — see
 * services/studentDeviceService.js's trusted-device model and
 * models/Classroom.js's doc comment on `deviceResetPin` for the full
 * reasoning. Read-only — this never touches a write path at all.
 *
 * REMEDIATED (see docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md):
 * this is only ever called from a device that ALREADY has at least one
 * approved, previously-confirmed profile (adding a 2nd/3rd profile, or
 * removing one — see StudentDevicePinPromptView.js's own header
 * comment; never shown for a fresh device's first profile). So unlike
 * a truly fresh join, a real studentSessionLinks entry already exists
 * here — this reads via that EXISTING profile's own per-slot Firestore
 * instance (any approved profile's identity works equally well, since
 * the rule's session-link check is classroom-scoped, not student-
 * scoped), never the default-app instance, so firestore.rules' new
 * `get` rule actually has a real uid to check. Returns false (never
 * throws its own error) if this device somehow has no approved profile
 * for this classroom at all — structurally shouldn't happen given this
 * function's only two real callers, but fails closed rather than
 * guessing a slot.
 */
export async function verifyDeviceResetPin(classroomId, enteredPin) {
  const approved = studentDeviceService.getApprovedProfiles().find((p) => p.classroomId === classroomId);
  if (!approved) return false;
  const slotIndex = studentDeviceService.getSlotForStudent(approved.studentId);
  if (slotIndex === null) return false;

  // Deliberately NOT getClassroomOnceAsStudent() — that strips
  // deviceResetPin along with the other three secret fields (defense
  // in depth for every OTHER student-portal caller, none of which need
  // it). This is the one legitimate, reviewed exception: the actual
  // value must reach this comparison. Same per-slot Firestore instance
  // either way, for the same reason — see this function's own comment
  // above.
  await studentAuthService.ensureAnonymousSignIn(slotIndex);
  const db = studentAuthService.getFirestoreForSlot(slotIndex);
  const classroom = await repository.getClassroomOnceWithDb(db, classroomId);
  if (!classroom || !classroom.deviceResetPin) return false;
  return String(enteredPin).trim() === String(classroom.deviceResetPin).trim();
}

/**
 * Resolves a student join code to `{ classroomId, rosterNames }` — NOT
 * the same operation as joinClassroomByCode() above: no membership is
 * added, no account is involved. REMEDIATED (see
 * docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md): this used
 * to be a direct, read-only client Firestore read of the full classroom
 * document (viable only because of the former `|| true` rule — see
 * firestore.rules' own comment on why that could never be scoped
 * safely). Now a thin wrapper around the `joinWithStudentCode` Cloud
 * Function (see services/studentJoinService.js) — Admin SDK, rate-
 * limited, returns only a classroomId and roster names, never the
 * classroom document, never any secret. Returns null for any invalid
 * code, rate limit, or network error alike (the caller, e.g.
 * ui/student-portal/onboarding/StudentJoinClassroomView.js, already
 * only ever showed one generic "that code doesn't match a classroom"
 * message for every failure case before this change, so this preserves
 * that exact behavior).
 */
export async function resolveStudentJoinCode(code) {
  const normalizedCode = code.trim().toUpperCase();
  if (!normalizedCode) return null;

  const result = await studentJoinService.joinWithStudentCode(normalizedCode);
  if (!result.ok) return null;

  return { classroomId: result.classroomId, rosterNames: result.rosterNames };
}

/**
 * Fire-and-forget, matching createJoinCodeMapping()'s own pattern —
 * called once, right after generating a new visitorAccessCode (see
 * classroomService.ensureVisitorAccessCode()), to persist the
 * sanitized snapshot a Visitor will actually read (see
 * services/visitorAccessService.js's own buildVisitorSnapshot()).
 */
export function createVisitorAccess(code, classroomId, snapshot) {
  repository.createVisitorAccess(code, { classroomId, snapshot }).catch((error) => {
    console.error('[workspaceService] Failed to create Visitor Access:', error);
  });
}

/**
 * Resolves a Visitor Access code — read-only, no membership, no
 * account, exactly like resolveStudentJoinCode() above but for the
 * separate visitorAccessCodes lookup collection. Returns
 * `{ classroomId, snapshot, createdAt, revoked }`, or null if the code
 * doesn't exist. The caller (ui/views/VisitorAccessView.js) is
 * responsible for treating a `revoked: true` result as invalid — this
 * only resolves whatever's currently stored; firestore.rules' own
 * `visitorAccessCodes` read rule is the actual enforcement point that
 * stops a revoked code from resolving at all once revokeVisitorAccess()
 * below has run.
 */
export async function resolveVisitorAccessCode(code) {
  const normalizedCode = code.trim().toUpperCase();
  if (!normalizedCode) return null;
  return repository.getVisitorAccessByCode(normalizedCode);
}

/**
 * Marks a Visitor Access code permanently revoked. Unlike the
 * fire-and-forget mappings above, this is awaited and its result
 * surfaced to the caller (see ui/views/StudentAccessView.js's own
 * Visitor tile) — revocation is a deliberate security action a teacher
 * needs to know actually succeeded, not a background nicety.
 */
export async function revokeVisitorAccess(code) {
  await repository.revokeVisitorAccess(code);
}

// markStudentJoinedPortal() — REMOVED (see
// docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md and
// firestore.rules' own former "NOT YET SUPPORTED" comment on this exact
// gap, now resolved). This used to be a client write that always
// silently failed under correctly-restrictive rules (an unauthenticated
// student device cannot safely be permitted to mutate one nested field
// without also being able to mutate anything else in the document).
// The fix was never a looser rule — it's that the SAME trusted server
// process that now verifies a student's roster-name pick
// (confirmStudentJoin, see services/studentJoinService.js and
// functions/src/studentJoin/studentJoinRepository.js) also flips
// hasJoinedPortal := true for that exact student, in the same Admin-SDK
// transaction, at the same moment. No client write path for this field
// exists, or is needed, any more — see
// ui/student-portal/onboarding/StudentDeviceFlow.js's own fresh-join
// flow, which now calls confirmStudentJoin() directly instead of this
// function.
