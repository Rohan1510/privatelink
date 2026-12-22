import test from "node:test";
import assert from "node:assert/strict";
import { queueSessionPacket, sendSessionEnvelope, receiveSessionEnvelope, MAX_SESSION_PACKETS } from "./sessionTransport.js";

test("session transport orders concurrent encrypt, send and receive operations", async () => {
  const events = [];
  const session = { ratchet: {
    encrypt: async value => { events.push("encrypt"); return value; },
    decrypt: async value => { events.push("decrypt"); return value; },
  }};
  const conn = { open: true, send: () => events.push("send") };
  await Promise.all([
    sendSessionEnvelope(session, conn, () => true, { kind: "chat", text: "hello" }),
    receiveSessionEnvelope(session, () => true, JSON.stringify({ kind: "chat", text: "world" }), () => events.push("deliver")),
    sendSessionEnvelope(session, conn, () => true, { kind: "chat", text: "again" }),
  ]);
  assert.deepEqual(events, ["encrypt", "send", "decrypt", "deliver", "encrypt", "send"]);
});

test("stale session after encryption is never sent onto another connection", async () => {
  let active = true, sent = false, resolveEncryption, started;
  const begin = new Promise(resolve => { started = resolve; });
  const session = { ratchet: { encrypt: () => { started(); return new Promise(resolve => { resolveEncryption = resolve; }); } } };
  const conn = { open: true, send: () => { sent = true; } };
  const pending = sendSessionEnvelope(session, conn, () => active, { kind: "chat" });
  await begin;
  active = false;
  resolveEncryption({});
  await assert.rejects(pending);
  assert.equal(sent, false);
});

test("failed transport send poisons later queued operations; reconnect uses a new session", async () => {
  let encryptions = 0;
  const ratchet = { encrypt: async () => { encryptions++; return {}; } };
  const session = { ratchet };
  const conn = { open: true, send: () => { throw new Error("Transport failure"); } };
  const a = sendSessionEnvelope(session, conn, () => true, { kind: "chat" });
  const b = sendSessionEnvelope(session, conn, () => true, { kind: "chat" });
  const results = await Promise.allSettled([a, b]);
  assert.ok(results.every(result => result.status === "rejected"));
  assert.equal(encryptions, 1);
  assert.equal(session.packetFailed, true);
  const fresh = { ratchet };
  await sendSessionEnvelope(fresh, { open: true, send: () => {} }, () => true, { kind: "chat" });
  assert.equal(encryptions, 2);
});

test("malformed decrypted envelope is not delivered and later packets cannot proceed", async () => {
  let deliveries = 0;
  const session = { ratchet: { decrypt: async value => value } };
  const deliver = () => { deliveries++; };
  await assert.rejects(receiveSessionEnvelope(session, () => true, "not-json", deliver));
  await assert.rejects(receiveSessionEnvelope(session, () => true, '{"kind":"chat"}', deliver));
  assert.equal(deliveries, 0);
});

test("bounded packet queue fails closed on overflow", async () => {
  const session = {};
  const queued = Array.from({ length: MAX_SESSION_PACKETS }, () => queueSessionPacket(session, () => true, async () => {}));
  const overflow = queueSessionPacket(session, () => true, async () => {});
  const results = await Promise.allSettled([...queued, overflow]);
  assert.equal(results.at(-1).status, "rejected");
  assert.equal(session.packetFailed, true);
  assert.equal(session.pendingPackets, 0);
});

test("a stale decrypted packet never reaches the new session's UI", async () => {
  let active = true, delivered = false, resolveDecrypt, started;
  const begin = new Promise(resolve => { started = resolve; });
  const session = { ratchet: { decrypt: () => { started(); return new Promise(resolve => { resolveDecrypt = resolve; }); } } };
  const pending = receiveSessionEnvelope(session, () => active, {}, () => { delivered = true; });
  await begin;
  active = false;
  resolveDecrypt('{"kind":"chat","text":"old"}');
  await assert.rejects(pending);
  assert.equal(delivered, false);
});
