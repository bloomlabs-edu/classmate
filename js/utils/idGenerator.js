/**
 * utils/idGenerator.js
 *
 * Generates unique identifiers for new records (students, teams, events)
 * before they're persisted.
 */

export function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID.
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * A short, human-shareable classroom join code — deliberately not a
 * UUID (models/Classroom.js's `id`), since that's meant to be read
 * aloud or typed by a co-teacher joining a classroom, not just stored.
 * 6 characters, uppercase, excludes visually ambiguous characters
 * (0/O, 1/I/L) so it's easy to say and type correctly.
 *
 * ALPHABET/LENGTH DELIBERATELY UNCHANGED (joinCodes enumeration
 * remediation): only the RANDOMNESS SOURCE below changed, from
 * Math.random() (not cryptographically secure) to crypto.getRandomValues()
 * (this module is client/browser-only, same as generateId() above —
 * every evergreen browser has supported this for well over a decade).
 * Any code already generated, stored in joinCodes/{code}, or already
 * shared with a co-teacher remains exactly as valid and resolvable as
 * before — this is a drop-in replacement of the RNG only, fully
 * backward compatible. (The real fix for the enumeration vulnerability
 * this code's low ~30-bit entropy exposed is the rate-limited
 * `joinClassroomByCode` Cloud Function — see firestore.rules' own
 * joinCodes/{code} comment and functions/src/classroomJoin/ — a CSPRNG
 * alone does not change the entropy, only removes the secondary risk
 * of a predictable (seedable/replayable) generator on top of it.)
 */
const JOIN_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const JOIN_CODE_LENGTH = 6;

/**
 * Uniform index in [0, alphabet.length) via rejection sampling over a
 * single cryptographically-secure random byte — avoids the modulo bias
 * a plain `randomByte % alphabetLength` would introduce (256 is not an
 * exact multiple of 31, so the naive approach would make the last
 * 256 % 31 = 9 alphabet characters very slightly more likely than the
 * rest). Throws rather than silently falling back to Math.random() if
 * the Web Crypto API is unavailable — a silently-weakened join code is
 * worse than a loud failure here, unlike generateId() above (a plain
 * unique identifier, not a security-sensitive secret, where a
 * timestamp-based fallback is an acceptable degradation).
 */
function randomAlphabetIndex() {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('generateJoinCode() requires the Web Crypto API (crypto.getRandomValues), which is unavailable in this environment.');
  }
  const alphabetSize = JOIN_CODE_ALPHABET.length;
  const rejectionCeiling = 256 - (256 % alphabetSize);
  const byteBuffer = new Uint8Array(1);
  let value;
  do {
    crypto.getRandomValues(byteBuffer);
    value = byteBuffer[0];
  } while (value >= rejectionCeiling);
  return value % alphabetSize;
}

export function generateJoinCode() {
  let code = '';
  for (let i = 0; i < JOIN_CODE_LENGTH; i++) {
    code += JOIN_CODE_ALPHABET[randomAlphabetIndex()];
  }
  return code;
}

/**
 * A short numeric PIN a teacher reads aloud to approve adding or
 * removing a student profile on an already-claimed device (see
 * services/studentDeviceService.js's trusted-device model). Numeric
 * and short deliberately — this gets typed on a phone's number pad in
 * front of the class, not copy-pasted, so it should be quick to say
 * and quick to enter. Not a security boundary against a determined
 * attacker; a low-friction "the teacher was actually asked" gate.
 */
const DEVICE_RESET_PIN_LENGTH = 4;

export function generateDeviceResetPin() {
  let pin = '';
  for (let i = 0; i < DEVICE_RESET_PIN_LENGTH; i++) {
    pin += Math.floor(Math.random() * 10);
  }
  return pin;
}
