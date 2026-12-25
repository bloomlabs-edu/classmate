/**
 * ui/components/TeacherPortalSidebar.js
 *
 * The persistent left navigation shell for the Teacher Classroom
 * workspace — new, per the approved reference images. Rendered into
 * its own top-level container (#teacher-sidebar in index.html),
 * separate from #app (see js/main.js), so every existing view file
 * keeps rendering into #app completely unchanged; this is a new
 * navigation LAYER on top of existing functionality, never a
 * replacement for how any view itself works.
 *
 * Nav items reuse existing routes wherever one already exists for
 * that concept. Two items have no existing 1:1 destination and reuse
 * the closest existing screen instead, documented here rather than
 * silently guessed:
 *   - "Class Mode" -> the existing Class Mode / Tracker route
 *     (#/classroom/{id}/class-mode) — the persistent, global
 *     quick-reach entry point into live teaching from anywhere in the
 *     classroom workspace (Learning Management, Timetable, Notebooks,
 *     Lesson Plans, Assessments, Goals, Teaching Programmes, Class
 *     Feed, ...), never routing through Home/Overview first. Labeled
 *     "Class Mode" (not "Students") and given the same `play` icon
 *     ui/views/ClassroomLandingView.js's own "Run Today's Class"
 *     button already uses for this identical destination — one
 *     consistent identity for "enter live teaching," not two
 *     differently-labeled doors to the same room. `id: 'students'` is
 *     kept internally unchanged (see ROUTE_NAME_TO_NAV_ID below) —
 *     only the label/icon a teacher actually sees changed.
 *   - "Reports" -> ui/views/ReportsView.js (#/classroom/{id}/reports),
 *     a real Bento-style landing page added specifically as the shared
 *     entry point into Recognition, Weekly Reports, and Scoreboard
 *     Archive — those three routes (plus this one) all highlight this
 *     same 'reports' nav item, since a teacher reaches all three
 *     through here now.
 *   - "Learning Circle" -> the existing Teaching Programmes list route
 *     (#/classroom/{id}/learning-programmes) — Learning Circle is a
 *     student-facing view of a Learning Programme
 *     (ui/student-portal/views/StudentLearningCircleView.js); there is
 *     no separate teacher-facing Learning Circle screen, only the
 *     Programme itself, which a teacher already manages from there.
 *
 * Every nav item renders with equal visual weight — the `starred`
 * flag below is generic, reusable infrastructure (see renderNavList())
 * but nothing currently sets it; Timetable's earlier star marker was a
 * development/reference-only marker, removed per explicit product
 * decision (Phase S), not a design feature to preserve or replace.
 */

import { createIcon } from './Icon.js';
import * as router from '../router.js';

const NAV_ITEMS = [
  { id: 'home', label: 'Home', icon: 'home', path: (classroomId) => `/classroom/${classroomId}` },
  { id: 'timetable', label: 'Timetable', icon: 'calendar', path: (classroomId) => `/classroom/${classroomId}/timetable` },
  { id: 'students', label: 'Class Mode', icon: 'play', path: (classroomId) => `/classroom/${classroomId}/class-mode` },
  { id: 'goals', label: 'Goals & Progress', icon: 'award', path: (classroomId) => `/classroom/${classroomId}/goals` },
  { id: 'notebooks', label: 'Notebooks', icon: 'book-open', path: (classroomId) => `/classroom/${classroomId}/notebooks` },
  { id: 'assessments', label: 'Assessments', icon: 'clipboard-list', path: (classroomId) => `/classroom/${classroomId}/assessments` },
  { id: 'lessonPlans', label: 'Lesson Plans', icon: 'file-text', path: (classroomId) => `/classroom/${classroomId}/lesson-plans` },
  { id: 'chapterPlans', label: 'Chapter Plans', icon: 'folder', path: (classroomId) => `/classroom/${classroomId}/chapter-plans` },
  { id: 'teachingProgrammes', label: 'Teaching Programmes', icon: 'graduation-cap', path: (classroomId) => `/classroom/${classroomId}/learning-programmes` },
  { id: 'classFeed', label: 'Class Feed', icon: 'message-circle', path: (classroomId) => `/classroom/${classroomId}/feed` },
  { id: 'learningCircle', label: 'Learning Circle', icon: 'users', path: (classroomId) => `/classroom/${classroomId}/learning-programmes` },
  { id: 'reports', label: 'Reports', icon: 'bar-chart-3', path: (classroomId) => `/classroom/${classroomId}/reports` },
];

