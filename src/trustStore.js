/* Verified fingerprint pins. Contacts and legacy click-to-trust records are not proof of verification. */
const TRUST_DB_KEY = "privatelink-verified-trust-v2";
const MAX_TRUSTED_ENTRIES = 100;
const FINGERPRINT_REGEX = /^[A-F0-9]{4}(?: [A-F0-9]{4}){7}$/;
const PEER_ID_REGEX = /^[a-zA-Z0-9_:-]{1,128}$/;

export function isValidFingerprint(fp) {
  return typeof fp === "string" && FINGERPRINT_REGEX.test(fp);
}

function isValidPeerId(id) {
  return typeof id === "string" && PEER_ID_REGEX.test(id);
}

/** Accept only a complete 128-bit displayed fingerprint, with optional whitespace. */
export function normalizeFingerprint(value) {
  if (typeof value !== "string" || value.length > 128) return null;
  const hex = value.replace(/\s/g, "").toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(hex)) return null;
  return hex.match(/.{4}/g).join(" ");
}

function cleanPins(map) {
  const clean = Object.create(null);
  if (!map || typeof map !== "object" || Array.isArray(map)) return clean;
  const entries = Object.entries(map).filter(([id, fp]) => isValidPeerId(id) && isValidFingerprint(fp));
  for (const [id, fp] of entries.slice(-MAX_TRUSTED_ENTRIES)) clean[id] = fp;
  return clean;
}

export function loadTrustedStore() {
  try {
    // Deliberately do not migrate the old store: its entries may have been
    // established by clicking Trust Identity or importing an unsigned invite.
    return cleanPins(JSON.parse(localStorage.getItem(TRUST_DB_KEY) || "{}"));
  } catch {
    return Object.create(null);
  }
}

export function saveTrustedStore(map) {
  try {
    localStorage.setItem(TRUST_DB_KEY, JSON.stringify(cleanPins(map)));
    return true;
  } catch {
    return false;
  }
}

/** Only an explicit pin for this routing ID can authenticate an incoming key. */
export function peerTrustState(pins, peerId, presentedFingerprint) {
  if (!isValidPeerId(peerId) || !isValidFingerprint(presentedFingerprint)) return "unverified";
  const pin = Object.hasOwn(pins ?? {}, peerId) ? pins[peerId] : null;
  if (!isValidFingerprint(pin)) return "unverified";
  return pin === presentedFingerprint ? "verified" : "changed";
}

/** Return a new pin set only when independent input matches the signed key. */
export function verifyPeerFingerprint(pins, peerId, presentedFingerprint, suppliedFingerprint) {
  if (!isValidPeerId(peerId) || !isValidFingerprint(presentedFingerprint) ||
      normalizeFingerprint(suppliedFingerprint) !== presentedFingerprint) return null;
  const next = cleanPins(pins);
  delete next[peerId];
  next[peerId] = presentedFingerprint;
  return cleanPins(next);
}

export function revokePeerPin(pins, peerId) {
  const next = cleanPins(pins);
  delete next[peerId];
  return next;
}
