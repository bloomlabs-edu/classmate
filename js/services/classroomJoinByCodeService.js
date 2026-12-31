/**
 * services/classroomJoinByCodeService.js
 *
 * The co-teacher/program-manager "Join a Classroom by Code" action's
 * authenticated Cloud Function call — see
 * functions/src/classroomJoin/classroomJoinEndpoints.js's own header
 * comment for the full design this implements, and
 * services/workspaceService.js's joinClassroomByCode() for the one
 * caller.
 *
 * Isolates this one authenticated Cloud Functions call behind a small
 * API, same convention as services/learnerConnectionActivationService.js
 * and services/deviceSignInApprovalService.js — requires the teacher's
 * own Firebase ID token (services/authService.js's getIdToken()).
 *
 * Deliberately a separate file from repositories/
 * firestoreClassroomRepository.js (that file no longer implements code
 * resolution or the self-join write at all — both moved server-side,
 * see firestore.rules' own joinCodes/{code} comment for why) — this is
 * a Cloud Functions call, not a Firestore write, matching this app's
 * existing split between Firestore repositories and Cloud-Function-
 * calling services.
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

async function postJson(path, idToken, body) {
  const response = await fetch(`${getFunctionsBaseUrl()}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  return { httpStatus: response.status, data };
}

/**
 * Resolves `code` and, on success, adds the caller as a member with
 * whatever role that code grants — both steps performed server-side,
 * atomically, by the one trusted process. Returns `{ok: true,
 * classroomId, role}` on success, or `{ok: false, reason}`
 * (`'unauthenticated'`, `'invalid_request'`, `'not_found'` — covers
 * both "no such code" and "role not self-joinable," anti-oracle, same
 * as the function's own `invalid_or_expired` — `'rate_limited'`, or
 * `'error'`) for every other case — never throws, matching
 * deviceSignInApprovalService.js's own convention.
 */
export async function joinClassroomByCode(idToken, { code, displayName }) {
  if (!idToken) return { ok: false, reason: 'unauthenticated' };
  try {
    const { httpStatus, data } = await postJson('joinClassroomByCode', idToken, { code, displayName });
    if (httpStatus === 401) return { ok: false, reason: 'unauthenticated' };
    if (httpStatus === 400) return { ok: false, reason: 'invalid_request' };
    if (httpStatus === 429) return { ok: false, reason: 'rate_limited' };
    if (!data?.ok) return { ok: false, reason: data?.error === 'invalid_or_expired' ? 'not_found' : data?.error || 'error' };
    return { ok: true, classroomId: data.classroomId, role: data.role };
  } catch (error) {
    console.error('[classroomJoinByCodeService] joinClassroomByCode() failed:', error);
    return { ok: false, reason: 'error' };
  }
}
