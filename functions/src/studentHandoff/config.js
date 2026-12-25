/**
 * functions/src/studentHandoff/config.js
 *
 * Non-secret configuration for the Cross-Project Student Handoff (see
 * docs/architecture/STUDENT_LEARNING_HUB_HANDOFF.md) — a signed-in
 * ClassMate Student Mode device slot (services/studentAuthService.js,
 * anonymous Firebase Auth, confirmed via `studentSessionLinks` — see
 * ../studentJoin/studentJoinRepository.js) taps "Open Learning Hub" and
 * is handed an opaque, single-use token that Learning Hub's own backend
 * redeems server-to-server (see functions/src/redeemStudentHandoff.js,
 * learning-hub repository) to resolve the same classroom/student context
 * without ever putting a raw identity claim in a URL.
 *
 * RATE LIMITING — same posture as ../studentJoin/config.js's own header
 * comment: reuses the EXACT rate-limiter primitive
 * (functions/src/deviceSignIn/rateLimiter.js) rather than inventing a
 * second one. `mintLearningHubHandoff` is reached by an already
 * anonymously-authenticated device slot (never a fully anonymous
 * caller — see mintLearningHubHandoffEndpoint.js's own header comment),
 * so it is uid-keyed, matching `confirmStudentJoin`'s own reasoning —
 * accountable, so a slightly more generous budget than the public,
 * IP-keyed endpoints is fine, but still bounded: a compromised or
 * buggy device slot must never be able to mint unlimited handoff
 * tokens.
 *
 * TOKEN_TTL_MS — a FEW MINUTES, deliberately short: this token only
 * ever needs to survive the single redirect hop from ClassMate's own
 * Student Mode shell to Learning Hub's boot sequence. 5 minutes is
 * generous headroom for a slow redirect/cold start without leaving a
 * meaningfully long window for a leaked/intercepted token to be
 * replayed (replay is additionally impossible regardless, once used —
 * see handoffTokenRepository.js's own single-use `used` flag — TTL is
 * a second, independent control, not the only one).
 *
 * HANDOFF_AUDIENCE — the audience-binding tag stored on every minted
 * token and checked again at redemption (see
 * handoffTokenRepository.js's own redeemHandoffToken()). This has
 * nothing to do with an OIDC "aud" claim (there is no JWT here at all
 * — see this feature's own design note below) — it exists purely so a
 * `classroomHandoffTokens/{tokenId}` document can never be confused
 * with, or reused as, some other credential this app might one day
 * store in a similarly-shaped collection. A single, fixed, versioned
 * literal — bump the version suffix (never reuse "v1") if this token's
 * contract ever changes incompatibly.
 *
 * WHY AN OPAQUE SERVER-SIDE NONCE, NOT A SIGNED JWT: this handoff needs
 * single-use/burn semantics (a redeemed token must never work again) —
 * a signed JWT alone cannot express that without a server-side
 * denylist, which collapses back to exactly this design (a mutable,
 * server-owned record) but with an extra, unneeded signing/verification
 * layer bolted on top. A high-entropy random token ID, looked up
 * against a server-side record ClassMate alone controls, is simpler,
 * requires no new crypto dependency, and is this codebase's own
 * established pattern for "a credential a server must be able to
 * invalidate" — see e.g. the device-signin pairing code's own
 * `deviceSignInSessions` record. "Signed" in this design's own stated
 * requirements is satisfied by the fact that only ClassMate's backend
 * can ever mint a valid tokenId (an attacker cannot forge one without
 * guessing a 256-bit random value) — not by a cryptographic signature
 * over a payload.
 */

export const RATE_LIMITS = Object.freeze({
  mintLearningHubHandoff: Object.freeze({ maxAttempts: 20, windowMs: 60 * 1000 }),
});

/** 5 minutes — see this file's own header comment for why this is short and why that's sufficient. */
export const TOKEN_TTL_MS = 5 * 60 * 1000;

/** See this file's own header comment on HANDOFF_AUDIENCE. */
export const HANDOFF_AUDIENCE = 'classmate-student-to-learning-hub-handoff-v1';

/** 256 bits of CSPRNG entropy, base64url-encoded — sized as a machine-delivered (never human-typed) bearer capability, matching this codebase's own existing high-entropy design precedent (see js/models/LearnerConnection.js's own header comment contrasting its 50-bit human-typed verification code against "the security review's own 256-bit design for... the machine-delivered case" — this token IS that machine-delivered case). */
export const TOKEN_BYTE_LENGTH = 32;

/**
 * Exactly the same placeholder Learning Hub Hosting origin
 * js/services/learningHubLaunchUrlService.js's own
 * LEARNING_HUB_HOST_PLACEHOLDER already uses — Learning Hub has no
 * other real, deployed Hosting origin today (see that file's own header
 * comment). Duplicated here (not imported) because that file is a
 * client-side (browser ESM) module with no reachable import path from
 * this Cloud Functions runtime; the single-source-of-truth risk this
 * duplication would normally raise is accepted here the same way it is
 * implicitly everywhere else a cross-project URL is hardcoded as a
 * module constant in this bridge (see learnerProfileOwnership.js's own
 * LEARNING_HUB_OWNERSHIP_ENDPOINT_URL header comment) — update BOTH
 * locations together if Learning Hub ever gets a real production host.
 *
 * The query param is deliberately `handoff`, never `entry` — Learning
 * Hub's own app.js reserves `?entry=<type>:<id>` exclusively for
 * content-routing deep links (see app/app.js's own ENTRY_HANDLERS/
 * tryHandleEntryParam header comment in the learning-hub repository);
 * reusing it here would make an auth-bearing credential indistinguishable
 * from a plain content link to that function, and would collide outright
 * if a future entry type were ever named "handoff". This URL carries
 * ONLY the opaque tokenId — never a raw classroomId/studentId/identity
 * claim — per this feature's own explicit design requirement.
 */
export const LEARNING_HUB_HANDOFF_REDIRECT_BASE_URL = 'https://learning-hub-b2586.web.app';
