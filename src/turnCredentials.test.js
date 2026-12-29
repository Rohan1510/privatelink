import assert from "node:assert/strict";
import test from "node:test";
import { createTurnHandler } from "../server/turnCredentials.js";
import { TURN_TTL_SECONDS } from "./relayPolicy.js";

const env = { TURN_KEY_ID: "a".repeat(32), TURN_KEY_API_TOKEN: "server-only-token" };
const headers = { host: "example.test", origin: "https://example.test", "sec-fetch-site": "same-origin" };
const stun = { urls: ["stun:stun.cloudflare.com:3478"] };
const turn = {
  urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
  username: "opaque.user", credential: "temporary",
};

async function request(handler, overrides = {}) {
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = JSON.parse(body); },
  };
  await handler({ method: "POST", socket: { remoteAddress: "127.0.0.1" }, headers, ...overrides }, res);
  assert.match(res.headers["Cache-Control"], /no-store/);
  assert.ok(!JSON.stringify(res.body).includes(env.TURN_KEY_API_TOKEN));
  return res;
}

test("issuer requests a fixed TTL and returns only temporary TURN fields", async t => {
  const upstream = t.mock.fn(async () => Response.json({
    iceServers: [stun, { ...turn, extra: env.TURN_KEY_API_TOKEN }],
  }));
  const start = Date.now();
  const { statusCode, body } = await request(createTurnHandler(env, upstream));
  assert.equal(statusCode, 200);
  const { expiresAt, ...fields } = body;
  assert.deepEqual(fields, turn);
  assert.ok(expiresAt >= start + TURN_TTL_SECONDS * 1000 && expiresAt <= Date.now() + TURN_TTL_SECONDS * 1000);
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.equal(url, `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`);
  assert.equal(options.redirect, "error");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, "Bearer " + env.TURN_KEY_API_TOKEN);
  assert.deepEqual(JSON.parse(options.body), { ttl: TURN_TTL_SECONDS });
});

test("issuer rejects cross-origin, insecure and misconfigured requests before contacting Cloudflare", async t => {
  const upstream = t.mock.fn();
  const handler = createTurnHandler(env, upstream);
  assert.equal((await request(handler, { method: "GET" })).statusCode, 405);
  for (const bad of [
    { origin: undefined }, { origin: "null" }, { origin: "https://example.test.evil.test" },
    { origin: "http://example.test" }, { "sec-fetch-site": "cross-site" },
  ]) assert.equal((await request(handler, { headers: { ...headers, ...bad } })).statusCode, 403);
  assert.equal((await request(createTurnHandler({}, upstream))).statusCode, 503);
  assert.equal(upstream.mock.callCount(), 0);
});

test("issuer limits requests per address even if clients spoof proxy headers locally", async t => {
  const upstream = t.mock.fn(async () => Response.json({ iceServers: [turn] }));
  const handler = createTurnHandler(env, upstream);
  for (let i = 0; i < 10; i++) {
    const res = await request(handler, { headers: { ...headers, "x-vercel-forwarded-for": "192.0.2." + i } });
    assert.equal(res.statusCode, 200);
  }
  assert.equal((await request(handler)).statusCode, 429);
  assert.equal(upstream.mock.callCount(), 10);
});

test("issuer fails closed on provider errors, missing TURN or untrusted URLs", async t => {
  for (const response of [
    new Response(env.TURN_KEY_API_TOKEN, { status: 401 }),
    Response.json({ iceServers: [stun] }),
    Response.json({ iceServers: [{ ...turn, urls: ["turn:other.test:3478"] }] }),
    Response.json({ iceServers: [{ ...turn, credential: "" }] }),
  ]) {
    const upstream = t.mock.fn(async () => response);
    const res = await request(createTurnHandler(env, upstream));
    assert.equal(res.statusCode, 502);
    assert.equal(upstream.mock.callCount(), 1);
  }
});

test("transient transport errors are retried just once", async t => {
  const timeout = async () => { throw new Error(env.TURN_KEY_API_TOKEN); };
  const upstream = t.mock.fn(timeout);
  assert.equal((await request(createTurnHandler(env, upstream))).statusCode, 502);
  assert.equal(upstream.mock.callCount(), 2);
  upstream.mock.mockImplementationOnce(async () => Response.json({ iceServers: [turn] }), 3);
  assert.equal((await request(createTurnHandler(env, upstream))).statusCode, 200);
  assert.equal(upstream.mock.callCount(), 4);
});
