import process from "node:process";
import { createHmac, randomBytes } from "node:crypto";
import { TURN_TTL_SECONDS, CLOUDFLARE_TLS_TURN_URLS, isCloudflareCredential, isSecureTurnUrl, isValidSignal } from "../src/relayPolicy.js";

function allowedOrigin(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.origin !== value || (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return null;
    return url.origin;
  } catch { return null; }
}

/** coturn TURN REST credentials. Only server-side config reaches this function. */
export function issueTurnCredentials(env, now = Date.now()) {
  const urls = (env.TURN_URLS || "").split(",").map(s => s.trim()).filter(Boolean);
  const secret = env.TURN_SHARED_SECRET;
  const origin = allowedOrigin(env.TURN_ALLOWED_ORIGIN);
  if ((env.TURN_PROVIDER && env.TURN_PROVIDER !== "coturn") ||
      env.TURN_ISSUER_ENABLED !== "true" || !origin || !urls.length || urls.length > 4 ||
      !urls.every(isSecureTurnUrl) || typeof secret !== "string" || secret.length < 32 || secret.startsWith("replace-with")) {
    throw new Error("TURN issuer not configured");
  }
  const expires = Math.floor(now / 1000) + TURN_TTL_SECONDS;
  const username = `${expires}:${randomBytes(16).toString("hex")}`;
  // HMAC-SHA1 is the credential derivation specified by coturn REST, not the chat cipher.
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  const payload = { urls, username, credential, expiresAt: expires * 1000 };
  return withSignal(payload, env);
}

function withSignal(payload, env) {
  if (env.TURN_SIGNAL_HOST) {
    const signal = { host: env.TURN_SIGNAL_HOST, port: Number(env.TURN_SIGNAL_PORT || "443"), path: env.TURN_SIGNAL_PATH || "/" };
    if (!isValidSignal(signal)) throw new Error("Invalid signaling configuration");
    payload.signal = signal;
  }
  return payload;
}

/** Cloudflare long-lived key stays on the server. Never expose STUN or non-TLS URLs. */
export async function issueCloudflareCredentials(env, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const keyId = env.TURN_KEY_ID;
  const secret = env.TURN_KEY_API_TOKEN;
  if (env.TURN_PROVIDER !== "cloudflare" || env.TURN_ISSUER_ENABLED !== "true" ||
      !allowedOrigin(env.TURN_ALLOWED_ORIGIN) ||
      typeof keyId !== "string" || !/^[0-9a-f]{32}$/i.test(keyId) ||
      typeof secret !== "string" || !/^[A-Za-z0-9_-]{32,512}$/.test(secret)) {
    throw new Error("Cloudflare TURN issuer not configured");
  }
  const expiresAt = (Math.floor(now() / 1000) + TURN_TTL_SECONDS) * 1000;
  const response = await fetchImpl(
    "https://rtc.live.cloudflare.com/v1/turn/keys/" + keyId + "/credentials/generate-ice-servers",
    {
      method: "POST", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
    }
  );
  if (response.status !== 201) throw new Error("Cloudflare TURN unavailable");
  const data = await response.json();
  if (!Array.isArray(data?.iceServers) || data.iceServers.length > 8) throw new Error("Invalid TURN response");
  for (const server of data.iceServers) {
    if (!Array.isArray(server?.urls) || !isCloudflareCredential(server.username, server.credential)) continue;
    const urls = CLOUDFLARE_TLS_TURN_URLS.filter(url => server.urls.includes(url));
    if (urls.length) return withSignal({ provider: "cloudflare", urls, username: server.username, credential: server.credential, expiresAt }, env);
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
    const origin = allowedOrigin(env.TURN_ALLOWED_ORIGIN);
    if (!origin) return respond(503, { error: "Private relay unavailable" });
    if (req.headers?.origin !== origin || (req.headers?.["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) {
      return respond(403, { error: "Origin not allowed" });
    }
    // No client identity, contact or message data is required or logged.
    // Origin checks are NOT bot authentication; deploy rate limits and TURN quotas separately.
    try {
      const payload = env.TURN_PROVIDER === "cloudflare"
        ? await issueCloudflareCredentials(env, options)
        : issueTurnCredentials(env);
      return respond(200, payload);
    }
    catch { return respond(503, { error: "Private relay unavailable" }); }
  };
}
