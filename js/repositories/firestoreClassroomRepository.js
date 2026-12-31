/**
 * repositories/firestoreClassroomRepository.js
 *
 * The concrete ClassroomRepository implementation backed by Firestore.
 * This is the *only* file in the app that imports the Firestore SDK or
 * knows the document path shapes:
 *   classrooms/{classroomId}                  — one shared document per classroom
 *   users/{uid}/classroomRefs/{classroomId}    — a lightweight pointer, not a copy
 *   users/{uid}                                — per-account flags (migration),
 *                                                 `recentNotebooks` (Continue Working —
 *                                                 see services/continueWorkingService.js),
 *                                                 `fcmTokens` (browser push registration —
 *                                                 see services/pushNotificationService.js),
 *                                                 and `guidanceCompleted` (the Guidance/
 *                                                 Coachmark system's own { [flowId]:
 *                                                 completedVersion } map — see
 *                                                 services/guidancePreferenceService.js);
 *                                                 personal to the teacher, never the classroom
 *   teachers/{uid}/classrooms/{classroomId}    — legacy, pre-sharing location (read/delete only, for migration)
 *
 * services/workspaceService.js talks to this only through the
 * ClassroomRepository contract, never to Firestore APIs directly.
 *
 * Uses the SDK's default, in-memory-only cache (no persistentLocalCache())
 * — see the comment on `_getDb()` below for why: this app's own
 * IndexedDB-persisted cache was found to get stuck reporting a real,
 * existing document as nonexistent, with no way to recover short of
 * a user clearing that device's storage. Offline writes still queue
 * and sync automatically once reconnected, for the duration of a
 * single page session; nothing is persisted across a reload or app
 * restart.
 */

import {
  initializeFirestore,
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  onSnapshot,
  getDocs,
  writeBatch,
  runTransaction,
  arrayUnion,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { getFirebaseApp } from '../services/firebaseApp.js';
import { ClassroomRepository } from './classroomRepository.js';

/**
 * TEMPORARY DIAGNOSTIC — walks an entire object tree and returns the
 * full property path of every value that is exactly `undefined`
 * (e.g. "learningRecord.subjects[2].linkedCurriculumIndexId"), not
 * just the first one Firestore's own error happens to name — along
 * with the actual parent object each one was found on, so the
 * surrounding context is visible too, not just an address string.
 * Called immediately before setDoc() in saveClassroom() below, purely
 * to identify where an undefined value actually originates in the
 * real, live classroom object — this does not strip or replace
 * anything; the object passed to setDoc() is completely untouched by
 * this function. Remove once the source is identified and a real fix
 * is decided on.
 */
function findAllUndefinedPaths(value, path = '', parent = null, results = []) {
  if (value === undefined) {
    results.push({ path: path || '(root)', parent });
    return results;
  }
  if (value === null || typeof value !== 'object') {
    return results;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findAllUndefinedPaths(item, `${path}[${index}]`, value, results));
  } else {
    Object.keys(value).forEach((key) => {
      const childPath = path ? `${path}.${key}` : key;
      findAllUndefinedPaths(value[key], childPath, value, results);
    });
  }
  return results;
}

/**
 * A true, static text snapshot of an object — unlike passing an
 * object reference straight to console.error/console.log (which
 * Chrome inspects lazily: expanding it later shows the object's state
 * *at expansion time*, not at logging time, which is exactly the kind
 * of thing that can quietly mislead when debugging something
 * asynchronous). JSON.stringify's own replacer function runs on every
 * value, including undefined ones, before JSON.stringify decides to
 * drop them — converting undefined to a visible marker string here
 * means it survives into the final text instead of disappearing the
 * way plain JSON.stringify(classroom) would.
 */
function serializeWithVisibleUndefined(value) {
  return JSON.stringify(value, (key, val) => (val === undefined ? '<<<UNDEFINED>>>' : val), 2);
}

class FirestoreClassroomRepository extends ClassroomRepository {
  constructor() {
    super();
    this.db = null;
    // uid -> in-flight claimMigration() promise. See claimMigration() below
    // for why this exists: without it, two overlapping calls for the same
    // uid (e.g. an auth-state listener firing twice in a row during
    // startup) would open two concurrent runTransaction() calls against
    // the exact same users/{uid} document.
    this._migrationClaims = new Map();
  }

