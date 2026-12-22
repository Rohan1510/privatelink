import process from "node:process";
import { createHmac, randomBytes } from "node:crypto";
import { TURN_TTL_SECONDS, isSecureTurnUrl, isValidSignal } from "../src/relayPolicy.js";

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
  if (env.TURN_ISSUER_ENABLED !== "true" || !origin || !urls.length || urls.length > 4 ||
      !urls.every(isSecureTurnUrl) || typeof secret !== "string" || secret.length < 32 || secret.startsWith("replace-with")) {
    throw new Error("TURN issuer not configured");
  }
  const expires = Math.floor(now / 1000) + TURN_TTL_SECONDS;
  const username = `${expires}:${randomBytes(16).toString("hex")}`;
  // HMAC-SHA1 is the credential derivation specified by coturn REST, not the chat cipher.
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  const payload = { urls, username, credential, expiresAt: expires * 1000 };
  if (env.TURN_SIGNAL_HOST) {
    const signal = { host: env.TURN_SIGNAL_HOST, port: Number(env.TURN_SIGNAL_PORT || "443"), path: env.TURN_SIGNAL_PATH || "/" };
    if (!isValidSignal(signal)) throw new Error("Invalid signaling configuration");
    payload.signal = signal;
  }
  return payload;
}

export function createTurnHandler(env = process.env) {
  return (req, res) => {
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
    try { return respond(200, issueTurnCredentials(env)); }
    catch { return respond(503, { error: "Private relay unavailable" }); }
  };
}
