/**
 * ui/student-portal/views/StudentManageProfilesView.js
 *
 * Replaces the old, permanent "Switch Student" button — reached from
 * Profile as "Manage Students" instead (see this project's CHANGELOG
 * for the security redesign this implements). This is where the
 * *rare, administrative* actions live: adding a 2nd/3rd student to
 * this device, or removing one — both gated by the classroom's Device
 * Reset PIN (see StudentDevicePinPromptView.js). Switching between
 * profiles already approved on this device is still free from right
 * here too — tapping a row just signs in as that student, no PIN.
 *
 * Deliberately does not let a student add a profile from a different
 * classroom — services/studentDeviceService.js's addApprovedProfile()
 * enforces that structurally; this view just surfaces the resulting
 * DIFFERENT_CLASSROOM reason as a plain message rather than trying to
 * work around it.
 */

import * as studentDeviceService from '../../../services/studentDeviceService.js';
import * as workspaceService from '../../../services/workspaceService.js';
import * as studentAuthService from '../../../services/studentAuthService.js';
import * as studentJoinService from '../../../services/studentJoinService.js';
import { renderStudentDevicePinPromptView } from '../onboarding/StudentDevicePinPromptView.js';
import { renderStudentRosterPickerView } from '../onboarding/StudentRosterPickerView.js';
import { createAvatarElement } from '../../components/AvatarDisplay.js';
import { createBackButton } from '../../components/BackButton.js';