  _getDb() {
    if (!this.db) {
      // Deliberately no persistentLocalCache()/persistentMultipleTabManager()
      // here — this app's own persisted IndexedDB cache was found to get
      // stuck reporting a real, existing document as nonexistent (via
      // getDocFromCache, getDocFromServer, AND getDoc alike) after a
      // failed/rolled-back batch write, with no way to recover short of
      // clearing that device's storage — confirmed directly: a
      // completely fresh Firestore instance with the SDK's default,
      // in-memory-only cache read the exact same document correctly.
      // Plain initializeFirestore(app, {}) uses that same default
      // (memoryLocalCache), so nothing on disk can ever get stuck this
      // way again. Trade-off, explicit: offline reads/writes no longer
      // survive a page reload or app restart (in-memory only, cleared
      // each fresh load); still fully supports being offline for the
      // duration of a single session before reconnecting. Multi-tab
      // usage is unaffected in the other direction — each tab simply
      // gets its own independent in-memory cache, with no shared
      // IndexedDB lock left to contend over at all.
      this.db = initializeFirestore(getFirebaseApp(), {});
    }
    return this.db;
  }

  _classroomDoc(classroomId) {
    return doc(this._getDb(), 'classrooms', classroomId);
  }

  _classroomRefDoc(uid, classroomId) {
    return doc(this._getDb(), 'users', uid, 'classroomRefs', classroomId);
  }

  /**
   * A small, separate lookup collection — joinCodes/{code} -> { classroomId }
   * — deliberately NOT a query against `classrooms` itself. Current
   * security rules only let a member read a classroom document; a
   * co-teacher trying to join isn't a member yet, so they can't query
   * `classrooms` at all. This tiny mapping document reveals only an
   * opaque classroom id for a given code, nothing about the
   * classroom's actual content, so it can safely have much more
   * permissive read rules than the classroom document itself (see
   * firestore.rules — this needs its own rule added, proposed
   * alongside this code, not assumed to already be permitted).
   */
  _joinCodeDoc(code) {
    return doc(this._getDb(), 'joinCodes', code);
  }

  /**
   * A separate collection from joinCodes above, not just a different
   * key prefix in the same one — this needs its own, more permissive
   * read rule (any unauthenticated visitor resolving a student code)
   * than joinCodes needs today (only used from an already-signed-in
   * teacher session), and keeping them physically separate is what
   * makes writing that narrower rule straightforward. See
   * firestore.rules — this needs its own rule added, same as
   * joinCodes did, not assumed to already be permitted.
   */
  _studentJoinCodeDoc(code) {
    return doc(this._getDb(), 'studentJoinCodes', code);
  }

  /**
   * A third small lookup collection, alongside joinCodes/
   * studentJoinCodes above — Visitor Access. Deliberately its own
   * collection, not a third key prefix in either existing one: its
   * document holds a real (if sanitized) content payload (`snapshot`),
   * not just a bare classroomId pointer, and it needs its own narrower
   * update rule (flipping `revoked` only) neither existing collection
   * supports today. See firestore.rules and services/visitorAccessService.js.
   */
  _visitorAccessDoc(code) {
    return doc(this._getDb(), 'visitorAccessCodes', code);
  }

  async createVisitorAccess(code, { classroomId, snapshot }) {
    await setDoc(this._visitorAccessDoc(code), {
      classroomId,
      snapshot,
      createdAt: new Date().toISOString(),
      revoked: false,
    });
  }

  async getVisitorAccessByCode(code) {
    const docSnapshot = await getDoc(this._visitorAccessDoc(code));
    return docSnapshot.exists() ? docSnapshot.data() : null;
  }

  /** Only ever flips `revoked` to true — matches the narrow update firestore.rules' own visitorAccessCodes rule permits. */
  async revokeVisitorAccess(code) {
    await updateDoc(this._visitorAccessDoc(code), { revoked: true });
  }

  _classroomRefsCollection(uid) {
    return collection(this._getDb(), 'users', uid, 'classroomRefs');
  }

  _userDoc(uid) {
    return doc(this._getDb(), 'users', uid);
  }

  _legacyClassroomsCollection(uid) {
    return collection(this._getDb(), 'teachers', uid, 'classrooms');
  }

