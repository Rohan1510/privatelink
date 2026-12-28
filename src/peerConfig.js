import { TURN_TTL_SECONDS, TURN_REFRESH_MARGIN_MS, isRelayConfig } from "./relayPolicy.js";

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

export async function loadRelayConfig({ accessCode, fetchImpl = globalThis.fetch, signal, now = Date.now } = {}) {
  if (typeof accessCode !== "string" || !/^[0-9a-f]{64}$/i.test(accessCode)) throw new Error("Invalid relay access code");
  const request = new AbortController();
  const abort = () => request.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 10_000);
  let data;
  try {
    const response = await fetchImpl("/api/turn-credentials", {
      method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error", signal: request.signal,
      headers: { Accept: "application/json", Authorization: "Bearer " + accessCode },
    });
    if (!response.ok) throw new Error("Private relay unavailable");
    data = await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  const timestamp = now();
  const config = {
    iceTransportPolicy: "relay",
    iceServers: [{ urls: data?.urls, username: data?.username, credential: data?.credential }],
  };
  if (request.signal.aborted || data?.provider !== "cloudflare" || !isRelayConfig(config) ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= timestamp + TURN_REFRESH_MARGIN_MS ||
      data.expiresAt > timestamp + (TURN_TTL_SECONDS + 60) * 1000) {
    throw new Error("Invalid or expired relay configuration");
  }
  return { expiresAt: data.expiresAt, config };
}
