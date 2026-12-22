import assert from "node:assert/strict";
import test from "node:test";
import {
  isValidFingerprint, normalizeFingerprint, peerTrustState,
  verifyPeerFingerprint, revokePeerPin, loadTrustedStore, saveTrustedStore,
} from "./trustStore.js";

const A = "ABCD E123 0123 4567 89AB CDEF 0123 4567";
const B = "0000 1111 2222 3333 4444 5555 6666 7777";
const PEER = "pl-test-peer";

test("trust store accepts the fingerprint format displayed by the UI", () => {
  assert.equal(isValidFingerprint(A), true);
  assert.equal(isValidFingerprint("ABCDEFGH0123456789ABCDEF01234567"), false);
  assert.equal(normalizeFingerprint(A.toLowerCase().replaceAll(" ", "")), A);
  assert.equal(normalizeFingerprint(A.slice(0, -1)), null);
  assert.equal(normalizeFingerprint(""), null);
});

test("unknown peer and saved contact claims do not grant verified trust", () => {
  assert.equal(peerTrustState({}, PEER, A), "unverified");
  assert.equal(peerTrustState({ another: A }, PEER, A), "unverified");
  assert.equal(peerTrustState(Object.create({ [PEER]: A }), PEER, A), "unverified");
});

test("first-time verification requires the complete independent fingerprint", () => {
  assert.equal(verifyPeerFingerprint({}, PEER, A, undefined), null);
  assert.equal(verifyPeerFingerprint({}, PEER, A, B), null);
  const pins = verifyPeerFingerprint({}, PEER, A, A.toLowerCase());
  assert.equal(peerTrustState(pins, PEER, A), "verified");
});

test("changed keys cannot replace an existing pin without explicit matching input", () => {
  const pins = verifyPeerFingerprint({}, PEER, A, A);
  assert.equal(peerTrustState(pins, PEER, B), "changed");
  assert.equal(verifyPeerFingerprint(pins, PEER, B, A), null);
  assert.equal(peerTrustState(pins, PEER, A), "verified");
  const renewed = verifyPeerFingerprint(pins, PEER, B, B);
  assert.equal(peerTrustState(renewed, PEER, B), "verified");
  assert.equal(peerTrustState(renewed, PEER, A), "changed");
});

test("revoking a pin requires independent verification the next time", () => {
  const pins = verifyPeerFingerprint({}, PEER, A, A);
  assert.equal(peerTrustState(revokePeerPin(pins, PEER), PEER, A), "unverified");
});

test("legacy trust is never promoted; explicit pins persist and storage failure is reported", () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map([["privatelink-trust", JSON.stringify({ [PEER]: A })]]);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  }});
  try {
    assert.equal(peerTrustState(loadTrustedStore(), PEER, A), "unverified");
    assert.equal(saveTrustedStore(verifyPeerFingerprint({}, PEER, A, A)), true);
    assert.equal(peerTrustState(loadTrustedStore(), PEER, A), "verified");
    assert.equal(saveTrustedStore(revokePeerPin(loadTrustedStore(), PEER)), true);
    assert.equal(peerTrustState(loadTrustedStore(), PEER, A), "unverified");
    globalThis.localStorage.setItem = () => { throw new Error("storage denied"); };
    assert.equal(saveTrustedStore({ [PEER]: A }), false);
  } finally {
    if (old) Object.defineProperty(globalThis, "localStorage", old);
    else delete globalThis.localStorage;
  }
});
