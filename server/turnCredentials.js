import process from "node:process";
import { timingSafeEqual } from "node:crypto";
import { TURN_TTL_SECONDS, CLOUDFLARE_TLS_TURN_URLS, isCloudflareCredential } from "../src/relayPolicy.js";

const ACCESS_CODE = /^[0-9a-f]{64}$/i;

function allowedOrigin(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ? value : null;
  } catch { return null; }
}

function configured(env) {
  return env.TURN_ISSUER_ENABLED === "true" && allowedOrigin(env.TURN_ALLOWED_ORIGIN) &&
    ACCESS_CODE.test(env.TURN_ACCESS_CODE || "") &&
    /^[0-9a-f]{32}$/i.test(env.TURN_KEY_ID || "") &&
    /^[A-Za-z0-9_-]{32,512}$/.test(env.TURN_KEY_API_TOKEN || "");
}

function authorized(header, code) {
  if (typeof header !== "string" || !/^Bearer [0-9a-f]{64}$/i.test(header)) return false;
  const provided = new TextEncoder().encode(header.slice(7));
  const expected = new TextEncoder().encode(code);
  return timingSafeEqual(provided, expected);
}

export async function issueCloudflareCredentials(env, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!configured(env)) throw new Error("Cloudflare TURN issuer unavailable");
  const expiresAt = (Math.floor(now() / 1000) + TURN_TTL_SECONDS) * 1000;
  const response = await fetchImpl(
    "https://rtc.live.cloudflare.com/v1/turn/keys/" + env.TURN_KEY_ID + "/credentials/generate-ice-servers",
    {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + env.TURN_KEY_API_TOKEN, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
    }
  );
  if (response.status !== 201) throw new Error("Cloudflare TURN unavailable");
  const data = await response.json();
  if (!Array.isArray(data?.iceServers) || data.iceServers.length > 8) throw new Error("Invalid TURN response");
  for (const server of data.iceServers) {
    if (!Array.isArray(server?.urls) || !isCloudflareCredential(server.username, server.credential)) continue;
    const urls = CLOUDFLARE_TLS_TURN_URLS.filter(url => server.urls.includes(url));
    if (urls.length) return { provider: "cloudflare", urls, username: server.username, credential: server.credential, expiresAt };
  }
  throw new Error("Cloudflare TLS TURN unavailable");
}

export function createTurnHandler(env = process.env, options = {}) {
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const respond = (status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); };
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return respond(405, { error: "Method not allowed" });
    }
    if (!configured(env)) return respond(503, { error: "Private relay unavailable" });
    if (req.headers?.origin !== env.TURN_ALLOWED_ORIGIN ||
        (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) {
      return respond(403, { error: "Origin not allowed" });
    }
    // Never issue for anonymous callers. Use a separate random deployment access code,
    // not the provider key. No peer IDs, contacts or messages are sent to Cloudflare.
    if (!authorized(req.headers.authorization, env.TURN_ACCESS_CODE)) {
      return respond(401, { error: "Relay access denied" });
    }
    try { return respond(200, await issueCloudflareCredentials(env, options)); }
    catch { return respond(503, { error: "Private relay unavailable" }); }
  };
}
