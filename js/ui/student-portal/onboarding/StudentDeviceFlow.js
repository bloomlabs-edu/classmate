/**
 * ui/student-portal/onboarding/StudentDeviceFlow.js
 *
 * The default entry to the Student Portal. Walks: does this device
 * already have an approved profile? -> if so, verify the classroom it
 * points to still actually exists and this student is still a real
 * member of it -> if exactly one profile (and it's still valid),
 * resume as that student automatically -> if more than one, show a
 * small avatar picker among just those approved profiles -> if none
 * yet (or the ones that existed just failed validation), this is
 * treated as a fresh device: enter a classroom code -> pick a name
 * off the real roster -> approve it on this device (free — a fresh
 * device's first profile needs no PIN, see
 * studentDeviceService.js's header comment) and mark it joined
 * (teacher-visible) -> done.
 *
 * Stale-session recovery, not an application error: a teacher
 * deleting a classroom after a student already joined it on this
 * device used to leave that student stranded on an unrecoverable
 * "couldn't load your data" screen with no way back to Join
 * Classroom, because nothing here ever re-checked whether the
 * classroom a device's approved profile pointed to was still real
 * before resuming it automatically. Every approved profile on one
 * device is always from the same classroom (see
 * studentDeviceService.js's own structural rule), so one validation
 * check — against any single approved profile — is enough to know
 * whether *all* of them are now stale; if the classroom's gone, every
 * profile this device holds is cleared together, and the flow falls
 * through to the exact same "fresh device" join path as if nothing
 * had ever been approved here, with a plain explanation of what
 * happened rather than silence.
 *
 * Adding a *second* or third profile to an already-claimed device, or
 * removing one, happens elsewhere — see
 * StudentManageProfilesView.js — and does require the classroom's
 * Device Reset PIN. This file only ever adds a profile PIN-free in
 * the one case that's always safe: a device with nothing approved
 * yet (or nothing *validly* approved anymore).
 *
 * No enrollment-code step of any kind lives here — a classroom code
 * plus picking a real name off the roster is, by explicit product
 * decision, the complete and only requirement to enter the Student
 * Portal. This is intentionally the pre-identity-layer behavior,
 * restored deliberately after that layer's own onboarding gate
 * disrupted existing, working student logins.
 */

import * as studentDeviceService from '../../../services/studentDeviceService.js';
import * as studentAuthService from '../../../services/studentAuthService.js';
import * as studentJoinService from '../../../services/studentJoinService.js';
import { validateApprovedProfile } from '../../../services/studentPortalDataService.js';
import { renderStudentJoinClassroomView } from './StudentJoinClassroomView.js';
import { renderStudentRosterPickerView } from './StudentRosterPickerView.js';

/**
 * A genuinely unexpected failure validating an approved profile — NOT
 * "classroom gone" and NOT "needs to reconnect" (see
 * validateApprovedProfile()'s own header comment on why those two are
 * deliberately distinguished from everything else). Shown instead of
 * leaving the click with no visible response at all; does NOT touch
 * this device's approved-profile storage, since we don't actually know
 * anything is wrong with it — this could be a transient network
 * failure, and clearing a valid profile over that would be destructive
 * for no reason. "Try Again" simply re-runs the same flow from the top.
 */
function renderDeviceFlowError(container, { onRetry }) {
  container.innerHTML = '';
  const wrapper = document.createElement('div');
  wrapper.className = 'student-device-flow__error';

  const notice = document.createElement('p');
  notice.className = 'student-device-flow__error-notice';
  notice.textContent = "We couldn't check your classroom connection right now. Please try again.";
  wrapper.appendChild(notice);

  const retryButton = document.createElement('button');
  retryButton.type = 'button';
  retryButton.className = 'btn btn--secondary';
  retryButton.textContent = 'Try Again';
  retryButton.addEventListener('click', onRetry);
  wrapper.appendChild(retryButton);

  container.appendChild(wrapper);
}

/**
 * The fresh-device join path — also reused for stale-session recovery,
 * so a recovered device rejoins exactly the same way a brand-new one
 * would, just with an explanatory message attached.
 *
 * REMEDIATED sequencing (see
 * docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md): a fresh
 * device's first-ever profile always lands in slot 0 (studentDeviceService's
 * own "smallest unused slot" rule — this branch only ever runs with
 * zero existing approved profiles, so slot 0 is guaranteed free). This
 * device's own slot-0 Firebase Anonymous Auth identity is now
 * established right after the join code resolves — BEFORE a roster
 * name is even picked — so a real ID token already exists by the time
 * confirmStudentJoin() needs one. Previously, anonymous sign-in
 * happened much later (lazily, the first time some unrelated
 * student-portal service needed it); this is the one piece of this
 * flow that moved earlier, everything else about the roster-picker UX
 * is unchanged.
 */
