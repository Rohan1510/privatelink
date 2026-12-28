import assert from "node:assert/strict";
import test from "node:test";
import { createTurnHandler, issueCloudflareCredentials } from "../server/turnCredentials.js";
import { loadRelayConfig, getRoutingId, createRoutingId } from "./peerConfig.js";
import { isRelayConnection, TURN_TTL_SECONDS } from "./relayPolicy.js";

const env = {
  TURN_ISSUER_ENABLED: "true", TURN_ALLOWED_ORIGIN: "https://preview.example",
  TURN_KEY_ID: "0123456789abcdef0123456789abcdef", TURN_KEY_API_TOKEN: "synthetic-test-turn-key-secret-111111111",
  TURN_ACCESS_CODE: "a".repeat(64),
};
const cloudServer = {
  urls: ["stun:stun.cloudflare.com:3478", "turn:turn.cloudflare.com:3478?transport=udp",
    "turns:turn.cloudflare.com:5349?transport=tcp", "turns:turn.cloudflare.com:443?transport=tcp"],
  username: "opaque.cloud-credential", credential: "aabbccddeeff00112233445566778899",
};
const mockResponse = { status: 201, json: async () => ({ iceServers: [cloudServer] }) };

test("Cloudflare TURN uses server secret and returns expiring TLS-only credentials", async () => {
  const now = Date.now();
  const data = await issueCloudflareCredentials(env, { now: () => now, fetchImpl: async (url, options) => {
    assert.equal(url, "https://rtc.live.cloudflare.com/v1/turn/keys/" + env.TURN_KEY_ID + "/credentials/generate-ice-servers");
    assert.equal(options.headers.Authorization, "Bearer " + env.TURN_KEY_API_TOKEN);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), { ttl: TURN_TTL_SECONDS });
    return mockResponse;
  } });
  assert.equal(data.expiresAt, (Math.floor(now / 1000) + TURN_TTL_SECONDS) * 1000);
  assert.deepEqual(data.urls, ["turns:turn.cloudflare.com:443?transport=tcp", "turns:turn.cloudflare.com:5349?transport=tcp"]);
  assert.ok(!JSON.stringify(data).includes(env.TURN_KEY_API_TOKEN));
  assert.ok(!JSON.stringify(data).includes(env.TURN_ACCESS_CODE));
  const relay = await loadRelayConfig({ accessCode: env.TURN_ACCESS_CODE, now: () => now, fetchImpl: async (url, options) => {
    assert.equal(url, "/api/turn-credentials");
    assert.equal(options.headers.Authorization, "Bearer " + env.TURN_ACCESS_CODE);
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    return { ok: true, json: async () => data };
  } });
  const connection = config => ({ peerConnection: { getConfiguration: () => config } });
  assert.equal(isRelayConnection(connection(relay.config)), true);
  assert.equal(isRelayConnection(connection({ ...relay.config, iceTransportPolicy: "all" })), false);
  assert.equal(isRelayConnection(connection({ ...relay.config, iceServers: [{ urls: "stun:stun.example:19302" }] })), false);
  assert.equal(isRelayConnection(connection({ ...relay.config, iceServers: [{ ...relay.config.iceServers[0], urls: "turns:untrusted.example:443?transport=tcp" }] })), false);
  assert.equal(isRelayConnection({}), false);
});

async function request(handler, { method = "POST", origin = env.TURN_ALLOWED_ORIGIN, authorization = "Bearer " + env.TURN_ACCESS_CODE, site = "same-origin" } = {}) {
  const headers = {}; let body;
  const res = { setHeader: (name, value) => { headers[name] = value; }, end: value => { body = JSON.parse(value); } };
  await handler({ method, headers: { origin, authorization, "sec-fetch-site": site } }, res);
  return { status: res.statusCode, headers, body };
}

test("issuer denies anonymous, invalid, foreign-origin and disabled requests before provider access", async () => {
  let calls = 0;
  const options = { fetchImpl: async () => { calls++; return mockResponse; } };
  const handler = createTurnHandler(env, options);
  for (const invalid of [{ authorization: "" }, { authorization: "Bearer " + "b".repeat(64) }, { authorization: "Bearer short" }]) {
    assert.equal((await request(handler, invalid)).status, 401);
  }
  assert.equal((await request(handler, { origin: "https://other.example" })).status, 403);
  assert.equal((await request(handler, { site: "cross-site" })).status, 403);
  assert.equal((await request(handler, { method: "GET" })).status, 405);
  for (const disabled of [{ TURN_ISSUER_ENABLED: "false" }, { TURN_ACCESS_CODE: "" }, { TURN_KEY_API_TOKEN: "" }]) {
    assert.equal((await request(createTurnHandler({ ...env, ...disabled }, options))).status, 503);
  }
  assert.equal(calls, 0);
  const ok = await request(handler);
  assert.equal(ok.status, 200);
  assert.equal(calls, 1);
  assert.match(ok.headers["Cache-Control"], /no-store/);
  assert.ok(!Object.keys(ok.headers).some(key => key.toLowerCase().startsWith("access-control-")));
});

test("provider errors, malformed or insecure responses fail closed without secrets", async () => {
  for (const result of [
    { status: 401 }, { status: 429 },
    { status: 201, json: async () => ({ iceServers: [{ ...cloudServer, urls: ["turns:untrusted.example:443?transport=tcp"] }] }) },
    { status: 201, json: async () => ({ iceServers: [{ ...cloudServer, credential: "short" }] }) },
  ]) {
    const failure = await request(createTurnHandler(env, { fetchImpl: async () => result }));
    assert.equal(failure.status, 503);
    assert.deepEqual(failure.body, { error: "Private relay unavailable" });
  }
  const failure = await request(createTurnHandler(env, { fetchImpl: async () => { throw new Error(env.TURN_KEY_API_TOKEN); } }));
  assert.deepEqual(failure.body, { error: "Private relay unavailable" });
});

test("browser rejects missing, expired, insecure and malformed relay configurations", async () => {
  const now = Date.now();
  const data = await issueCloudflareCredentials(env, { now: () => now, fetchImpl: async () => mockResponse });
  for (const invalid of [
    { ...data, expiresAt: now - 1 }, { ...data, expiresAt: now + 99_999_999 },
    { ...data, provider: "unknown" }, { ...data, username: "bad\nuser" },
    { ...data, credential: "short" }, { ...data, urls: [] },
    { ...data, urls: ["turn:turn.cloudflare.com:3478?transport=udp"] },
    { ...data, urls: ["turns:untrusted.example:443?transport=tcp"] },
  ]) {
    await assert.rejects(loadRelayConfig({ accessCode: env.TURN_ACCESS_CODE, now: () => now, fetchImpl: async () => ({ ok: true, json: async () => invalid }) }));
  }
  await assert.rejects(loadRelayConfig({ accessCode: env.TURN_ACCESS_CODE, fetchImpl: async () => ({ ok: false }) }));
  await assert.rejects(loadRelayConfig({ accessCode: "short", fetchImpl: async () => { assert.fail("must not fetch"); } }));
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
