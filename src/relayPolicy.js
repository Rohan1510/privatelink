export const TURN_TTL_SECONDS = 3600;
export const TURN_REFRESH_MARGIN_MS = 60_000;
export const CLOUDFLARE_TLS_TURN_URLS = Object.freeze([
  "turns:turn.cloudflare.com:443?transport=tcp",
  "turns:turn.cloudflare.com:5349?transport=tcp",
]);

export function isCloudflareCredential(username, credential) {
  return typeof username === "string" && /^[\x21-\x7e]{1,126}$/.test(username) &&
    typeof credential === "string" && /^[\x21-\x7e]{16,256}$/.test(credential);
}

// TLS TURN only, explicit TCP and port. No STUN URLs, embedded credentials, or URI paths.
export function isSecureTurnUrl(value) {
  if (typeof value !== "string" || value.length > 300) return false;
  const match = /^turns:([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):([0-9]{1,5})\?transport=tcp$/i.exec(value);
  if (!match || match[1].includes("..")) return false;
  const port = Number(match[2]);
  return port >= 1 && port <= 65535;
}

export function isValidSignal(signal) {
  if (!signal || typeof signal.host !== "string" || signal.host.length > 253 ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(signal.host) || signal.host.includes("..") ||
      !Number.isInteger(signal.port) || signal.port < 1 || signal.port > 65535 ||
      typeof signal.path !== "string" || !/^\/[a-zA-Z0-9/_-]*$/.test(signal.path)) return false;
  return true;
}

export function isRelayConnection(connection) {
  try {
    const config = connection?.peerConnection?.getConfiguration();
    return config?.iceTransportPolicy === "relay" && Array.isArray(config.iceServers) &&
      config.iceServers.length > 0 && config.iceServers.every(server => {
        const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
        return urls.length > 0 && urls.every(isSecureTurnUrl) &&
          typeof server.username === "string" && !!server.username && typeof server.credential === "string" && !!server.credential;
      });
  } catch { return false; }
}
