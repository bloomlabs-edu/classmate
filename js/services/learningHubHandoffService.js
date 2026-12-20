/**
 * services/learningHubHandoffService.js
 *
 * Client side of the Cross-Project Student Handoff's MINT step — called
 * when a signed-in Student Mode device slot taps "Open Learning Hub"
 * (see ui/student-portal/views/StudentJourneyView.js's own Learning Hub
 * Explore card). Mirrors services/studentJoinService.js's own
 * fetch/error-shape conventions, including duplicating
 * getFunctionsBaseUrl() rather than extracting a shared helper for it —
 * that file's own header comment documents this as the established
 * convention in this codebase.
 *
 * Deliberately NOT the same thing as
 * services/learningHubLaunchUrlService.js, which builds a plain,
 * unsigned `?entry=<type>:<id>` CONTENT launch URL for a teacher-curated
 * resource (see that file's own header comment — it carries no identity
 * at all, and is never the right place to hook this). This service
 * instead calls the `mintLearningHubHandoff` Cloud Function
 * (functions/src/studentHandoff/mintHandoffEndpoint.js) to mint a
 * single-use, server-verified identity handoff token scoped to this
 * exact device slot's own already-joined classroom — never a
 * client-built URL, never a raw identity claim.
 *
 * Reuses, never duplicates, the existing "is this device slot genuinely
 * signed in" check: services/studentAuthService.js's own
 * getAuthForActiveProfile() (which itself resolves the active profile's
 * own stable slot and ensures that slot's Firebase Anonymous Auth
 * identity is signed in) — the server side then independently re-proves
 * "genuinely joined THIS classroom" via that slot's own
 * `studentSessionLinks` document (see mintHandoffEndpoint.js's own
 * header comment); this file never assumes join state on its own.
 *
 * Public interface: openLearningHub() -> Promise<
 *   { ok: true, learningHubRedirectUrl: string } |
 *   { ok: false, reason: 'not_joined' | 'rate_limited' | 'network' | 'error' }
 * >
 * Never throws — every failure, including a genuine transport failure,
 * is collapsed into this same `{ ok: false, reason }` shape, matching
 * studentJoinService.js's own "a failure is a normal domain outcome
 * here, not an exception the caller must separately catch" convention.
 * The caller (StudentJourneyView.js) decides what to show for each
 * `reason` — this service only ever reports what happened.
 */
import { PRODUCTION_HOSTNAMES } from './firestoreEnvironment.js';
import * as studentDeviceService from './studentDeviceService.js';
import * as studentAuthService from './studentAuthService.js';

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
 * Confirms the device's own currently-active profile slot is genuinely
 * signed in, mints a handoff token for its classroom, and returns the
 * redirect URL to hand to `window.location.href` — this function never
 * performs the redirect itself, so a caller can show its own
 * loading/error UI around this call without this service reaching into
 * the DOM.
 */
export async function openLearningHub() {
  const activeProfile = studentDeviceService.getActiveProfile();
  if (!activeProfile) {
    // No approved profile active on this device at all — there is no
    // classroom to mint a handoff for. Same NOT_JOINED-shaped outcome
    // the server itself would return for a slot with no
    // studentSessionLinks entry, so the caller only has one case to
    // handle either way.
    return { ok: false, reason: 'not_joined' };
  }

  let auth;
  try {
    auth = await studentAuthService.getAuthForActiveProfile();
  } catch (error) {
    console.error('[learningHubHandoffService] Failed to resolve the active profile’s own slot:', error);
    return { ok: false, reason: 'network' };
  }
  if (!auth) {
    return { ok: false, reason: 'not_joined' };
  }

  let idToken;
  try {
    idToken = await studentAuthService.getIdTokenForSlot(auth.slotIndex);
  } catch (error) {
    console.error('[learningHubHandoffService] Failed to obtain an ID token for the active slot:', error);
    return { ok: false, reason: 'network' };
  }

  let response;
  try {
    response = await fetch(`${getFunctionsBaseUrl()}/mintLearningHubHandoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ classroomId: activeProfile.classroomId }),
    });
  } catch (error) {
    console.error('[learningHubHandoffService] mintLearningHubHandoff request failed:', error);
    return { ok: false, reason: 'network' };
  }

  if (response.status === 429) return { ok: false, reason: 'rate_limited' };

  const data = await response.json().catch(() => null);
  if (!response.ok || !data) return { ok: false, reason: 'error' };
  if (!data.ok) {
    return { ok: false, reason: data.error === 'not_joined' ? 'not_joined' : 'error' };
  }

  return { ok: true, learningHubRedirectUrl: data.learningHubRedirectUrl };
}
