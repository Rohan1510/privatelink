export const TURN_TTL_SECONDS = 3600;
export const TURN_REFRESH_MARGIN_MS = 60_000;
export const CLOUDFLARE_TLS_TURN_URLS = Object.freeze([
  "turns:turn.cloudflare.com:443?transport=tcp",
  "turns:turn.cloudflare.com:5349?transport=tcp",
]);

export function isCloudflareCredential(username, credential) {
  return typeof username === "string" && /^[\x21-\x7e]{1,512}$/.test(username) &&
    typeof credential === "string" && /^[\x21-\x7e]{16,512}$/.test(credential);
}

export function isRelayConfig(config) {
  if (config?.iceTransportPolicy !== "relay" || !Array.isArray(config.iceServers) ||
      config.iceServers.length !== 1) return false;
  const server = config.iceServers[0];
  const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
  return urls.length > 0 && urls.length <= CLOUDFLARE_TLS_TURN_URLS.length &&
    urls.every(url => CLOUDFLARE_TLS_TURN_URLS.includes(url)) &&
    isCloudflareCredential(server?.username, server?.credential);
}

export function isRelayConnection(connection) {
  try { return isRelayConfig(connection?.peerConnection?.getConfiguration()); }
  catch { return false; }
}
