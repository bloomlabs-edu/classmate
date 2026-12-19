/**
 * services/studentJoinService.js
 *
 * The client half of the Student Join flow (see
 * functions/src/studentJoin/studentJoinEndpoints.js and
 * docs/architecture/CLASSROOM_READ_SECURITY_REMEDIATION.md) — isolates
 * both new Cloud Functions calls behind a small API, same "no UI
 * component touches fetch() directly" convention as
 * services/deviceSignInTvService.js/deviceSignInApprovalService.js,
 * whose own `getFunctionsBaseUrl()` this deliberately duplicates rather
 * than extracts a shared helper for (the established convention in this
 * codebase — see deviceSignInTvService.js's own header comment).
 *
 * Replaces the pre-remediation `workspaceService.resolveStudentJoinCode()`
 * / `markStudentJoinedPortal()` pair, which both read/wrote
 * `classrooms/{id}` directly from the client (the former via the now-
 * removed `|| true` rule; the latter via a write that always silently
 * failed — see that function's own former doc comment). Neither
 * function here ever reads or writes the classroom document at all —
 * both are thin wrappers around the two trusted Cloud Functions.
 */
import { PRODUCTION_HOSTNAMES } from './firestoreEnvironment.js';

const PROJECT_ID = 'classmate-302c2';
const REGION = 'us-central1';
const DEFAULT_FUNCTIONS_EMULATOR_HOST = '127.0.0.1';
const DEFAULT_FUNCTIONS_EMULATOR_PORT = 5001;

function getFunctionsBaseUrl() {
  const hostname = typeof window !== 'undefined' ? window.location?.hostname : null;
  if (typeof hostname === 'string' && PRODUCTION_HOSTNAMES.includes(hostname)) {
    return `https://${REGION}-${PROJECT_ID}.cloudfunctions.net`;
  }
  return `http://${DEFAULT_FUNCTIONS_EMULATOR_HOST}:${DEFAULT_FUNCTIONS_EMULATOR_PORT}/${PROJECT_ID}/${REGION}`;
}

/**
 * Step 1 — resolves a student join code to `{ classroomId, rosterNames }`
 * (`rosterNames` is `[{ studentId, studentName, teamName }]`), or
 * `{ ok: false, reason }` (`'not_found'` for any invalid/expired code —
 * deliberately not distinguishable from any other failure reason, see
 * the endpoint's own anti-oracle comment — `'rate_limited'` for a 429,
 * `'error'` for anything else). Never throws.
 */
export async function joinWithStudentCode(studentJoinCode) {
  try {
    const response = await fetch(`${getFunctionsBaseUrl()}/joinWithStudentCode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentJoinCode }),
    });
    if (response.status === 429) return { ok: false, reason: 'rate_limited' };
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) return { ok: false, reason: 'error' };
    if (!data.ok) return { ok: false, reason: 'not_found' };
    return { ok: true, classroomId: data.classroomId, rosterNames: data.rosterNames || [] };
  } catch (error) {
    console.error('[studentJoinService] joinWithStudentCode() failed:', error);
    return { ok: false, reason: 'error' };
  }
}

/**
 * Step 2 — confirms a roster-name pick, requiring the device's own,
 * already-established Firebase Anonymous Auth ID token (see
 * services/studentAuthService.js's ensureAnonymousSignIn() — must have
 * already run for this exact slot before calling this). Returns
 * `{ ok: true, classroomId, studentId }` on success (including a safe
 * replay of an already-confirmed join), or `{ ok: false, reason }`
 * (`'not_found'` for any invalid pairing — wrong studentId, stale
 * classroom, reassignment attempt — `'rate_limited'`, `'error'`). Never
 * throws.
 */
export async function confirmStudentJoin({ classroomId, studentId, idToken }) {
  try {
    const response = await fetch(`${getFunctionsBaseUrl()}/confirmStudentJoin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ classroomId, studentId }),
    });
    if (response.status === 429) return { ok: false, reason: 'rate_limited' };
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) return { ok: false, reason: 'error' };
    if (!data.ok) return { ok: false, reason: 'not_found' };
    return { ok: true, classroomId: data.classroomId, studentId: data.studentId };
  } catch (error) {
    console.error('[studentJoinService] confirmStudentJoin() failed:', error);
    return { ok: false, reason: 'error' };
  }
}