  _legacyClassroomDoc(uid, classroomId) {
    return doc(this._getDb(), 'teachers', uid, 'classrooms', classroomId);
  }

  subscribeToClassroomRefs(uid, onChange, onError) {
    return onSnapshot(
      this._classroomRefsCollection(uid),
      (snapshot) => onChange(snapshot.docs.map((docSnapshot) => ({ classroomId: docSnapshot.id, ...docSnapshot.data() }))),
      (error) => onError?.(error)
    );
  }

  subscribeToClassroom(classroomId, onChange, onError) {
    return onSnapshot(
      this._classroomDoc(classroomId),
      (docSnapshot) => onChange(docSnapshot.exists() ? docSnapshot.data() : null),
      (error) => onError?.(error)
    );
  }

  async createClassroomWithOwner(classroom, ownerUid) {
    const batch = writeBatch(this._getDb());
    batch.set(this._classroomDoc(classroom.id), classroom);
    batch.set(this._classroomRefDoc(ownerUid, classroom.id), {
      role: classroom.members[ownerUid].role,
      joinedAt: classroom.members[ownerUid].joinedAt,
    });
    await batch.commit();
  }

  /** Populates the small public lookup used by "Join a Classroom" — called once, when a join code is first generated (see classroomService.ensureJoinCode()/ensureProgramManagerJoinCode()). `role` is baked in here, at generation time. `createdByUid` (joinCodes forged-mapping remediation) is required by firestore.rules' own create rule — see classroomRepository.js's own doc comment on this method. */
  async createJoinCodeMapping(code, classroomId, role, createdByUid) {
    await setDoc(this._joinCodeDoc(code), { classroomId, role, createdByUid });
  }

  /** Returns `{classroomId, role}` a join code resolves to, or null if the code doesn't exist. */
  async resolveJoinCode(code) {
    const docSnapshot = await getDoc(this._joinCodeDoc(code));
    return docSnapshot.exists() ? docSnapshot.data() : null;
  }

  /** Same as createJoinCodeMapping(), for the separate student-facing code (see classroomService.ensureStudentJoinCode()). */
  async createStudentJoinCodeMapping(code, classroomId) {
    await setDoc(this._studentJoinCodeDoc(code), { classroomId });
  }

  /** Resolves a student join code to a classroomId, or null if the code doesn't exist. */
  async getClassroomIdByStudentJoinCode(code) {
    const docSnapshot = await getDoc(this._studentJoinCodeDoc(code));
    return docSnapshot.exists() ? docSnapshot.data().classroomId : null;
  }

  /**
   * The actual "join" write — deliberately a narrow, additive-only
   * update (this uid's own member entry, plus arrayUnion so it can
   * never clobber another teacher's concurrent join) rather than a
   * full classroom overwrite. This narrowness is exactly what makes a
   * safe Firestore rule for it possible: the rule only needs to permit
   * "a non-member may add exactly their own uid," not "a non-member may
   * write anything" — see firestore.rules for the proposed addition
   * this specific shape enables.
   */
  async addSelfAsMember(classroomId, uid, memberInfo) {
    await setDoc(
      this._classroomDoc(classroomId),
      {
        members: { [uid]: memberInfo },
        memberUids: arrayUnion(uid),
      },
      { merge: true }
    );
    await setDoc(this._classroomRefDoc(uid, classroomId), {
      role: memberInfo.role,
      joinedAt: memberInfo.joinedAt,
    });
  }

