import { hasTurnCredentials, TURN_TTL_SECONDS } from "../src/relayPolicy.js";

function sameOrigin({ origin, host, "sec-fetch-site": site }) {
  if (!host || (site && site !== "same-origin")) return false;
  try {
    const url = new URL(origin);
    return url.origin === origin && url.host === host &&
      (url.protocol === "https:" || (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

// Bound issuance and memory per warm instance. Deploy edge limits as well.
function issuanceLimit() {
  const counts = new Map();
  let reset = 0;
  return ip => {
    const now = Date.now();
    if (now >= reset) {
      counts.clear();
      reset = now + 60_000;
    }
    const count = counts.get(ip) ?? 0;
    if (count >= 10 || (!count && counts.size >= 4096)) return false;
    counts.set(ip, count + 1);
    return true;
  };
}

async function requestCredentials(fetchImpl, id, token) {
  const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`;
  const request = () => fetchImpl(endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
  });
  // Retry a transport failure once within the browser's 12-second deadline.
  // HTTP rejections (especially 401 and 429) must not trigger another request.
  const response = await request().catch(request);
  if (!response.ok) return null;
  const { iceServers } = await response.json();
  return Array.isArray(iceServers) && iceServers.find(hasTurnCredentials);
}

export function createTurnHandler(env, fetchImpl = globalThis.fetch) {
  const allow = issuanceLimit();
  return async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const send = (status, body) => {
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return send(405, { error: "Method not allowed" });
    }
    if (!sameOrigin(req.headers)) return send(403, { error: "Origin not allowed" });
    const ip = (env.VERCEL === "1" && req.headers["x-vercel-forwarded-for"]) || req.socket.remoteAddress;
    if (!allow(ip)) {
      res.setHeader("Retry-After", "60");
      return send(429, { error: "Too many requests" });
    }
    const { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: token } = env;
    const unavailable = { error: "TURN relay unavailable" };
    if (!/^[a-f0-9]{32}$/i.test(id) || !token?.trim()) return send(503, unavailable);
    try {
      const expiresAt = Date.now() + TURN_TTL_SECONDS * 1000;
      const server = await requestCredentials(fetchImpl, id, token);
      if (!server) return send(502, unavailable);
      // Discard Cloudflare's STUN entry and all unrelated response fields.
      const { urls, username, credential } = server;
      return send(200, { urls, username, credential, expiresAt });
    } catch {
      return send(502, unavailable);
    }
  };
}
