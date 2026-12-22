// PrivateLink's experimental v2 handshake. Not an interoperable Signal protocol.
export const PROTOCOL_VERSION = 2;
export const HANDSHAKE_MAX_AGE_MS = 60_000;
const enc = new TextEncoder();
const PEER_ID = /^[a-zA-Z0-9_:-]{1,128}$/;

export function encodeBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function decodeCanonicalBase64(value, minBytes, maxBytes = minBytes) {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4 ||
      value.length % 4 !== 0) throw new Error("Invalid encoded field");
  const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  if (bytes.length < minBytes || bytes.length > maxBytes || encodeBase64(bytes) !== value) {
    throw new Error("Invalid encoded field");
  }
  return bytes;
}

function unsignedFields(pkt) {
  return {
    v: pkt.v, from: pkt.from, to: pkt.to, identityPub: pkt.identityPub,
    sessionPub: pkt.sessionPub, nonce: pkt.nonce, replyTo: pkt.replyTo, timestamp: pkt.timestamp,
  };
}

function signatureInput(pkt) {
  return enc.encode(JSON.stringify({ domain: "PrivateLink-signed-handshake-v2", ...unsignedFields(pkt) }));
}

function validateFields(pkt) {
  if (!pkt || pkt.type !== "handshake" || pkt.v !== PROTOCOL_VERSION ||
      typeof pkt.from !== "string" || !PEER_ID.test(pkt.from) ||
      typeof pkt.to !== "string" || !PEER_ID.test(pkt.to) || pkt.from === pkt.to ||
      !Number.isSafeInteger(pkt.timestamp) || pkt.timestamp < 0 ||
      typeof pkt.replyTo !== "string") throw new Error("Invalid handshake");
  const identity = decodeCanonicalBase64(pkt.identityPub, 65);
  const session = decodeCanonicalBase64(pkt.sessionPub, 65);
  if (identity[0] !== 4 || session[0] !== 4) throw new Error("Invalid public key encoding");
  decodeCanonicalBase64(pkt.nonce, 16);
  if (pkt.replyTo !== "") decodeCanonicalBase64(pkt.replyTo, 16);
  return { identity, session };
}

export async function createSignedHandshake({ from, to, identity, sessionPublicKey, replyTo = "", timestamp = Date.now() }) {
  const packet = {
    type: "handshake", v: PROTOCOL_VERSION, from, to,
    identityPub: encodeBase64(identity.publicKeyRaw),
    sessionPub: encodeBase64(await crypto.subtle.exportKey("raw", sessionPublicKey)),
    nonce: encodeBase64(crypto.getRandomValues(new Uint8Array(16))),
    replyTo, timestamp,
  };
  validateFields(packet);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, identity.privateKey, signatureInput(packet));
  return { ...packet, sig: encodeBase64(sig) };
}

export async function verifySignedHandshake(pkt, { from, to, replyTo, now = Date.now() }) {
  const { identity, session } = validateFields(pkt);
  if (pkt.from !== from || pkt.to !== to || pkt.replyTo !== replyTo ||
      Math.abs(now - pkt.timestamp) > HANDSHAKE_MAX_AGE_MS) throw new Error("Handshake binding or freshness failed");
  const snapshot = { type: "handshake", ...unsignedFields(pkt), sig: pkt.sig };
  const signature = decodeCanonicalBase64(snapshot.sig, 64);
  const identityKey = await crypto.subtle.importKey("raw", identity, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, identityKey, signature, signatureInput(snapshot))) {
    throw new Error("Handshake signature rejected");
  }
  const sessionKey = await crypto.subtle.importKey("raw", session, { name: "ECDH", namedCurve: "P-256" }, true, []);
  // Return a canonical snapshot rather than keeping a reference to mutable received data.
  return { packet: snapshot, peerIdentityPubRaw: identity, peerSessionPub: sessionKey };
}

/** Bind the initial root secret and every message's AAD to both signed hellos. */
export async function deriveSessionMaterial(sharedSecret, initiatorHello, responderHello) {
  if (!(sharedSecret instanceof Uint8Array) || sharedSecret.length !== 32) throw new Error("Invalid shared secret");
  validateFields(initiatorHello);
  validateFields(responderHello);
  if (initiatorHello.replyTo !== "" || responderHello.replyTo !== initiatorHello.nonce ||
      initiatorHello.from !== responderHello.to || initiatorHello.to !== responderHello.from ||
      initiatorHello.nonce === responderHello.nonce) throw new Error("Invalid handshake transcript");
  const transcript = enc.encode(JSON.stringify({
    domain: "PrivateLink-session-transcript-v2",
    initiator: { ...unsignedFields(initiatorHello), sig: initiatorHello.sig },
    responder: { ...unsignedFields(responderHello), sig: responderHello.sig },
  }));
  const context = new Uint8Array(await crypto.subtle.digest("SHA-256", transcript));
  const key = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);
  const derived = new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: context, info: enc.encode("PrivateLink-initial-material-v2")
  }, key, 512));
  try {
    return { root: derived.slice(0, 32), confirmationKey: derived.slice(32), context };
  } finally { derived.fill(0); }
}

export async function importConfirmationKey(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new Error("Invalid confirmation key");
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function confirmationInput(context, role) {
  if (!(context instanceof Uint8Array) || context.length !== 32 || !["initiator", "responder"].includes(role)) throw new Error("Invalid key confirmation");
  return enc.encode(JSON.stringify({ domain: "PrivateLink-key-confirm-v2", v: PROTOCOL_VERSION, context: encodeBase64(context), role }));
}

export async function createKeyConfirmation(key, context, role) {
  const mac = await crypto.subtle.sign("HMAC", key, confirmationInput(context, role));
  return { type: "key_confirm", v: PROTOCOL_VERSION, role, mac: encodeBase64(mac) };
}

export async function verifyKeyConfirmation(packet, key, context, expectedRole) {
  if (!packet || packet.type !== "key_confirm" || packet.v !== PROTOCOL_VERSION || packet.role !== expectedRole) throw new Error("Invalid key confirmation");
  const mac = decodeCanonicalBase64(packet.mac, 32);
  if (!await crypto.subtle.verify("HMAC", key, mac, confirmationInput(context, expectedRole))) throw new Error("Key confirmation rejected");
}
