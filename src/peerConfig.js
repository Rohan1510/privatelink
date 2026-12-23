import { TURN_TTL_SECONDS, TURN_REFRESH_MARGIN_MS, CLOUDFLARE_TLS_TURN_URLS, isCloudflareCredential, isSecureTurnUrl, isValidSignal } from "./relayPolicy.js";

const ROUTING_KEY = "privatelink-routing-id-v2";
const ROUTING_ID = /^pl-[0-9a-f]{32}$/;

export function createRoutingId() {
  return "pl-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}

/** Separate opaque signaling ID from the device's local profile identifier. */
export function getRoutingId() {
  try {
    const existing = localStorage.getItem(ROUTING_KEY);
    if (ROUTING_ID.test(existing || "")) return existing;
  } catch { /* storage unavailable: use a new temporary address */ }
  const id = createRoutingId();
  try { localStorage.setItem(ROUTING_KEY, id); } catch { /* temporary address */ }
  return id;
}

export async function loadRelayConfig({ fetchImpl = globalThis.fetch, signal, now = Date.now } = {}) {
  const request = new AbortController();
  const abort = () => request.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 10_000);
  let data;
  try {
    const response = await fetchImpl("/api/turn-credentials", {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal: request.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("Private relay unavailable");
    data = await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  if (request.signal.aborted) throw new Error("Private relay request cancelled");
  const timestamp = now();
  const validCredentials = data?.provider === "cloudflare"
    ? isCloudflareCredential(data.username, data.credential) &&
      Array.isArray(data.urls) && data.urls.every(url => CLOUDFLARE_TLS_TURN_URLS.includes(url))
    : data?.provider === undefined &&
      typeof data?.username === "string" && /^\d{10,13}:[0-9a-f]{32}$/.test(data.username) &&
      typeof data.credential === "string" && /^[A-Za-z0-9+/]{27}=$/.test(data.credential) &&
      data.expiresAt === Number(data.username.split(":")[0]) * 1000;
  if (!data || !Array.isArray(data.urls) || data.urls.length < 1 || data.urls.length > 4 ||
      !data.urls.every(isSecureTurnUrl) ||
      !validCredentials || !Number.isSafeInteger(data.expiresAt) ||
      data.expiresAt <= timestamp + TURN_REFRESH_MARGIN_MS ||
      data.expiresAt > timestamp + (TURN_TTL_SECONDS + 60) * 1000 ||
      (data.signal !== undefined && !isValidSignal(data.signal))) {
    throw new Error("Invalid or expired relay configuration");
  }
  return {
    expiresAt: data.expiresAt,
    options: {
      debug: 0, secure: true,
      ...(data.signal ? { host: data.signal.host, port: data.signal.port, path: data.signal.path } : {}),
      config: {
        iceTransportPolicy: "relay",
        iceServers: [{ urls: data.urls, username: data.username, credential: data.credential }],
      },
    },
  };
}
