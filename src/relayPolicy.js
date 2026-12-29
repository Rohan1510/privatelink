export const TURN_TTL_SECONDS = 3600;
export const TURN_REFRESH_MARGIN_MS = 5 * 60_000;

const relayUrls = new Set([
  "turn:turn.cloudflare.com:3478?transport=udp",
  "turn:turn.cloudflare.com:3478?transport=tcp",
  "turns:turn.cloudflare.com:5349?transport=tcp",
  "turn:turn.cloudflare.com:443?transport=udp",
  "turn:turn.cloudflare.com:80?transport=tcp",
  "turns:turn.cloudflare.com:443?transport=tcp",
]);

export function isRelayServer(server) {
  const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
  return urls.length > 0 && urls.length <= relayUrls.size && urls.every(url => relayUrls.has(url));
}

export function hasTurnCredentials(server) {
  return isRelayServer(server) && [server.username, server.credential].every(
    value => typeof value === "string" && /^[!-~]{1,256}$/.test(value)
  );
}