export function renderStudentManageProfilesView(container, { onBack, onProfilesChanged }) {
  container.innerHTML = '';

  const approved = studentDeviceService.getApprovedProfiles();
  const activeProfile = studentDeviceService.getActiveProfile();
  const classroomId = approved[0]?.classroomId;

  const wrapper = document.createElement('div');
  wrapper.className = 'student-manage-profiles';

  const backButton = createBackButton(onBack);
  wrapper.appendChild(backButton);

  const title = document.createElement('h1');
  title.className = 'student-section__title';
  title.textContent = 'Manage Students';
  wrapper.appendChild(title);

  const subtitle = document.createElement('p');
  subtitle.className = 'student-manage-profiles__subtitle';
  subtitle.textContent = 'This device remembers up to 3 students. Tap a name to switch — no PIN needed for that.';
  wrapper.appendChild(subtitle);

  const list = document.createElement('div');
  list.className = 'student-manage-profiles__list';

  approved.forEach((studentRef) => {
    const row = document.createElement('div');
    row.className = 'student-manage-profiles__row';

    const switchButton = document.createElement('button');
    switchButton.type = 'button';
    switchButton.className = 'student-manage-profiles__switch';
    switchButton.appendChild(createAvatarElement({ studentId: studentRef.studentId, name: studentRef.studentName, size: 44, useDefaultIfMissing: true }));

    const nameEl = document.createElement('span');
    nameEl.className = 'student-manage-profiles__name';
    nameEl.textContent = studentRef.studentId === activeProfile?.studentId ? `${studentRef.studentName} (Active)` : studentRef.studentName;
    switchButton.appendChild(nameEl);

    switchButton.addEventListener('click', () => {
      studentDeviceService.setActiveProfile(studentRef);
      onProfilesChanged();
    });
    row.appendChild(switchButton);

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'btn btn--text btn--danger-text student-manage-profiles__remove';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => {
      const confirmed = window.confirm(`Remove ${studentRef.studentName} from this device? You'll need the Device Reset PIN.`);
      if (!confirmed) return;
      promptForPin({
        classroomId: studentRef.classroomId,
        message: `Ask your teacher for the Device Reset PIN to remove ${studentRef.studentName}.`,
        onVerified: () => {
          studentDeviceService.removeApprovedProfile(studentRef.studentId);
          renderStudentManageProfilesView(container, { onBack, onProfilesChanged });
        },
      });
    });
    row.appendChild(removeButton);

    list.appendChild(row);
  });
  wrapper.appendChild(list);

  const addSection = document.createElement('div');
  addSection.className = 'student-manage-profiles__add-section';

  if (studentDeviceService.isAtCapacity()) {
    const capacityNote = document.createElement('p');
    capacityNote.className = 'student-manage-profiles__note';
    capacityNote.textContent = 'This device already has the maximum of 3 students. Remove one to add another.';
    addSection.appendChild(capacityNote);
  } else {
    const addButton = document.createElement('button');
    addButton.type = 'button';
    addButton.className = 'btn btn--primary';
    addButton.textContent = 'Add Another Student';
    addButton.addEventListener('click', () => {
      promptForPin({
        classroomId,
        message: 'Ask your teacher for the Device Reset PIN to add another student to this device.',
        onVerified: async () => {
          // Reads through this device's already-approved, already
          // session-linked first profile's own per-slot Firestore
          // instance (see workspaceService.getClassroomOnceAsStudent()'s
          // own comment) — any existing approved profile's identity
          // works equally well here, since the new rule's session-link
          // check is classroom-scoped, not student-scoped.
          const existingSlot = studentDeviceService.getSlotForStudent(approved[0].studentId);
          const classroom = existingSlot === null ? null : await workspaceService.getClassroomOnceAsStudent(classroomId, existingSlot);
          if (!classroom) return;
          const alreadyApprovedIds = new Set(approved.map((p) => p.studentId));
          const availableStudents = classroom.teams
            .flatMap((team) => team.students)
            .filter((student) => !alreadyApprovedIds.has(student.id))
            .map((student) => ({ classroomId, studentId: student.id, studentName: student.name }));

          renderRosterPickerForAdding(availableStudents);
        },
      });
    });
    addSection.appendChild(addButton);
  }
  wrapper.appendChild(addSection);

  container.appendChild(wrapper);

  function promptForPin({ classroomId: pinClassroomId, message, onVerified }) {
    renderStudentDevicePinPromptView(container, {
      classroomId: pinClassroomId,
      message,
      onVerified,
      onCancel: () => renderStudentManageProfilesView(container, { onBack, onProfilesChanged }),
    });
  }

  function renderRosterPickerForAdding(availableStudents) {
    renderStudentRosterPickerView(container, {
      title: 'Add which student?',
      students: availableStudents,
      onSelect: async (studentRef) => {
        // REMEDIATED (see docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md):
        // a real, server-verified studentSessionLinks entry must exist
        // for this NEW slot's own anonymous uid before
        // addApprovedProfile() commits it locally — otherwise every
        // subsequent read for this profile (Recognition, Goals,
        // Notebooks, ...) would fail under the new rule. Mirrors
        // ui/student-portal/onboarding/StudentDeviceFlow.js's own
        // fresh-join sequencing exactly, just for this device's 2nd/3rd
        // slot instead of its 1st.
        const newSlot = studentDeviceService.getNextAvailableSlot();
        if (newSlot === null) {
          window.alert('This device already has the maximum of 3 students.');
          return;
        }

        const idToken = await studentAuthService.getIdTokenForSlot(newSlot);
        const confirmResult = await studentJoinService.confirmStudentJoin({
          classroomId: studentRef.classroomId,
          studentId: studentRef.studentId,
          idToken,
        });
        if (!confirmResult.ok) {
          window.alert("Couldn't add this student right now. Please try again.");
          renderStudentManageProfilesView(container, { onBack, onProfilesChanged });
          return;
        }

        const result = studentDeviceService.addApprovedProfile(studentRef);
        if (!result.success) {
          window.alert(
            result.reason === 'AT_CAPACITY'
              ? 'This device already has the maximum of 3 students.'
              : "This student isn't in the same classroom as the others on this device."
          );
        }
        renderStudentManageProfilesView(container, { onBack, onProfilesChanged });
      },
    });
  }
}
