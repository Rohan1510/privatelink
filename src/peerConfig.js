import { hasTurnCredentials, isRelayServer, TURN_REFRESH_MARGIN_MS, TURN_TTL_SECONDS } from "./relayPolicy.js";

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

export async function loadRelay(signal) {
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch("/api/turn-credentials", {
    method: "POST", mode: "same-origin", cache: "no-store", credentials: "omit",
    redirect: "error", referrerPolicy: "origin", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error("TURN relay unavailable");
  return response.json();
}

export function createRelayConfig(relay) {
  const now = Date.now();
  if (!hasTurnCredentials(relay) || !Number.isSafeInteger(relay.expiresAt) ||
      relay.expiresAt <= now + TURN_REFRESH_MARGIN_MS ||
      relay.expiresAt > now + (TURN_TTL_SECONDS + 60) * 1000) {
    throw new Error("Invalid or expired TURN credentials");
  }
  const { urls, username, credential } = relay;
  return {
    iceTransportPolicy: "relay",
    iceServers: [{ urls: Array.isArray(urls) ? [...urls] : urls, username, credential }],
  };
}

export function isRelayConnection(connection) {
  try {
    const pc = connection.peerConnection;
    const config = pc.getConfiguration();
    const pair = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
    // Some browsers omit credentials or candidate-pair inspection at runtime.
    return config.iceTransportPolicy === "relay" && Array.isArray(config.iceServers) &&
      config.iceServers.length > 0 && config.iceServers.every(isRelayServer) &&
      (!pair || pair.local?.type === "relay");
  } catch { return false; }
}
