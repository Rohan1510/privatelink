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

// Temporary demo mode. Explicit ICE servers avoid PeerJS's built-in TURN servers.
const STUN_URL = "stun:stun.l.google.com:19302";

export function createDirectPeerOptions() {
  return {
    debug: 0,
    secure: true,
    config: {
      iceTransportPolicy: "all",
      iceServers: [{ urls: STUN_URL }],
    },
  };
}

export function isDirectConnection(connection) {
  try {
    const config = connection?.peerConnection?.getConfiguration();
    return config?.iceTransportPolicy === "all" &&
      Array.isArray(config.iceServers) && config.iceServers.length === 1 &&
      config.iceServers.every(server => {
        const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
        return urls.length === 1 && urls[0] === STUN_URL &&
          !server.username && !server.credential;
      });
  } catch { return false; }
}
