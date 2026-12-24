import { decodeCanonicalBase64 } from "./handshake.js";

export const MAX_FILE_SIZE_BYTES = 250 * 1024 * 1024;
export const FILE_CHUNK_SIZE = 16 * 1024;
export const FILE_WINDOW = 64;
export const FILE_IDLE_MS = 30_000;
export const FILE_OFFER_MS = 120_000;
const MAX_FILES = 4;
const MAX_PENDING_CHUNKS = 256;
export const FILE_BUFFER_HIGH_WATER = 512 * 1024;
export const FILE_BUFFER_LOW_WATER = 256 * 1024;

const encoder = new TextEncoder();

export const bytesToB64 = (bytes) => btoa(String.fromCharCode(...bytes));
export const b64ToBytes = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

export function hasFileCapacity(transfers, size, retainedBytes = 0) {
  if (transfers.size >= MAX_FILES || !Number.isSafeInteger(size) || size < 1) return false;
  let total = retainedBytes + size;
  for (const transfer of transfers.values()) total += transfer.size;
  return total <= MAX_FILE_SIZE_BYTES;
}

export function validTransferId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{24}$/.test(id);
}

export function fileMetadata(name, type) {
  const safeName = Array.from(name || "download", char =>
    char.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(char) ? "_" : char
  ).join("").slice(0, 255);
  const mime = typeof type === "string" && type.length <= 128 && /^[\w.+-]+\/[\w.+-]+$/.test(type)
    ? type : "application/octet-stream";
  return { name: safeName, type: mime };
}

export function parseFileOffer(offer) {
  const { transferId, size, totalChunks, name, type, token } = offer;
  if (!validTransferId(transferId) || typeof name !== "string" || !name.length || name.length > 255 ||
      typeof type !== "string" || type.length > 128 ||
      !Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_SIZE_BYTES ||
      totalChunks !== Math.ceil(size / FILE_CHUNK_SIZE)) throw new Error("Invalid file offer");
  decodeCanonicalBase64(token, 16);
  const key = decodeCanonicalBase64(offer.key, 32);
  // Never copy peer-controlled state such as accepted, writable or queue counters.
  return {
    transferId, size, totalChunks, ...fileMetadata(name, type), token, key,
    phase: "file_auth", queuedChunks: 0, nextIndex: 0, receivedBytes: 0,
    writeQueue: Promise.resolve(),
  };
}

// Reserve a slot synchronously, before retaining the packet in the write queue.
export function admitFilePacket(transfer, packet) {
  if (!packet || packet.transferId !== transfer.transferId || packet.type !== transfer.phase) {
    throw new Error("Unexpected file packet");
  }
  switch (packet.type) {
    case "file_auth":
      if (packet.token !== transfer.token) throw new Error("File authentication failed");
      transfer.phase = "file_start";
      break;
    case "file_start":
      if (packet.size !== transfer.size || packet.totalChunks !== transfer.totalChunks) {
        throw new Error("File metadata mismatch");
      }
      transfer.windowed = packet.window === FILE_WINDOW;
      transfer.phase = "file_chunk";
      break;
    case "file_chunk": {
      const index = transfer.queuedChunks;
      const length = Math.min(FILE_CHUNK_SIZE, transfer.size - index * FILE_CHUNK_SIZE);
      const limit = transfer.windowed ? FILE_WINDOW : MAX_PENDING_CHUNKS;
      if (index - transfer.nextIndex >= limit || packet.index !== index ||
          !(packet.iv instanceof ArrayBuffer) || packet.iv.byteLength !== 12 ||
          !(packet.ciphertext instanceof ArrayBuffer) || packet.ciphertext.byteLength !== length + 16) {
        throw new Error("Invalid or excessive file chunk");
      }
      transfer.queuedChunks++;
      if (transfer.queuedChunks === transfer.totalChunks) transfer.phase = "file_end";
      break;
    }
    case "file_end":
      transfer.phase = "finished";
      break;
    default:
      throw new Error("Unexpected file packet");
  }
}

export function appendTransfer(history, entry) {
  const completed = new Set(["cancelled", "failed", "received", "sent"]);
  const rows = history.filter(row => row.transferId !== entry.transferId);
  if (rows.length >= 32) {
    const index = rows.findIndex(row => completed.has(row.status));
    if (index >= 0) rows.splice(index, 1);
  }
  return [...rows, entry];
}

export function makeTransferId() {
  return bytesToB64(crypto.getRandomValues(new Uint8Array(18)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function fileAAD(transferId, index, totalChunks) {
  return encoder.encode(JSON.stringify({ v: 1, transferId, index, totalChunks }));
}

export async function encryptFileChunk(keyBytes, plaintext, additionalData) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, plaintext);
  return { iv: iv.buffer, ciphertext };
}

export async function decryptFileChunk(keyBytes, iv, ciphertext, additionalData) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, ciphertext);
}

export function waitForWritableBuffer(dataChannel) {
  if (!dataChannel || dataChannel.bufferedAmount <= FILE_BUFFER_HIGH_WATER) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("File connection closed"));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      dataChannel.removeEventListener("bufferedamountlow", onLow);
      dataChannel.removeEventListener("close", onClose);
      dataChannel.removeEventListener("error", onClose);
    };
    const timeout = setTimeout(onClose, FILE_IDLE_MS);
    dataChannel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER;
    dataChannel.addEventListener("bufferedamountlow", onLow, { once: true });
    dataChannel.addEventListener("close", onClose, { once: true });
    dataChannel.addEventListener("error", onClose, { once: true });
  });
}