/** Every existing router route name that should highlight one of the nav items above as active. Routes with no entry here (settings, setup, studentProfile, diagnostics, activitiesList, activityRoster, workRequestRoster, learningManagement, curriculumManagement) simply show the sidebar with nothing highlighted — none of them has a clean 1:1 nav item, and inventing one would misrepresent where they actually sit in this navigation. */
const ROUTE_NAME_TO_NAV_ID = {
  dashboard: 'home',
  timetable: 'timetable',
  tracker: 'students',
  goalManagement: 'goals',
  notebookTracker: 'notebooks',
  workRequestCreate: 'notebooks',
  notebookCheckpoints: 'notebooks',
  assessments: 'assessments',
  lessonPlansList: 'lessonPlans',
  lessonPlanBuilder: 'lessonPlans',
  lessonPlanReviewQueue: 'lessonPlans',
  lessonPlanReview: 'lessonPlans',
  learningProgrammesList: 'teachingProgrammes',
  learningProgrammeOverview: 'teachingProgrammes',
  learningProgrammeSettings: 'teachingProgrammes',
  programmeSession: 'teachingProgrammes',
  programmeSessionAttendance: 'teachingProgrammes',
  programmeSessionGoals: 'teachingProgrammes',
  programmeSessionObservations: 'teachingProgrammes',
  feed: 'classFeed',
  reports: 'reports',
  recognition: 'reports',
  weeklyReports: 'reports',
  scoreboardArchive: 'reports',
  scoreboardArchiveDetail: 'reports',
};

export function routeNameToActiveNavId(routeName) {
  return ROUTE_NAME_TO_NAV_ID[routeName] || null;
}

/**
 * `classroom` and `currentUser` are read-only here — this component
 * never mutates or saves anything, only navigates (via router.navigate,
 * the same function every existing view already uses for its own
 * internal links).
 */
export function renderTeacherPortalSidebar(container, { classroom, activeRouteName }) {
  container.innerHTML = '';
  container.className = 'teacher-sidebar';

  const activeNavId = routeNameToActiveNavId(activeRouteName);

  container.appendChild(renderClassroomIdentityCard(classroom));
  container.appendChild(renderNavList(classroom.id, activeNavId));
}

/** Hides the sidebar entirely — for routes outside the Teacher Classroom workspace (landing, teacher home, student portal, standalone Curriculum Management) where it has never applied. */
export function hideTeacherPortalSidebar(container) {
  container.innerHTML = '';
  container.className = '';
}

function renderClassroomIdentityCard(classroom) {
  const card = document.createElement('div');
  card.className = 'teacher-sidebar__classroom-card';

  const label = document.createElement('p');
  label.className = 'teacher-sidebar__classroom-label';
  label.textContent = 'Current Classroom';
  card.appendChild(label);

  const name = document.createElement('h2');
  name.className = 'teacher-sidebar__classroom-name';
  name.textContent = classroom.classroomName || classroom.gradeSection;
  card.appendChild(name);

  if (classroom.classroomName) {
    const subtitle = document.createElement('p');
    subtitle.className = 'teacher-sidebar__classroom-subtitle';
    subtitle.textContent = `${classroom.gradeSection} · ${classroom.schoolName}`;
    card.appendChild(subtitle);
  }

  card.appendChild(renderClassroomAccessSection(classroom));

  return card;
}

/**
 * Classroom Access — the single, permanent place in the teacher
 * interface to find every code that grants some kind of access to
 * this classroom, each one clearly labeled with who it's for, where it
 * works, and what it actually grants. Replaces the previous bare
 * "Class code: {code}" row (unlabeled — a teacher had no way to tell
 * from the sidebar alone that it was the CO-TEACHER code, distinct
 * from the Student code shown elsewhere on Invite Students) and the
 * separate "Invite Co-Teacher" panel below the nav list — both folded
 * in here instead of being spread across the sidebar.
 *
 * Collapsed by default (per explicit design requirement — this is
 * reference information, not something that needs to compete for
 * attention every time the sidebar renders). A real <button> drives
 * the toggle, so Enter/Space activation and focus are native — no
 * custom keyboard handling needed.
 *
 * Read-only, same invariant as this entire component (see this file's
 * own header comment): a classroom with no code generated yet for one
 * of these rows shows a short note pointing at Invite Students, rather
 * than generating one here — generation is a write, and a write as a
 * side effect of expanding a sidebar section is exactly the render/
 * write mixing this project has already hit a real bug from once (see
 * ui/views/StudentAccessView.js's own createInviteStudentsTile()
 * comment).
 *
 * Deliberately limited to the two codes directly implicated in the
 * confusion this redesign addresses (co-teacher, student) — Visitor
 * Access and Program Manager codes remain on Invite Students only, to
 * keep this change scoped to the reported problem rather than
 * relocating every access surface at once. Device Reset PIN is never
 * shown here at all — it is not an invitation code, and surfacing it
 * in a general "access" list would blur a device-security control
 * with an access-granting one.
 */