function renderFreshJoinFlow(container, { onResolved, message }) {
  const FRESH_DEVICE_SLOT = 0;

  renderStudentJoinClassroomView(container, {
    message,
    onClassroomResolved: async ({ classroomId, rosterNames }) => {
      // Established now, not at write time — see this function's own
      // header comment.
      await studentAuthService.ensureAnonymousSignIn(FRESH_DEVICE_SLOT);

      renderStudentRosterPickerView(container, {
        students: rosterNames.map((student) => ({
          classroomId,
          studentId: student.studentId,
          studentName: student.studentName,
        })),
        onSelect: async (studentRef) => {
          const idToken = await studentAuthService.getIdTokenForSlot(FRESH_DEVICE_SLOT);
          const confirmResult = await studentJoinService.confirmStudentJoin({
            classroomId: studentRef.classroomId,
            studentId: studentRef.studentId,
            idToken,
          });
          if (!confirmResult.ok) {
            // The roster this device just saw came from a real server
            // read moments ago — a failure here means something
            // changed server-side in between (student removed, code
            // revoked) or a transient error. Re-render the same join
            // flow from the top rather than silently getting stuck.
            renderFreshJoinFlow(container, {
              onResolved,
              message: "That didn't work — please try again.",
            });
            return;
          }

          // Always succeeds here — this branch only runs for a fresh
          // (or freshly-recovered) device with zero valid approved
          // profiles, the one case that needs no PIN. See this file's
          // header comment. hasJoinedPortal is already set server-side
          // by confirmStudentJoin() above (see
          // functions/src/studentJoin/studentJoinRepository.js) — no
          // separate client write for it exists any more.
          studentDeviceService.addApprovedProfile(studentRef);
          studentDeviceService.setActiveProfile(studentRef);
          onResolved(studentRef);
        },
      });
    },
  });
}

export async function renderStudentDeviceFlow(container, { onResolved }) {
  let approved = studentDeviceService.getApprovedProfiles();

  if (approved.length > 0) {
    // Every approved profile on this device is always from the same
    // classroom (see studentDeviceService.js's own structural rule) —
    // checking any single one tells us whether all of them are still
    // valid, without needing to check each individually.
    let validation;
    try {
      validation = await validateApprovedProfile(approved[0]);
    } catch (error) {
      // Genuinely unexpected (not a rule-rejection, not "not found") —
      // surfaced distinctly rather than silently producing no response,
      // and deliberately NOT treated as a stale profile: a transient
      // failure here says nothing about whether this device's approved
      // profile is actually still good.
      console.error('[StudentDeviceFlow] validateApprovedProfile() failed unexpectedly:', error);
      renderDeviceFlowError(container, {
        onRetry: () => renderStudentDeviceFlow(container, { onResolved }),
      });
      return;
    }

    if (!validation.valid) {
      studentDeviceService.clearAllApprovedProfiles();
      approved = [];
      renderFreshJoinFlow(container, {
        onResolved,
        // 'permission-denied' means this device's own approved profile
        // predates the studentSessionLinks mechanism confirmStudentJoin()
        // now establishes (see validateApprovedProfile()'s own comment)
        // — the classroom itself is still there, so "no longer
        // available" would be actively misleading. Every other reason
        // ('not-found': classroom deleted, or student removed from the
        // roster) keeps the original message.
        message: validation.reason === 'permission-denied'
          ? 'Your classroom connection needs to be refreshed. Please reconnect using your classroom code.'
          : 'Your previous classroom is no longer available. Please join a classroom again.',
      });
      return;
    }
  }

  if (approved.length === 1) {
    studentDeviceService.setActiveProfile(approved[0]);
    onResolved(approved[0]);
    return;
  }

  if (approved.length > 1) {
    renderStudentRosterPickerView(container, {
      title: "Who's using ClassMate today?",
      students: approved,
      onSelect: (studentRef) => {
        studentDeviceService.setActiveProfile(studentRef);
        onResolved(studentRef);
      },
    });
    return;
  }

  renderFreshJoinFlow(container, { onResolved, message: null });
}
