import test from "node:test";
import assert from "node:assert/strict";
import {
  generateDHKeyPair,
  computeDHSecret,
  DoubleRatchetSession, MAX_SKIPPED_KEYS, MAX_RATCHET_PLAINTEXT_BYTES
} from "./ratchet.js";

test("Double Ratchet - Normal 2-way conversation and ratchet stepping", async () => {
  const aliceDH = await generateDHKeyPair();
  const bobDH = await generateDHKeyPair();

  const aliceDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", aliceDH.publicKey))));
  const bobDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", bobDH.publicKey))));

  // Pre-shared secret from ECDH
  const aliceShared = await computeDHSecret(aliceDH.privateKey, bobDH.publicKey);
  const bobShared = await computeDHSecret(bobDH.privateKey, aliceDH.publicKey);

  assert.deepEqual(aliceShared, bobShared, "Initial shared secrets must match");

  const aliceSession = new DoubleRatchetSession();
  const bobSession = new DoubleRatchetSession();

  await aliceSession.init(true, aliceShared, aliceDH, bobDH.publicKey, bobDHPubRaw, new Uint8Array(32).fill(1));
  await bobSession.init(false, bobShared, bobDH, aliceDH.publicKey, aliceDHPubRaw, new Uint8Array(32).fill(1));

  // Alice sends message 1
  const msg1 = "Hello Bob! Secret transmission 1";
  const pkt1 = await aliceSession.encrypt(msg1);
  const dec1 = await bobSession.decrypt(pkt1);
  assert.equal(dec1, msg1, "Bob must decrypt Alice's message 1");

  // Bob replies (triggers DH ratchet step)
  const msg2 = "Hi Alice! Received loud and clear";
  const pkt2 = await bobSession.encrypt(msg2);
  const dec2 = await aliceSession.decrypt(pkt2);
  assert.equal(dec2, msg2, "Alice must decrypt Bob's reply");
  assert.ok(aliceSession.ratchetCount >= 1, "Alice ratchet count must increment after DH ratchet step");
});

test("Double Ratchet - Out of order message arrival via MKSKIP", async () => {
  const aliceDH = await generateDHKeyPair();
  const bobDH = await generateDHKeyPair();

  const aliceDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", aliceDH.publicKey))));
  const bobDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", bobDH.publicKey))));

  const aliceShared = await computeDHSecret(aliceDH.privateKey, bobDH.publicKey);
  const bobShared = await computeDHSecret(bobDH.privateKey, aliceDH.publicKey);

  const aliceSession = new DoubleRatchetSession();
  const bobSession = new DoubleRatchetSession();

  await aliceSession.init(true, aliceShared, aliceDH, bobDH.publicKey, bobDHPubRaw, new Uint8Array(32).fill(1));
  await bobSession.init(false, bobShared, bobDH, aliceDH.publicKey, aliceDHPubRaw, new Uint8Array(32).fill(1));

  // Alice sends 3 consecutive messages
  const pkt1 = await aliceSession.encrypt("Packet 1");
  const pkt2 = await aliceSession.encrypt("Packet 2");
  const pkt3 = await aliceSession.encrypt("Packet 3");

  // Bob receives Packet 3 first (out of order)
  const dec3 = await bobSession.decrypt(pkt3);
  assert.equal(dec3, "Packet 3");

  // Bob receives Packet 1
  const dec1 = await bobSession.decrypt(pkt1);
  assert.equal(dec1, "Packet 1");

  // Bob receives Packet 2
  const dec2 = await bobSession.decrypt(pkt2);
  assert.equal(dec2, "Packet 2");
});

test("Double Ratchet - Replay attack rejection", async () => {
  const aliceDH = await generateDHKeyPair();
  const bobDH = await generateDHKeyPair();

  const aliceDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", aliceDH.publicKey))));
  const bobDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", bobDH.publicKey))));

  const aliceShared = await computeDHSecret(aliceDH.privateKey, bobDH.publicKey);
  const bobShared = await computeDHSecret(bobDH.privateKey, aliceDH.publicKey);

  const aliceSession = new DoubleRatchetSession();
  const bobSession = new DoubleRatchetSession();

  await aliceSession.init(true, aliceShared, aliceDH, bobDH.publicKey, bobDHPubRaw, new Uint8Array(32).fill(1));
  await bobSession.init(false, bobShared, bobDH, aliceDH.publicKey, aliceDHPubRaw, new Uint8Array(32).fill(1));

  const pkt1 = await aliceSession.encrypt("Unique message");
  const dec1 = await bobSession.decrypt(pkt1);
  assert.equal(dec1, "Unique message");

  // Attempt to replay pkt1
  await assert.rejects(
    async () => {
      await bobSession.decrypt(pkt1);
    },
    /OperationError|Error/i,
    "Replayed packet must be rejected"
  );
});