  async saveClassroom(classroom) {
    let ref;
    try {
      ref = this._classroomDoc(classroom.id);
    } catch (error) {
      console.error('[firestoreClassroomRepository] saveClassroom() \u2014 doc() reference construction threw:');
      console.error(error);
      console.error(error.name);
      console.error(error.code);
      console.error(error.message);
      console.error(error.stack);
      throw error;
    }
    try {
      // TEMPORARY DIAGNOSTIC (V2) — see findAllUndefinedPaths()'s own
      // comment above. Logs every undefined path found in the real,
      // live classroom object immediately before the real write, the
      // parent object each was found on, and a full static text
      // snapshot of the whole object — does not alter `classroom` or
      // what gets passed to setDoc() in any way.
      console.error('===== TEMPORARY UNDEFINED-FIELD DIAGNOSTIC (V2) — running now, immediately before setDoc() =====');

      const undefinedOccurrences = findAllUndefinedPaths(classroom);
      if (undefinedOccurrences.length > 0) {
        console.error(`[firestoreClassroomRepository] Found ${undefinedOccurrences.length} undefined value(s) in the classroom object:`);
        undefinedOccurrences.forEach(({ path, parent }, index) => {
          console.error(`  (${index + 1}) path:`, path);
          console.error(`  (${index + 1}) parent object:`, parent);
        });
      } else {
        console.error('[firestoreClassroomRepository] No undefined values found anywhere in the classroom object before setDoc() (if setDoc() still throws \u201cinvalid-argument\u201d, the cause is something other than a plain undefined field \u2014 e.g. a function, a Symbol, or a value type Firestore itself cannot serialize).');
      }

      console.error('[firestoreClassroomRepository] Full static snapshot of the classroom object (undefined values shown as <<<UNDEFINED>>>, since plain JSON.stringify would otherwise silently omit them):');
      console.error(serializeWithVisibleUndefined(classroom));

      console.error('===== END TEMPORARY UNDEFINED-FIELD DIAGNOSTIC (V2) =====');

      await setDoc(ref, classroom);
    } catch (error) {
      console.error('[firestoreClassroomRepository] saveClassroom() \u2014 setDoc() itself threw:');
      console.error(error);
      console.error(error.name);
      console.error(error.code);
      console.error(error.message);
      console.error(error.stack);
      throw error;
    }
  }

  /** See classroomRepository.js's own header comment on this method for why it exists as a targeted update rather than routing through saveClassroom(). */
  async appendStudentEvents(classroomId, events) {
    if (!events || events.length === 0) return;
    await updateDoc(this._classroomDoc(classroomId), { studentEvents: arrayUnion(...events) });
  }

  async getClassroomOnce(classroomId) {
    const docSnapshot = await getDoc(this._classroomDoc(classroomId));
    return docSnapshot.exists() ? docSnapshot.data() : null;
  }

  /**
   * Same read as getClassroomOnce() above, but against a CALLER-SUPPLIED
   * Firestore instance rather than this repository's own default-app
   * one (`this._getDb()`). Needed for the Student Portal specifically
   * (see services/workspaceService.js's own getClassroomOnceAsStudent()):
   * under firestore.rules' studentSessionLinks-based `get` rule, a read
   * only succeeds for a student device if that device's own per-slot
   * anonymous Auth uid is genuinely on the wire — which only happens on
   * a Firestore instance bound to that slot's own named Firebase App
   * (services/studentAuthService.js's getFirestoreForSlot()), never
   * this repository's own default-app instance (bound to the teacher's
   * Google Auth session, or nothing at all on a pure student device).
   */
  async getClassroomOnceWithDb(db, classroomId) {
    const docSnapshot = await getDoc(doc(db, 'classrooms', classroomId));
    return docSnapshot.exists() ? docSnapshot.data() : null;
  }

  /** Same relationship to subscribeToClassroom() below as getClassroomOnceWithDb() has to getClassroomOnce() above — see that method's own comment. */
  subscribeToClassroomWithDb(db, classroomId, onChange, onError) {
    return onSnapshot(
      doc(db, 'classrooms', classroomId),
      (docSnapshot) => onChange(docSnapshot.exists() ? docSnapshot.data() : null),
      (error) => onError?.(error)
    );
  }

  async deleteClassroom(classroomId, memberUids = []) {
    const batch = writeBatch(this._getDb());
    batch.delete(this._classroomDoc(classroomId));
    memberUids.forEach((uid) => {
      batch.delete(this._classroomRefDoc(uid, classroomId));
    });
    await batch.commit();
  }

  _scoreboardArchivesCollection(classroomId) {
    return collection(this._getDb(), 'classrooms', classroomId, 'scoreboardArchives');
  }

  _scoreboardArchiveDoc(classroomId, archiveId) {
    return doc(this._getDb(), 'classrooms', classroomId, 'scoreboardArchives', archiveId);
  }

