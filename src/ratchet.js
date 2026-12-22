/* Experimental classical Double Ratchet-style state machine; not an audited protocol. */
import { PROTOCOL_VERSION, encodeBase64, decodeCanonicalBase64 } from "./handshake.js";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
export const MAX_SKIPPED_KEYS = 256;
export const MAX_RATCHET_PLAINTEXT_BYTES = 32 * 1024;
const MAX_COUNTER = 0xffffffff;
const MAX_PENDING_OPERATIONS = 128;

function validateHeader(header) {
  if (!header || header.v !== PROTOCOL_VERSION ||
      !Number.isSafeInteger(header.pn) || header.pn < 0 || header.pn > MAX_COUNTER ||
      !Number.isSafeInteger(header.n) || header.n < 0 || header.n >= MAX_COUNTER) {
    throw new Error("Invalid ratchet header");
  }
  const dh = decodeCanonicalBase64(header.dh, 65);
  if (dh[0] !== 4) throw new Error("Invalid ratchet public key");
}

function headerAAD(header, context) {
  validateHeader(header);
  return enc.encode(JSON.stringify({
    v: PROTOCOL_VERSION, context: encodeBase64(context),
    dh: header.dh, pn: header.pn, n: header.n,
  }));
}

export async function generateDHKeyPair() {
  return crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits", "deriveKey"]);
}

export async function computeDHSecret(privKey, pubKey) {
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pubKey }, privKey, 256));
}

export async function hkdfRK(rk, dhSecret) {
  if (!(rk instanceof Uint8Array) || rk.length !== 32 || !(dhSecret instanceof Uint8Array) || dhSecret.length !== 32) {
    throw new Error("Invalid ratchet root material");
  }
  const key = await crypto.subtle.importKey("raw", dhSecret, "HKDF", false, ["deriveBits"]);
  const derived = new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: rk, info: enc.encode("PrivateLink-DoubleRatchet-Root-v2")
  }, key, 512));
  const result = { newRK: derived.slice(0, 32), newCK: derived.slice(32, 64) };
  derived.fill(0);
  return result;
}

export async function kdfCK(chainKey) {
  if (!(chainKey instanceof Uint8Array) || chainKey.length !== 32) throw new Error("Missing ratchet chain key");
  const key = await crypto.subtle.importKey("raw", chainKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return {
    messageKey: new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array([1]))),
    nextChainKey: new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array([2]))),
  };
}

export async function encryptWithMK(mkBytes, plaintext, additionalData) {
  if (typeof plaintext !== "string") throw new Error("Invalid plaintext");
  const bytes = enc.encode(plaintext);
  if (bytes.length > MAX_RATCHET_PLAINTEXT_BYTES) { bytes.fill(0); throw new Error("Plaintext limit exceeded"); }
  const key = await crypto.subtle.importKey("raw", mkBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  try {
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData, tagLength: 128 }, key, bytes);
    return { iv: encodeBase64(iv), ct: encodeBase64(ct) };
  } finally {
    bytes.fill(0);
  }
}

export async function decryptWithMK(mkBytes, ivB64, ctB64, additionalData) {
  const iv = decodeCanonicalBase64(ivB64, 12);
  const ciphertext = decodeCanonicalBase64(ctB64, 16, MAX_RATCHET_PLAINTEXT_BYTES + 16);
  const key = await crypto.subtle.importKey("raw", mkBytes, { name: "AES-GCM" }, false, ["decrypt"]);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv, additionalData, tagLength: 128
  }, key, ciphertext));
  try { return dec.decode(plaintext); }
  finally { plaintext.fill(0); }
}

export class DoubleRatchetSession {
  #queue = Promise.resolve();
  #pending = 0;
  #initializing = false;
  #initialized = false;
  #closed = false;

  constructor() {
    this.DHs = null;
    this.DHr = null;
    this.DHrRaw = null;
    this.RK = null;
    this.CKs = null;
    this.CKr = null;
    this.context = null;
    this.Ns = 0;
    this.Nr = 0;
    this.PN = 0;
    this.MKSKIP = new Map();
    this.ratchetCount = 0;
    this.isInitiator = false;
  }

