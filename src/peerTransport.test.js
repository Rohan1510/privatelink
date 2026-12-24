import test from "node:test";
import assert from "node:assert/strict";
import { pack, unpack } from "peerjs-js-binarypack";
import { createPacketReader, createRateLimit, LimitedConnection } from "./peerTransport.js";

function framesFor(packet, label = "chat") {
  const frames = [];
  LimitedConnection.prototype._send.call({
    open: true, nextPacketId: 1, bufferSize: 0, label,
    _bufferedSend: data => frames.push(data),
  }, packet);
  return frames;
}

test("bounded reader interoperates with PeerJS BinaryPack and ordered fragments", () => {
  for (const packet of [
    { type: "handshake", timestamp: Date.now(), replyTo: "", from: "pl-test" },
    { type: "ratchet_msg", header: { n: 65536, pn: 256, v: 2, dh: "a" }, ct: "A".repeat(44000) },
    { type: "file_chunk", index: 128, iv: new ArrayBuffer(12), ciphertext: new ArrayBuffer(16400) },
  ]) {
    const file = packet.type === "file_chunk";
    const frames = framesFor(packet, file ? "file:test" : "chat");
    const read = createPacketReader(file);
    for (const frame of frames.slice(0, -1)) assert.equal(read(frame), null);
    const result = read(frames.at(-1));
    assert.deepEqual({ ...result, ...(result.header && { header: { ...result.header } }) }, packet);
    if (frames.length === 1) assert.deepEqual(unpack(frames[0]), packet);
    else assert.deepEqual(unpack(joinFragments(frames)), packet);
  }
});

function joinFragments(frames) {
  const chunks = frames.map(frame => unpack(frame).data);
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

test("frame size, container size, truncation and fragment limits apply before delivery", () => {
  const read = createPacketReader(false);
  assert.throws(() => read(new ArrayBuffer(16385)));
  assert.throws(() => read(Uint8Array.of(0xdd, 255, 255, 255, 255).buffer));
  assert.throws(() => read(pack({ type: "disconnect" }).slice(0, -1)));
  assert.throws(() => read(pack({ nested: { nested: { field: 1 } } })));
  const first = { __peerData: 1, total: 2, n: 0, data: new ArrayBuffer(16300) };
  assert.throws(() => read(pack({ ...first, total: 1000 })));
  assert.throws(() => read(pack({ ...first, n: 1 })));
  assert.equal(read(pack(first)), null);
  assert.throws(() => read(pack(first)));
  assert.throws(() => read(pack({ ...first, n: 1, __peerData: 2 })));
  const file = createPacketReader(true);
  assert.equal(file(pack(first)), null);
  assert.throws(() => file(pack({ ...first, n: 1, data: new ArrayBuffer(1000) })));
  assert.throws(() => framesFor({ ct: "x".repeat(65536) }));
});

test("burst limits refill gradually and cap idle credit", () => {
  const allow = createRateLimit(2, 1, 0);
  assert.ok(allow(0) && allow(0));
  assert.equal(allow(999), false);
  assert.equal(allow(1000), true);
  assert.equal(allow(1000), false);
  assert.ok(allow(60000) && allow(60000));
  assert.equal(allow(60000), false);
});

test("the connection closes on oversized frames before emitting any data", () => {
  const channel = {
    open: true,
    readPacket: createPacketReader(false),
    close() { this.open = false; },
    delivered: 0,
    emit() { this.delivered++; },
  };
  const receive = data => LimitedConnection.prototype._handleDataMessage.call(channel, { data });
  receive(new ArrayBuffer(65537));
  receive(pack({ type: "disconnect" }));
  assert.equal(channel.open, false);
  assert.equal(channel.delivered, 0);
});
