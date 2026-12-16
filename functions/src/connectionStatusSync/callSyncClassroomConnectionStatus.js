/**
 * functions/src/connectionStatusSync/callSyncClassroomConnectionStatus.js
 *
 * Calls Learning Hub's syncClassroomConnectionStatus Cloud Function —
 * the SAME service-to-service Google OIDC pattern already proven in
 * production by functions/src/learnerProfileOwnership.js (impersonate
 * a narrowly-scoped service account for this one outbound call only;
 * this function's own runtime identity keeps normal Firestore access
 * for everything else). A SEPARATE, dedicated service account from
 * learnerProfileOwnership.js's own LEARNING_HUB_PROFILE_VERIFIER_SERVICE_ACCOUNT
 * — least privilege: a function that pushes connection-status changes
 * should not carry the same grant as one that verifies profile
 * ownership, even though both call into the same Learning Hub project.
 *
 * DEPLOY-TIME IAM PREREQUISITE (not performed by this change, not
 * verifiable from code — same caveat learnerProfileOwnership.js's own
 * header comment already states for its own service account):
 *   1. A real GCP service account named exactly
 *      CLASSMATE_CONNECTION_SYNC_SERVICE_ACCOUNT below must exist in
 *      project classmate-302c2.
 *   2. This function's own default runtime service account needs
 *      roles/iam.serviceAccountTokenCreator on that service account.
 *   3. That service account needs roles/run.invoker on Learning Hub's
 *      syncClassroomConnectionStatus function specifically, nothing
 *      broader.
 * A missing grant anywhere in this chain fails closed via the same
 * try/catch below as every other failure mode — not a special case.
 *
 * No shared secret, API key, or Firestore credential of any kind
 * crosses this boundary.
 */
import { GoogleAuth, Impersonated, IdTokenClient } from 'google-auth-library';

export const CLASSMATE_CONNECTION_SYNC_SERVICE_ACCOUNT =
  'learning-hub-connection-sync@classmate-302c2.iam.gserviceaccount.com';

/**
 * Matches the established timeout pattern this bridge already uses
 * for its own cross-project call (Learning Hub's own
 * redeemClassroomConnection.js, FETCH_TIMEOUT_MS) -- an AbortController,
 * not a bare `timeout` config option, so the exact same mechanism is
 * used on both sides of this bridge. A single hop (this call makes no
 * further chained cross-project calls of its own, unlike
 * redeemClassroomConnection.js's three-cold-start chain), so a much
 * shorter ceiling is appropriate. Comfortably below
 * processConnectionSyncOutbox.js's own LEASE_DURATION_MS (3 minutes):
 * a hung request must resolve to a counted failure and release its
 * lease well before the lease would otherwise expire on its own,
 * so a timeout always reaches completeFailure() rather than silently
 * leaving the entry to be reclaimed later with no attempt recorded.
 */
export const CALL_TIMEOUT_MS = 30_000;

/**
 * Exactly where Learning Hub's sync endpoint is deployed — a fixed
 * module constant, not environment-configured, for the identical
 * reason LEARNING_HUB_OWNERSHIP_ENDPOINT_URL (learnerProfileOwnership.js)
 * and VERIFY_LEARNER_CONNECTION_URL (Learning Hub's own
 * redeemClassroomConnection.js) are both fixed: this pins the OIDC
 * audience and names the one specific cross-project endpoint this
 * module is allowed to call. No new environment variable is
 * introduced anywhere by this change — deliberately, to avoid adding
 * to the one operational-fragility category already identified in
 * this bridge (the gitignored LEARNING_HUB_FIREBASE_PROJECT_ID
 * incident).
 */
export const SYNC_CLASSROOM_CONNECTION_STATUS_URL =
  'https://us-central1-learning-hub-b2586.cloudfunctions.net/syncClassroomConnectionStatus';

function buildImpersonatedGoogleAuth() {
  return {
    getIdTokenClient: async (targetAudience) => {
      const sourceClient = await new GoogleAuth().getClient();
      const impersonated = new Impersonated({
        sourceClient,
        targetPrincipal: CLASSMATE_CONNECTION_SYNC_SERVICE_ACCOUNT,
        lifetime: 60,
      });
      return new IdTokenClient({ idTokenProvider: impersonated, targetAudience });
    },
  };
}

/**
 * @param {object} params
 * @param {string} params.learnerProfileId
 * @param {string} params.classroomId
 * @param {'ACTIVE'|'REVOKED'} params.status
 * @param {number} params.versionSeconds
 * @param {number} params.versionNanos
 * @param {string} params.eventId
 * @param {object} [deps]
 * @param {{getIdTokenClient: (targetUrl: string) => Promise<{request: (opts: object) => Promise<{status: number, data: unknown}>}>}} [deps.googleAuth] - TEST-ONLY override
 * @param {string} [deps.url] - TEST-ONLY override
 * @param {number} [deps.timeoutMs] - TEST-ONLY override
 * @returns {Promise<boolean>} true only on a genuine 200 {ok:true} response; false for every failure mode, uniformly -- including a timeout, which this function resolves to `false` just like a network error or a non-2xx response, never leaving the caller waiting indefinitely
 */
export async function callSyncClassroomConnectionStatus(
  { learnerProfileId, classroomId, status, versionSeconds, versionNanos, eventId },
  deps = {}
) {
  const googleAuth = deps.googleAuth ?? buildImpersonatedGoogleAuth();
  const url = deps.url ?? SYNC_CLASSROOM_CONNECTION_STATUS_URL;
  const timeoutMs = deps.timeoutMs ?? CALL_TIMEOUT_MS;

  let client;
  try {
    client = await googleAuth.getIdTokenClient(url);
  } catch {
    // Covers a genuine client-construction/authentication failure AND
    // "missing configuration" (no ambient GCP credentials available at
    // all) -- the real, unmocked failure mode in any environment
    // without gcloud/ADC configured, matching learnerProfileOwnership.js's
    // own proven test for this exact path.
    return false;
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await client.request({
      url,
      method: 'POST',
      data: { learnerProfileId, classroomId, status, versionSeconds, versionNanos, eventId },
      validateStatus: () => true,
      signal: controller.signal,
    });
  } catch {
    // Covers a genuine network/transport error AND an abort fired by
    // the timeout above -- both collapse to the same `false`, exactly
    // like every other failure mode here, so the worker's own
    // completeFailure() always runs and the lease is always released
    // (see processConnectionSyncOutbox.js) rather than this call
    // leaving the invocation hanging until the platform itself kills
    // it before any accounting happens.
    return false;
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (!response || response.status !== 200) {
    return false;
  }

  const data = response.data;
  if (!data || typeof data !== 'object' || data.ok !== true) {
    return false;
  }

  return true;
}