  /** A session object is single-use. Reconnection creates a fresh object. */
  async init(initiator, root, localDH, remoteDHPub, remoteDHPubRawB64, context) {
    if (this.#closed || this.#initializing || this.#initialized) throw new Error("Session already initialized or closed");
    if (typeof initiator !== "boolean" || !(root instanceof Uint8Array) || root.length !== 32 ||
        !(context instanceof Uint8Array) || context.length !== 32) throw new Error("Invalid session material");
    const remoteBytes = decodeCanonicalBase64(remoteDHPubRawB64, 65);
    if (remoteBytes[0] !== 4 || encodeBase64(await crypto.subtle.exportKey("raw", remoteDHPub)) !== remoteDHPubRawB64) {
      throw new Error("Remote key does not match its encoding");
    }
    // The key export above is asynchronous; check the lifecycle again.
    if (this.#closed || this.#initializing || this.#initialized) throw new Error("Session already initialized or closed");
    this.#initializing = true;
    const next = new DoubleRatchetSession();
    try {
      next.isInitiator = initiator;
      next.DHs = localDH;
      next.DHr = remoteDHPub;
      next.DHrRaw = remoteDHPubRawB64;
      next.RK = root.slice();
      next.context = context.slice();
      const newCK = await next.#nextRoot();
      if (initiator) next.CKs = newCK;
      else next.CKr = newCK;
      if (this.#closed) throw new Error("Session closed");
      this.#commit(next);
      this.#initialized = true;
    } finally {
      next.#wipe();
      this.#initializing = false;
    }
  }

  /** Serialize state transactions at the crypto API boundary, not just the UI. */
  #transaction(operation) {
    if (this.#closed || !this.#initialized) return Promise.reject(new Error("Session unavailable"));
    if (this.#pending >= MAX_PENDING_OPERATIONS) return Promise.reject(new Error("Session operation limit exceeded"));
    this.#pending++;
    const task = this.#queue.then(async () => {
      if (this.#closed) throw new Error("Session closed");
      const next = this.#clone();
      try {
        const result = await operation(next);
        if (this.#closed) throw new Error("Session closed");
        this.#commit(next);
        return result;
      } finally {
        // Failed encryption/authentication never advances live state.
        next.#wipe();
      }
    });
    this.#queue = task.catch(() => {});
    return task.finally(() => { this.#pending--; });
  }

  encrypt(plaintext) {
    if (typeof plaintext !== "string" || plaintext.length > MAX_RATCHET_PLAINTEXT_BYTES) {
      return Promise.reject(new Error("Plaintext limit exceeded"));
    }
    return this.#transaction(next => next.#encryptInPlace(plaintext));
  }

  decrypt(packet) {
    try {
      if (!packet || packet.type !== "ratchet_msg") throw new Error("Invalid ratchet packet");
      validateHeader(packet.header);
      decodeCanonicalBase64(packet.iv, 12);
      decodeCanonicalBase64(packet.ct, 16, MAX_RATCHET_PLAINTEXT_BYTES + 16);
      // Snapshot input before queueing to prevent mutation while waiting.
      const snapshot = { type: packet.type, header: { v: packet.header.v, dh: packet.header.dh, pn: packet.header.pn, n: packet.header.n }, iv: packet.iv, ct: packet.ct };
      return this.#transaction(next => next.#decryptInPlace(snapshot));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  async #nextRoot() {
    const secret = await computeDHSecret(this.DHs.privateKey, this.DHr);
    try {
      const { newRK, newCK } = await hkdfRK(this.RK, secret);
      this.RK.fill(0);
      this.RK = newRK;
      return newCK;
    } finally { secret.fill(0); }
  }

  async #advanceChain(field) {
    const old = this[field];
    const { messageKey, nextChainKey } = await kdfCK(old);
    old.fill(0);
    this[field] = nextChainKey;
    return messageKey;
  }

  async #encryptInPlace(plaintext) {
    if (!this.CKs) {
      this.DHs = await generateDHKeyPair();
      this.CKs = await this.#nextRoot();
      this.PN = this.Ns;
      this.Ns = 0;
      this.ratchetCount++;
    }
    if (this.Ns >= MAX_COUNTER) throw new Error("Sending chain exhausted");
    const messageKey = await this.#advanceChain("CKs");
    try {
      const header = {
        v: PROTOCOL_VERSION, dh: encodeBase64(await crypto.subtle.exportKey("raw", this.DHs.publicKey)),
        pn: this.PN, n: this.Ns++,
      };
      const { iv, ct } = await encryptWithMK(messageKey, plaintext, headerAAD(header, this.context));
      return { type: "ratchet_msg", header, iv, ct };
    } finally { messageKey.fill(0); }
  }

  async #decryptInPlace(packet) {
    const { header, iv, ct } = packet;
    const aad = headerAAD(header, this.context);
    const skipKey = `${header.dh}:${header.n}`;
    if (this.MKSKIP.has(skipKey)) {
      const key = this.MKSKIP.get(skipKey);
      this.MKSKIP.delete(skipKey);
      try { return await decryptWithMK(key, iv, ct, aad); }
      finally { key.fill(0); }
    }
    if (header.dh !== this.DHrRaw) {
      await this.#skipMessageKeys(header.pn);
      await this.#dhRatchet(header.dh);
    }
    if (header.n < this.Nr) throw new Error("Replay or expired message key");
    await this.#skipMessageKeys(header.n);
    const messageKey = await this.#advanceChain("CKr");
    this.Nr++;
    try { return await decryptWithMK(messageKey, iv, ct, aad); }
    finally { messageKey.fill(0); }
  }

  async #skipMessageKeys(untilN) {
    if (!this.CKr) {
      if (untilN !== 0) throw new Error("Missing receiving chain");
      return;
    }
    const gap = Math.max(0, untilN - this.Nr);
    if (gap > MAX_SKIPPED_KEYS || this.MKSKIP.size + gap > MAX_SKIPPED_KEYS) {
      throw new Error("Skipped message limit exceeded");
    }
    while (this.Nr < untilN) {
      const key = await this.#advanceChain("CKr");
      this.MKSKIP.set(`${this.DHrRaw}:${this.Nr++}`, key);
    }
  }

  async #dhRatchet(remoteDHPubB64) {
    this.PN = this.Ns;
    this.Ns = 0;
    this.Nr = 0;
    this.DHrRaw = remoteDHPubB64;
    this.DHr = await crypto.subtle.importKey("raw", decodeCanonicalBase64(remoteDHPubB64, 65),
      { name: "ECDH", namedCurve: "P-256" }, false, []);
    this.CKr?.fill(0);
    this.CKr = await this.#nextRoot();
    this.DHs = await generateDHKeyPair();
    this.CKs?.fill(0);
    this.CKs = await this.#nextRoot();
    this.ratchetCount++;
  }

  #clone() {
    const next = new DoubleRatchetSession();
    for (const name of ["DHs", "DHr", "DHrRaw", "Ns", "Nr", "PN", "ratchetCount", "isInitiator"]) next[name] = this[name];
    for (const name of ["RK", "CKs", "CKr", "context"]) next[name] = this[name]?.slice() ?? null;
    next.MKSKIP = new Map([...this.MKSKIP].map(([key, value]) => [key, value.slice()]));
    return next;
  }

  #commit(next) {
    this.#wipe();
    for (const name of ["DHs", "DHr", "DHrRaw", "RK", "CKs", "CKr", "context", "Ns", "Nr", "PN", "MKSKIP", "ratchetCount", "isInitiator"]) {
      this[name] = next[name];
    }
    // Transferred buffers now belong only to the live state.
    next.RK = next.CKs = next.CKr = next.context = null;
    next.MKSKIP = new Map();
  }

  #wipe() {
    for (const name of ["RK", "CKs", "CKr", "context"]) {
      this[name]?.fill(0);
      this[name] = null;
    }
    this.MKSKIP.forEach(key => key.fill(0));
    this.MKSKIP.clear();
    this.DHs = this.DHr = this.DHrRaw = null;
    this.Ns = this.Nr = this.PN = this.ratchetCount = 0;
    this.isInitiator = false;
  }

  destroy() {
    // Closing cannot be undone by a queued or in-flight operation.
    this.#closed = true;
    this.#wipe();
  }
}
