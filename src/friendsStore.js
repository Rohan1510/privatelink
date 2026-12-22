/* Routing-only contact cards. Verified fingerprints live separately in trustStore. */
const MAX_FRIENDS = 100;
const PEER_ID = /^[a-zA-Z0-9_:-]{1,128}$/;

export function getFriendsStorageKey(userId) {
  const safe = typeof userId === "string" ? userId.replace(/[^a-zA-Z0-9_-]/g, "") : "";
  return `privatelink_friends_${safe || "anonymous"}`;
}

// Legacy helper is retained only for recognizing old addresses; new links use the live routing ID.
export function getDeterministicPeerId(userId) {
  if (typeof userId !== "string" || !userId) return null;
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, "");
  return safe ? `pl-${safe}` : null;
}

export function isValidFriendRecord(record) {
  return !!record && typeof record === "object" && typeof record.id === "string" &&
    PEER_ID.test(record.id) && (record.displayName === undefined || typeof record.displayName === "string");
}

function cleanFriend(record, previous) {
  return {
    id: record.id,
    // A purely local alias, never put into an invite. Preserve it on re-import.
    displayName: record.displayName?.trim().slice(0, 50) || previous?.displayName || `Contact ${record.id.slice(-6)}`,
  };
}

export function getFriends(userId) {
  try {
    const key = getFriendsStorageKey(userId);
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const unique = new Map();
    for (const record of list) {
      if (isValidFriendRecord(record) && !unique.has(record.id)) unique.set(record.id, cleanFriend(record));
      if (unique.size === MAX_FRIENDS) break;
    }
    const clean = [...unique.values()];
    // Drop legacy email, account ID, claimed fingerprints and timestamps at rest.
    try {
      const serialized = JSON.stringify(clean);
      if (raw !== serialized) localStorage.setItem(key, serialized);
    } catch { /* no network transfer; return only minimized local records */ }
    return clean;
  } catch { return []; }
}

export function saveFriend(userId, friend) {
  try {
    if (!isValidFriendRecord(friend)) return null;
    const key = getFriendsStorageKey(userId);
    const existing = getFriends(userId);
    const clean = cleanFriend(friend, existing.find(f => f.id === friend.id));
    localStorage.setItem(key, JSON.stringify([clean, ...existing.filter(f => f.id !== clean.id)].slice(0, MAX_FRIENDS)));
    return clean;
  } catch { return null; }
}

export function removeFriend(userId, friendId) {
  try {
    const list = getFriends(userId).filter(f => f.id !== friendId);
    localStorage.setItem(getFriendsStorageKey(userId), JSON.stringify(list));
    return list;
  } catch { return []; }
}

export function findFriendByPeerId(userId, peerId) {
  return getFriends(userId).find(f => f.id === peerId) || null;
}

/** A v2 invitation carries only the live opaque address. It is not encrypted or authenticated. */
export function generateInvitePayload(peerId, origin = "") {
  if (typeof peerId !== "string" || !PEER_ID.test(peerId)) return null;
  const payload = { v: 2, id: peerId };
  const token = btoa(JSON.stringify(payload)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const baseUrl = origin || (typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : "");
  return { token, url: `${baseUrl}#invite=${token}`, payload };
}

export function parseInvitePayload(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) return null;
  try {
    let token = value.trim();
    if (token.includes("#invite=")) {
      const index = token.indexOf("#invite=");
      const base = token.slice(0, index);
      if (base && !/^https?:\/\//i.test(base)) return null;
      token = token.slice(index + "#invite=".length);
    } else if (token.startsWith("invite=")) token = token.slice(7);
    token = token.split("&")[0];
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(token) || token.length > 1600) return null;
    const decoded = atob(token.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(decoded, c => c.charCodeAt(0))));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || ![1, 2].includes(parsed.v) ||
        typeof parsed.id !== "string" || !PEER_ID.test(parsed.id)) return null;
    if (parsed.v === 2 && Object.keys(parsed).some(key => key !== "v" && key !== "id")) return null;
    // Old invite fields are deliberately ignored; they are not proof of identity.
    return { id: parsed.id };
  } catch { return null; }
}
