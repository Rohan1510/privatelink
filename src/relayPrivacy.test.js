import assert from "node:assert/strict";
import test from "node:test";
import { createDirectPeerOptions, isDirectConnection, getRoutingId, createRoutingId } from "./peerConfig.js";

test("direct ICE options explicitly use STUN only, with secure signaling and no issuer", () => {
  const options = createDirectPeerOptions();
  assert.equal(options.secure, true);
  assert.equal(options.config.iceTransportPolicy, "all");
  assert.deepEqual(options.config.iceServers, [{ urls: "stun:stun.l.google.com:19302" }]);
  options.config.iceServers.push({ urls: "turn:unexpected.example:3478" });
  assert.equal(createDirectPeerOptions().config.iceServers.length, 1);
});

test("connection guard rejects TURN, unknown STUN, relay policy and malformed configuration", () => {
  const config = createDirectPeerOptions().config;
  const connection = value => ({peerConnection: {getConfiguration: () => value}});
  assert.equal(isDirectConnection(connection(config)), true);
  assert.equal(isDirectConnection(connection({...config, iceServers: [{urls: [config.iceServers[0].urls]}]})), true);
  for (const bad of [
    {...config, iceTransportPolicy:"relay"},
    {...config, iceServers:[]},
    {...config, iceServers:[...config.iceServers, {urls:"turn:unexpected.example:3478"}]},
    {...config, iceServers:[{urls:"stun:unexpected.example:3478"}]},
    {...config, iceServers:[{...config.iceServers[0], username:"unexpected"}]},
    null,
  ]) assert.equal(isDirectConnection(connection(bad)), false);
  assert.equal(isDirectConnection({}), false);
});

test("stable routing address is random and independent of local profile ID", () => {
  const map=new Map([["privatelink_local_user",JSON.stringify({userId:"private-profile"})]]);
  const old=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v)}});
  try {
    const id=getRoutingId();
    assert.match(id,/^pl-[0-9a-f]{32}$/);
    assert.ok(!id.includes("private-profile"));
    assert.equal(getRoutingId(),id);
    assert.notEqual(createRoutingId(),id);
    assert.notEqual(createRoutingId(),createRoutingId());
  } finally { if(old) Object.defineProperty(globalThis,"localStorage",old); else delete globalThis.localStorage; }
});
