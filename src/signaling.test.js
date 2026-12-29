import test from "node:test";
import assert from "node:assert/strict";
import * as PeerJS from "peerjs";
import { SignalingPeer } from "./signaling.js";

const relay = () => ({
  urls: ["turns:turn.cloudflare.com:443?transport=tcp"],
  username: "temporary", credential: "password", expiresAt: Date.now() + 3600_000,
});

const offer = (src = "pl-bob", fields = {}) => ({
  type: "OFFER", src,
  payload: {
    type: "data", serialization: "binary", reliable: true, connectionId: "dc_test", label: "dc_test",
    sdp: { type: "offer", sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" },
    ...fields,
  },
});

const candidate = (src = "pl-bob", connectionId = "dc_test") => ({
  type: "CANDIDATE", src,
  payload: { type: "data", connectionId, candidate: { candidate: "candidate:1", sdpMid: "0" } },
});

// Exercise PeerJS's actual socket dispatch with browser transports replaced locally.
function setup(t, options = {}) {
  const supports = (PeerJS.util ?? PeerJS.default.util).supports;
  const previous = supports.data;
  supports.data = true;
  const names = ["WebSocket", "RTCPeerConnection", "RTCSessionDescription"];
  const descriptors = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  let socket;
  const allocations = [];
  globalThis.WebSocket = class {
    constructor() { socket = this; }
    close() {}
  };
  globalThis.RTCSessionDescription = class {
    constructor(sdp) { Object.assign(this, sdp); }
  };
  globalThis.RTCPeerConnection = class {
    constructor(config) { this.config = config; allocations.push(this); }
    setConfiguration(config) { this.config = config; }
    createDataChannel() { return { addEventListener() {}, close() {} }; }
    createOffer() { return new Promise(() => {}); }
    setRemoteDescription(sdp) { this.remote = sdp; return new Promise(() => {}); }
    addIceCandidate() { this.candidates = (this.candidates ?? 0) + 1; }
    close() {}
  };
  let request;
  const peer = new SignalingPeer("pl-alice", {
    relay: relay(),
    available: () => true,
    fileAccepted: () => false,
    showRequest: value => { request = value; },
    ...options,
  });
  t.after(() => {
    peer.destroy();
    supports.data = previous;
    names.forEach((name, index) => {
      if (descriptors[index]) Object.defineProperty(globalThis, name, descriptors[index]);
      else delete globalThis[name];
    });
  });
  const receive = message => socket.onmessage({ data: JSON.stringify(message) });
  receive({ type: "OPEN" });
  return { peer, receive, allocations, request: () => request };
}

test("chat approval gates negotiation, limits ICE and drops redundant signaling metadata", t => {
  const { peer, receive, allocations, request } = setup(t);
  receive(offer("pl-bob", { metadata: { alias: "private" }, originator: true }));
  assert.deepEqual(request(), { peerId: "pl-bob" });
  receive(candidate("pl-other"));
  receive(candidate("pl-bob", "dc_other"));
  for (let i = 0; i < 50; i++) receive(candidate());
  assert.equal(allocations.length, 0);
  assert.equal(peer._lostMessages.size, 0);
  peer.respond(request(), true);
  assert.equal(request(), null);
  assert.equal(allocations.length, 1);
  assert.equal(allocations[0].config.iceTransportPolicy, "relay");
  assert.equal(allocations[0].candidates, 32);
  const conn = peer.getConnection("pl-bob", "dc_test");
  assert.equal(conn.metadata, undefined);
  assert.equal(conn.options._payload.sdp, undefined);
  receive(offer());
  assert.equal(peer.getConnection("pl-bob", "dc_test"), conn);
  conn.close();
  assert.equal(peer._connections.size, 0);
  receive(candidate());
  assert.equal(peer._lostMessages.size, 0);
});

test("declined, stale and superseded requests cannot initiate WebRTC", t => {
  const { peer, receive, allocations, request } = setup(t);
  receive(offer());
  const first = request();
  peer.respond(first, false);
  receive(offer());
  assert.equal(request(), null);
  receive(offer("pl-charlie"));
  peer.respond(first, true);
  assert.equal(request().peerId, "pl-charlie");
  receive({ type: "LEAVE", src: "pl-charlie" });
  assert.equal(request(), null);
  receive(offer("pl-dave"));
  peer.pending.expires = Date.now() - 1;
  peer.respond(request(), true);
  assert.equal(peer.pending, null);
  assert.equal(allocations.length, 0);
});

test("rate limits span different source IDs and disappear on shutdown", t => {
  const { peer, receive, request } = setup(t);
  for (let i = 0; i < 20; i++) {
    receive(offer("pl-" + i));
    if (request()) peer.respond(request(), false);
  }
  assert.equal(peer.cooldowns.size, 4);
  peer.destroy();
  assert.equal(peer.cooldowns.size, 0);
});

test("rejects unsupported, malformed and unsolicited file offers before allocation", t => {
  const { receive, request, allocations } = setup(t);
  for (const fields of [
    { serialization: "raw" }, { type: "media" }, { reliable: false }, { label: "unknown" },
    { label: "file:" + "a".repeat(24) }, { connectionId: "x".repeat(100) },
    { sdp: { type: "offer", sdp: "m=audio 9 RTP/AVP 0" } },
    { sdp: { type: "offer", sdp: "m=application " + "x".repeat(16384) } },
  ]) receive(offer("pl-bob", fields));
  receive(offer("pl-alice"));
  receive(offer("invalid address"));
  assert.equal(request(), undefined);
  assert.equal(allocations.length, 0);
});

test("file offers require matching prior approval and bypass the chat prompt", t => {
  const id = "x".repeat(24);
  const { receive, request, allocations } = setup(t, {
    available: () => false,
    fileAccepted: (src, transferId) => src === "pl-bob" && transferId === id,
  });
  receive(offer());
  receive(offer("pl-other", { label: "file:" + id }));
  assert.equal(allocations.length, 0);
  receive(offer("pl-bob", { label: "file:" + id }));
  assert.equal(allocations.length, 1);
  assert.equal(allocations[0].config.iceTransportPolicy, "relay");
  assert.equal(request(), undefined);
});

test("credential renewal covers active channels and future PeerJS connections", async t => {
  const { peer, allocations } = setup(t);
  peer.connect("pl-bob", { reliable: true });
  const fresh = { ...relay(), username: "renewed" };
  t.mock.method(globalThis, "fetch", async () => Response.json(fresh));
  clearTimeout(peer.refreshTimer);
  await peer.refreshRelay();
  peer.connect("pl-bob", { label: "file:" + "a".repeat(24), reliable: true });
  assert.equal(allocations.length, 2);
  for (const pc of allocations) {
    assert.equal(pc.config.iceTransportPolicy, "relay");
    assert.equal(pc.config.iceServers[0].username, "renewed");
  }
});

test("expired credentials block incoming and outgoing negotiations and close on renewal failure", async t => {
  const { peer, receive, request, allocations } = setup(t);
  receive(offer());
  peer.relayExpiresAt = Date.now() - 1;
  peer.respond(request(), true);
  assert.equal(peer.connect("pl-bob"), null);
  assert.equal(allocations.length, 0);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await peer.refreshRelay();
  assert.equal(peer.destroyed, true);
  assert.equal(peer.relayController.signal.aborted, true);
});