test("Double Ratchet - Ciphertext tampering rejection", async () => {
  const aliceDH = await generateDHKeyPair();
  const bobDH = await generateDHKeyPair();

  const aliceDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", aliceDH.publicKey))));
  const bobDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", bobDH.publicKey))));

  const aliceShared = await computeDHSecret(aliceDH.privateKey, bobDH.publicKey);
  const bobShared = await computeDHSecret(bobDH.privateKey, aliceDH.publicKey);

  const aliceSession = new DoubleRatchetSession();
  const bobSession = new DoubleRatchetSession();

  await aliceSession.init(true, aliceShared, aliceDH, bobDH.publicKey, bobDHPubRaw, new Uint8Array(32).fill(1));
  await bobSession.init(false, bobShared, bobDH, aliceDH.publicKey, aliceDHPubRaw, new Uint8Array(32).fill(1));

  const pkt = await aliceSession.encrypt("Authentic content");

  // Tamper with ciphertext
  const tamperedPkt = JSON.parse(JSON.stringify(pkt));
  const rawCt = Uint8Array.from(atob(tamperedPkt.ct), (c) => c.charCodeAt(0));
  rawCt[0] ^= 0xff; // Flip bits
  tamperedPkt.ct = btoa(String.fromCharCode(...rawCt));

  await assert.rejects(
    async () => {
      await bobSession.decrypt(tamperedPkt);
    },
    /OperationError|Error/i,
    "Tampered packet must fail AES-GCM decryption"
  );
});

test("Double Ratchet - Session state destruction", async () => {
  const aliceDH = await generateDHKeyPair();
  const bobDH = await generateDHKeyPair();
  const bobDHPubRaw = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", bobDH.publicKey))));
  const shared = await computeDHSecret(aliceDH.privateKey, bobDH.publicKey);

  const session = new DoubleRatchetSession();
  await session.init(true, shared, aliceDH, bobDH.publicKey, bobDHPubRaw, new Uint8Array(32).fill(1));

  assert.ok(session.RK !== null, "RK initialized");
  session.destroy();

  assert.equal(session.RK, null, "RK nullified on destroy");
  assert.equal(session.CKs, null, "CKs nullified on destroy");
  assert.equal(session.MKSKIP.size, 0, "MKSKIP cleared on destroy");
});

async function pair(context = new Uint8Array(32).fill(7)) {
  const a = await generateDHKeyPair(), b = await generateDHKeyPair();
  const raw = async key => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", key))));
  const [ap, bp] = await Promise.all([raw(a.publicKey), raw(b.publicKey)]);
  const secret = await computeDHSecret(a.privateKey, b.publicKey);
  const alice = new DoubleRatchetSession(), bob = new DoubleRatchetSession();
  await Promise.all([alice.init(true, secret, a, b.publicKey, bp, context), bob.init(false, secret, b, a.publicKey, ap, context)]);
  secret.fill(0);
  return { alice, bob };
}

test("Concurrent sends and receives are serialized inside the ratchet", async () => {
  const { alice, bob } = await pair();
  const messages = Array.from({ length: 12 }, (_, i) => "concurrent " + i);
  const packets = await Promise.all(messages.map(m => alice.encrypt(m)));
  assert.deepEqual(packets.map(p => p.header.n), messages.map((_, i) => i));
  assert.deepEqual(await Promise.all(packets.map(p => bob.decrypt(p))), messages);
  await alice.decrypt(await bob.encrypt("bootstrap reply"));
  const [left, right] = await Promise.all([alice.encrypt("left"), bob.encrypt("right")]);
  assert.deepEqual(await Promise.all([bob.decrypt(left), alice.decrypt(right)]), ["left", "right"]);
});

test("Tampered header, ciphertext and IV fail without consuming valid receive state", async () => {
  const { alice, bob } = await pair();
  const packet = await alice.encrypt("still valid");
  const before = bob.CKr.slice();
  await assert.rejects(bob.decrypt({ ...packet, header: { ...packet.header, n: 1 } }));
  await assert.rejects(bob.decrypt({ ...packet, iv: "AA==" }));
  const ct = Uint8Array.from(atob(packet.ct), ch => ch.charCodeAt(0));
  ct[ct.length - 1] ^= 1;
  await assert.rejects(bob.decrypt({ ...packet, ct: btoa(String.fromCharCode(...ct)) }));
  assert.equal(bob.Nr, 0);
  assert.deepEqual(bob.CKr, before);
  assert.equal(await bob.decrypt(packet), "still valid");
  await assert.rejects(bob.decrypt(packet));
});