  /**
   * THE ONE ATOMIC OPERATION this entire feature depends on — see the
   * feature's own requirement that archiving and resetting must
   * never happen only one at a time. A writeBatch (not a
   * runTransaction) is enough here: unlike recordRecentNotebook()
   * above, this never needs to READ anything mid-operation to decide
   * what to write — the archive snapshot and the reset teams array
   * are both fully computed ahead of time by
   * services/scoreboardArchiveService.js, so a batch's own atomic
   * all-or-nothing commit is sufficient and simpler than a
   * transaction. `resetTeams` is the caller's own pre-computed
   * "same teams/students, every score set to 0" array — this
   * repository never decides what "reset" means, only writes what
   * it's given.
   */
  async archiveScoreboardAndReset(classroomId, archive, resetTeams, currentScoringPeriodStartedAt) {
    const batch = writeBatch(this._getDb());
    batch.set(this._scoreboardArchiveDoc(classroomId, archive.id), archive);
    batch.update(this._classroomDoc(classroomId), { teams: resetTeams, currentScoringPeriodStartedAt });
    await batch.commit();
  }

  async listScoreboardArchives(classroomId) {
    const snapshot = await getDocs(this._scoreboardArchivesCollection(classroomId));
    return snapshot.docs.map((docSnapshot) => docSnapshot.data());
  }

  async getScoreboardArchive(classroomId, archiveId) {
    const docSnapshot = await getDoc(this._scoreboardArchiveDoc(classroomId, archiveId));
    return docSnapshot.exists() ? docSnapshot.data() : null;
  }

  _achievementEventsCollection(classroomId) {
    return collection(this._getDb(), 'classrooms', classroomId, 'achievementEvents');
  }

  _achievementEventDoc(classroomId, eventId) {
    return doc(this._getDb(), 'classrooms', classroomId, 'achievementEvents', eventId);
  }

  /**
   * Upserts one Achievement Event by its own deterministic id (see
   * models/AchievementEvent.js's buildAchievementEventId()) — `setDoc`
   * to a fixed path IS the idempotency mechanism: re-awarding the same
   * student/badge/cycle overwrites the same document with the same
   * data rather than creating a duplicate. Never `addDoc` (which
   * always generates a new, random id).
   */
  async saveAchievementEvent(classroomId, event) {
    await setDoc(this._achievementEventDoc(classroomId, event.id), event);
  }

  /**
   * Every Achievement Event for this classroom — fetched in full and
   * filtered/grouped client-side by callers (services/achievementService.js),
   * matching listScoreboardArchives()'s own established convention
   * rather than introducing `where()` queries this repository has
   * never needed before. Reasonable for the data volume involved (one
   * event per eligible student per closed cycle, not per day).
   */
  async listAchievementEvents(classroomId) {
    const snapshot = await getDocs(this._achievementEventsCollection(classroomId));
    return snapshot.docs.map((docSnapshot) => docSnapshot.data());
  }

