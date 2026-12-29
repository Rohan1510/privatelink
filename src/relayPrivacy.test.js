import assert from "node:assert/strict";
import test from "node:test";
import { createRelayConfig, isRelayConnection, getRoutingId, createRoutingId, loadRelay } from "./peerConfig.js";
import { TURN_TTL_SECONDS } from "./relayPolicy.js";

const relay = {
  urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
  username: "opaque-user", credential: "temporary", expiresAt: Date.now() + TURN_TTL_SECONDS * 1000,
};

test("browser requests temporary credentials only from the same origin and fails closed", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(relay));
  assert.deepEqual(await loadRelay(), relay);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/turn-credentials");
  assert.equal(options.method, "POST");
  assert.equal(options.mode, "same-origin");
  assert.equal(options.redirect, "error");
  assert.equal(options.cache, "no-store");
  assert.equal(options.credentials, "omit");
  fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(loadRelay(), /unavailable/);
});

test("only approved Cloudflare relay credentials with a bounded lifetime are usable", () => {
  const config = createRelayConfig(relay);
  assert.equal(config.iceTransportPolicy, "relay");
  assert.deepEqual(config.iceServers, [{ urls: relay.urls, username: relay.username, credential: relay.credential }]);
  for (const bad of [
    { username: "" }, { credential: null }, { urls: [] }, { urls: ["stun:stun.cloudflare.com:3478"] },
    { urls: [...relay.urls, "turns:turn.cloudflare.com.evil.test:443?transport=tcp"] },
    { expiresAt: Date.now() + 1000 }, { expiresAt: Date.now() + 86400_000 }, { expiresAt: null },
  ]) assert.throws(() => createRelayConfig({ ...relay, ...bad }));
  assert.throws(() => createRelayConfig());
});

test("connection guard checks configuration and the selected local candidate when available", () => {
  const config = createRelayConfig(relay);
  const connection = (value, type) => ({ peerConnection: {
    getConfiguration: () => value,
    sctp: type && { transport: { iceTransport: { getSelectedCandidatePair: () => ({ local: { type } }) } } },
  } });
  assert.equal(isRelayConnection(connection(config)), true);
  assert.equal(isRelayConnection(connection(config, "relay")), true);
  assert.equal(isRelayConnection(connection(config, "host")), false);
  assert.equal(isRelayConnection(connection(config, "srflx")), false);
  for (const bad of [
    {...config, iceTransportPolicy:"all"},
    {...config, iceServers:[]},
    {...config, iceServers:[...config.iceServers, {urls:"turn:unexpected.example:3478"}]},
    {...config, iceServers:[{urls:"stun:unexpected.example:3478"}]},
    null,
  ]) assert.equal(isRelayConnection(connection(bad)), false);
  assert.equal(isRelayConnection({}), false);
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