function renderClassroomAccessSection(classroom) {
  const section = document.createElement('div');
  section.className = 'teacher-sidebar__access-section';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'teacher-sidebar__access-toggle';
  toggle.setAttribute('aria-expanded', 'false');

  const toggleLabel = document.createElement('span');
  toggleLabel.textContent = 'Classroom Access';
  toggle.appendChild(toggleLabel);

  const chevron = createIcon('chevron-down', { size: 16, className: 'teacher-sidebar__access-chevron' });
  toggle.appendChild(chevron);

  const panel = document.createElement('div');
  panel.className = 'teacher-sidebar__access-panel';
  panel.hidden = true;

  const panelId = `teacher-sidebar-access-panel-${classroom.id}`;
  panel.id = panelId;
  toggle.setAttribute('aria-controls', panelId);

  toggle.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!expanded));
    panel.hidden = expanded;
    section.classList.toggle('teacher-sidebar__access-section--expanded', !expanded);
  });

  panel.appendChild(
    renderAccessCodeRow({
      code: classroom.classroomStudentJoinCode,
      who: 'Students',
      where: 'ClassMate Student Portal & Learning Hub',
      grants: 'View the roster and join as themselves — no sign-in required',
      missingHint: 'Not generated yet — open Invite Students to create one.',
    })
  );

  panel.appendChild(
    renderAccessCodeRow({
      code: classroom.classroomJoinCode,
      who: 'Co-Teachers',
      where: "ClassMate's Join a Classroom screen",
      grants: 'Full classroom access — students, scores, and settings',
      missingHint: 'Not generated yet — open Invite Students to create one.',
    })
  );

  section.appendChild(toggle);
  section.appendChild(panel);
  return section;
}

function renderAccessCodeRow({ code, who, where, grants, missingHint }) {
  const row = document.createElement('div');
  row.className = 'teacher-sidebar__access-row';

  const who_ = document.createElement('p');
  who_.className = 'teacher-sidebar__access-who';
  who_.textContent = who;
  row.appendChild(who_);

  if (!code) {
    const missing = document.createElement('p');
    missing.className = 'teacher-sidebar__access-missing';
    missing.textContent = missingHint;
    row.appendChild(missing);
    return row;
  }

  const meta = document.createElement('p');
  meta.className = 'teacher-sidebar__access-meta';
  meta.textContent = `${where} — ${grants}`;
  row.appendChild(meta);

  const codeLine = document.createElement('div');
  codeLine.className = 'teacher-sidebar__access-code-line';

  const codeText = document.createElement('span');
  codeText.className = 'teacher-sidebar__access-code';
  codeText.textContent = code;
  codeLine.appendChild(codeText);

  const actions = document.createElement('div');
  actions.className = 'teacher-sidebar__access-actions';

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'teacher-sidebar__copy-button';
  copyButton.setAttribute('aria-label', `Copy ${who} code`);
  copyButton.appendChild(createIcon('clipboard-list', { size: 14 }));
  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code);
      copyButton.classList.add('teacher-sidebar__copy-button--copied');
      setTimeout(() => copyButton.classList.remove('teacher-sidebar__copy-button--copied'), 1200);
    } catch (error) {
      console.error('[TeacherPortalSidebar] Failed to copy code:', error);
    }
  });
  actions.appendChild(copyButton);

  if (navigator.share) {
    const shareButton = document.createElement('button');
    shareButton.type = 'button';
    shareButton.className = 'teacher-sidebar__copy-button';
    shareButton.setAttribute('aria-label', `Share ${who} code`);
    shareButton.appendChild(createIcon('share-2', { size: 14 }));
    shareButton.addEventListener('click', async () => {
      try {
        await navigator.share({ title: 'ClassMate classroom code', text: `${who} code: ${code}` });
      } catch (error) {
        // Cancelled the native share sheet, or it's unavailable — no fallback needed here, Copy Code sits right next to it.
      }
    });
    actions.appendChild(shareButton);
  }

  codeLine.appendChild(actions);
  row.appendChild(codeLine);

  return row;
}

function renderNavList(classroomId, activeNavId) {
  const nav = document.createElement('nav');
  nav.className = 'teacher-sidebar__nav';

  NAV_ITEMS.forEach((item) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'teacher-sidebar__nav-item';
    if (item.starred) button.classList.add('teacher-sidebar__nav-item--starred');
    if (item.id === activeNavId) button.classList.add('teacher-sidebar__nav-item--active');

    button.appendChild(createIcon(item.icon, { size: 18, className: 'teacher-sidebar__nav-icon' }));

    const labelSpan = document.createElement('span');
    labelSpan.textContent = item.label;
    button.appendChild(labelSpan);

    if (item.starred) {
      const star = document.createElement('span');
      star.className = 'teacher-sidebar__star';
      star.textContent = '★';
      star.setAttribute('aria-hidden', 'true');
      button.appendChild(star);
    }

    button.addEventListener('click', () => router.navigate(item.path(classroomId)));
    nav.appendChild(button);
  });

  return nav;
}