  /**
   * De-duplicated per uid: Firestore's own transaction retry machinery
   * has been observed (production, Android Chrome, 2026-09) to throw
   * "FIRESTORE INTERNAL ASSERTION FAILED: Unexpected state" out of
   * TransactionRunner when two runTransaction() calls race against the
   * same document — exactly what happens if this is invoked twice
   * concurrently for one uid (see services/authService.js's own
   * diagnostic logging, which had already caught onAuthStateChanged
   * firing more than once for a single sign-in). Rather than trying to
   * make the SDK tolerate that race, this just never creates it: a
   * second call for a uid already in flight gets the same promise
   * instead of starting a second transaction.
   */
  async claimMigration(uid) {
    if (this._migrationClaims.has(uid)) return this._migrationClaims.get(uid);

    const db = this._getDb();
    const userDocRef = this._userDoc(uid);
    const claimPromise = runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(userDocRef);
      if (snapshot.exists() && snapshot.data().sharedClassroomsMigrated) {
        return false;
      }
      transaction.set(userDocRef, { sharedClassroomsMigrated: true }, { merge: true });
      return true;
    }).finally(() => this._migrationClaims.delete(uid));

    this._migrationClaims.set(uid, claimPromise);
    return claimPromise;
  }

  async getLegacyClassroomsOnce(uid) {
    const snapshot = await getDocs(this._legacyClassroomsCollection(uid));
    return snapshot.docs.map((docSnapshot) => docSnapshot.data());
  }

  async deleteLegacyClassroom(uid, classroomId) {
    await deleteDoc(this._legacyClassroomDoc(uid, classroomId));
  }

  /**
   * Prepends a "recently opened" entry to this uid's own users/{uid}
   * document, capped at 5, most-recent-first. Any existing entry for the
   * same classroom+subject+notebookType is removed first, so reopening a
   * notebook moves it back to the top rather than appearing twice.
   * Wrapped in a transaction — without one, two quick opens in a row (or
   * two tabs) could race on read-modify-write and silently drop one.
   */
  async recordRecentNotebook(uid, entry) {
    const db = this._getDb();
    const userDocRef = this._userDoc(uid);

    await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(userDocRef);
      const existing = snapshot.exists() ? snapshot.data().recentNotebooks || [] : [];

      const withoutDuplicate = existing.filter(
        (item) =>
          !(
            item.classroomId === entry.classroomId &&
            item.subjectId === entry.subjectId &&
            item.notebookTypeId === entry.notebookTypeId
          )
      );

      const updated = [entry, ...withoutDuplicate].slice(0, 5);
      transaction.set(userDocRef, { recentNotebooks: updated }, { merge: true });
    });
  }

  subscribeToRecentNotebooks(uid, onChange, onError) {
    return onSnapshot(
      this._userDoc(uid),
      (docSnapshot) => onChange(docSnapshot.exists() ? docSnapshot.data().recentNotebooks || [] : []),
      (error) => onError?.(error)
    );
  }

  async getRecentNotebooksOnce(uid) {
    const docSnapshot = await getDoc(this._userDoc(uid));
    return docSnapshot.exists() ? docSnapshot.data().recentNotebooks || [] : [];
  }

  async getThemePreferenceOnce(uid) {
    const docSnapshot = await getDoc(this._userDoc(uid));
    return docSnapshot.exists() ? docSnapshot.data().theme || null : null;
  }

  async setThemePreference(uid, theme) {
    await setDoc(this._userDoc(uid), { theme }, { merge: true });
  }

  async getAccentColorPreferenceOnce(uid) {
    const docSnapshot = await getDoc(this._userDoc(uid));
    return docSnapshot.exists() ? docSnapshot.data().accentColor || null : null;
  }

  async setAccentColorPreference(uid, colorId) {
    await setDoc(this._userDoc(uid), { accentColor: colorId }, { merge: true });
  }

  /** The Guidance/Coachmark system's own { [flowId]: completedVersion } map — see services/guidancePreferenceService.js. */
  async getGuidanceCompletedOnce(uid) {
    const docSnapshot = await getDoc(this._userDoc(uid));
    return docSnapshot.exists() ? docSnapshot.data().guidanceCompleted || null : null;
  }

  /**
   * Merges exactly one flow's own completed version into
   * users/{uid}.guidanceCompleted — {merge:true} deep-merges into the
   * existing map, so completing one flow never overwrites another
   * flow's own already-saved entry, same technique as saveFcmToken()
   * below.
   */
  async setGuidanceCompleted(uid, flowId, version) {
    await setDoc(this._userDoc(uid), { guidanceCompleted: { [flowId]: version } }, { merge: true });
  }

  /**
   * Adds/updates one entry in this teacher's own users/{uid}.fcmTokens
   * map -- keyed by the token itself (not an array), so re-registering
   * the same browser/device just overwrites its own entry instead of
   * accumulating duplicates, and multiple devices can each hold their
   * own entry without clobbering each other. setDoc's own {merge:true}
   * performs a deep merge into the existing fcmTokens map, so sibling
   * tokens (other devices) are left untouched — see
   * services/pushNotificationService.js's own header comment.
   */
  async saveFcmToken(uid, token, metadata) {
    await setDoc(this._userDoc(uid), { fcmTokens: { [token]: metadata } }, { merge: true });
  }

  /** Removes exactly one token entry via Firestore's own dot-notation field path + deleteField() sentinel — never a read-modify-write of the whole fcmTokens map, and never touches any other device's own entry. */
  async removeFcmToken(uid, token) {
    await updateDoc(this._userDoc(uid), { [`fcmTokens.${token}`]: deleteField() });
  }
}

export const firestoreClassroomRepository = new FirestoreClassroomRepository();