test("A failed oversized send does not advance the sending chain", async () => {
  const { alice, bob } = await pair();
  const before = alice.CKs.slice();
  await assert.rejects(alice.encrypt("✓".repeat(MAX_RATCHET_PLAINTEXT_BYTES)));
  assert.equal(alice.Ns, 0);
  assert.deepEqual(alice.CKs, before);
  const packet = await alice.encrypt("ok after rejection");
  assert.equal(packet.header.n, 0);
  assert.equal(await bob.decrypt(packet), "ok after rejection");
});

test("Reconnection does not accept records from an earlier session", async () => {
  const old = await pair(new Uint8Array(32).fill(1));
  const packet = await old.alice.encrypt("old");
  old.alice.destroy(); old.bob.destroy();
  const fresh = await pair(new Uint8Array(32).fill(2));
  await assert.rejects(fresh.bob.decrypt(packet));
  assert.equal(await fresh.bob.decrypt(await fresh.alice.encrypt("fresh")), "fresh");
});

test("Destroy prevents queued operations from resurrecting state", async () => {
  const { alice } = await pair();
  const a = alice.encrypt("first");
  const b = alice.encrypt("second");
  await Promise.resolve(); // let the first Web Crypto operation begin
  alice.destroy();
  await assert.rejects(a);
  await assert.rejects(b);
  await assert.rejects(alice.encrypt("later"));
  assert.equal(alice.RK, null);
  assert.equal(alice.CKs, null);
  assert.equal(alice.MKSKIP.size, 0);
});

test("Skipped-key cache and counters are bounded; rejected gaps do not mutate state", async () => {
  const { alice, bob } = await pair();
  const first = await alice.encrypt("first");
  const old = bob.CKr.slice();
  await assert.rejects(bob.decrypt({ ...first, header: { ...first.header, n: MAX_SKIPPED_KEYS + 1 } }), /limit/i);
  await assert.rejects(bob.decrypt({ ...first, header: { ...first.header, n: Number.MAX_SAFE_INTEGER } }));
  assert.equal(bob.MKSKIP.size, 0);
  assert.deepEqual(bob.CKr, old);
  assert.equal(await bob.decrypt(first), "first");
});

test("Session context is authenticated even if test key material is reused", async () => {
  const a = await generateDHKeyPair(), b = await generateDHKeyPair();
  const raw = async key => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", key))));
  const root = await computeDHSecret(a.privateKey, b.publicKey);
  const alice = new DoubleRatchetSession(), bob = new DoubleRatchetSession();
  await alice.init(true, root, a, b.publicKey, await raw(b.publicKey), new Uint8Array(32).fill(1));
  await bob.init(false, root, b, a.publicKey, await raw(a.publicKey), new Uint8Array(32).fill(2));
  await assert.rejects(bob.decrypt(await alice.encrypt("wrong context")));
  assert.equal(bob.Nr, 0);
});

test("A tampered skipped packet preserves its key for the authentic packet", async () => {
  const { alice, bob } = await pair();
  const first = await alice.encrypt("first delayed");
  const second = await alice.encrypt("second");
  assert.equal(await bob.decrypt(second), "second");
  assert.equal(bob.MKSKIP.size, 1);
  const altered = Uint8Array.from(atob(first.ct), ch => ch.charCodeAt(0));
  altered[0] ^= 1;
  await assert.rejects(bob.decrypt({ ...first, ct: btoa(String.fromCharCode(...altered)) }));
  assert.equal(bob.MKSKIP.size, 1);
  assert.equal(await bob.decrypt(first), "first delayed");
  assert.equal(bob.MKSKIP.size, 0);
});

test("Committed chain updates erase old buffers and use distinct successive keys", async () => {
  const { alice } = await pair();
  const before = alice.CKs;
  const snapshot = before.slice();
  await alice.encrypt("one");
  assert.ok(before.every(byte => byte === 0));
  assert.notDeepEqual(alice.CKs, snapshot);
  const next = alice.CKs.slice();
  await alice.encrypt("two");
  assert.notDeepEqual(alice.CKs, next);
});
