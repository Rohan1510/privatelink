import test from "node:test";
import assert from "node:assert/strict";
import { createSignedHandshake, verifySignedHandshake, deriveSessionMaterial, importConfirmationKey, createKeyConfirmation, verifyKeyConfirmation, HANDSHAKE_MAX_AGE_MS, PROTOCOL_VERSION } from "./handshake.js";
import { generateDHKeyPair, computeDHSecret, DoubleRatchetSession } from "./ratchet.js";

async function identity() {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { ...keys, publicKeyRaw: new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)) };
}

async function signedPair() {
  const [alice, bob, a, b] = await Promise.all([identity(), identity(), generateDHKeyPair(), generateDHKeyPair()]);
  const hello = await createSignedHandshake({ from: "alice", to: "bob", identity: alice, sessionPublicKey: a.publicKey });
  const reply = await createSignedHandshake({ from: "bob", to: "alice", identity: bob, sessionPublicKey: b.publicKey, replyTo: hello.nonce });
  return { hello, reply, a, b, alice, bob };
}

test("Signed handshake validates both identities, role binding and derives equal session material", async () => {
  const { hello, reply, a, b } = await signedPair();
  const va = await verifySignedHandshake(hello, { from: "alice", to: "bob", replyTo: "" });
  const vb = await verifySignedHandshake(reply, { from: "bob", to: "alice", replyTo: hello.nonce });
  const rootA = await deriveSessionMaterial(await computeDHSecret(a.privateKey, vb.peerSessionPub), hello, reply);
  const rootB = await deriveSessionMaterial(await computeDHSecret(b.privateKey, va.peerSessionPub), hello, reply);
  assert.deepEqual(rootA, rootB);
  const sa = new DoubleRatchetSession(), sb = new DoubleRatchetSession();
  await sa.init(true, rootA.root, a, vb.peerSessionPub, reply.sessionPub, rootA.context);
  await sb.init(false, rootB.root, b, va.peerSessionPub, hello.sessionPub, rootB.context);
  assert.equal(await sb.decrypt(await sa.encrypt("authenticated session")), "authenticated session");
  assert.equal(await sa.decrypt(await sb.encrypt("response")), "response");
});

test("Handshake rejects downgrade, wrong route, wrong challenge, expired timestamps and modified signed fields", async () => {
  const { hello, reply } = await signedPair();
  const expected = { from: "alice", to: "bob", replyTo: "" };
  for (const pkt of [
    { ...hello, v: PROTOCOL_VERSION - 1 },
    { ...hello, to: "eve" },
    { ...hello, timestamp: hello.timestamp + 1 },
    { ...hello, identityPub: reply.identityPub },
    { ...hello, sessionPub: reply.sessionPub },
    { ...hello, nonce: reply.nonce },
    { ...hello, sig: reply.sig },
    { ...hello, nonce: "AA==" },
  ]) await assert.rejects(verifySignedHandshake(pkt, expected));
  await assert.rejects(verifySignedHandshake(hello, { ...expected, now: hello.timestamp + HANDSHAKE_MAX_AGE_MS + 1 }));
  await assert.rejects(verifySignedHandshake(reply, { from: "bob", to: "alice", replyTo: reply.nonce }));
});

test("Reconnection changes transcript context even with the same test ephemeral key material", async () => {
  const { hello, reply, alice, bob, a, b } = await signedPair();
  const shared = await computeDHSecret(a.privateKey, b.publicKey);
  const first = await deriveSessionMaterial(shared, hello, reply);
  const h2 = await createSignedHandshake({ from: "alice", to: "bob", identity: alice, sessionPublicKey: a.publicKey });
  const r2 = await createSignedHandshake({ from: "bob", to: "alice", identity: bob, sessionPublicKey: b.publicKey, replyTo: h2.nonce });
  const second = await deriveSessionMaterial(shared, h2, r2);
  assert.notDeepEqual(first.context, second.context);
  assert.notDeepEqual(first.root, second.root);
  await assert.rejects(deriveSessionMaterial(shared, h2, reply));
});

test("both peers must prove knowledge of the transcript-bound confirmation key; reflection fails", async () => {
  const { hello, reply, a, b } = await signedPair();
  const left = await deriveSessionMaterial(await computeDHSecret(a.privateKey, b.publicKey), hello, reply);
  const right = await deriveSessionMaterial(await computeDHSecret(b.privateKey, a.publicKey), hello, reply);
  const ka = await importConfirmationKey(left.confirmationKey), kb = await importConfirmationKey(right.confirmationKey);
  const m = await createKeyConfirmation(ka, left.context, "initiator");
  const n = await createKeyConfirmation(kb, right.context, "responder");
  await verifyKeyConfirmation(m, kb, right.context, "initiator");
  await verifyKeyConfirmation(n, ka, left.context, "responder");
  await assert.rejects(verifyKeyConfirmation(m, ka, left.context, "responder"));
  await assert.rejects(verifyKeyConfirmation({ ...m, role: "responder" }, kb, right.context, "responder"));
  await assert.rejects(verifyKeyConfirmation(m, kb, new Uint8Array(32), "initiator"));
});
