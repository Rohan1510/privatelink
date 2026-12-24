import * as PeerJS from "peerjs";
import { pack } from "peerjs-js-binarypack";
import { FILE_CHUNK_SIZE } from "./fileTransfer.js";

const BufferedConnection = PeerJS.BufferedConnection ?? PeerJS.default.BufferedConnection;
const FRAGMENT_BYTES = 16300; // PeerJS BinaryPack MTU
const MAX_FRAME_BYTES = 16384;
const MAX_CHAT_BYTES = 64 * 1024;
const MAX_FILE_PACKET_BYTES = FILE_CHUNK_SIZE + 512;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function createRateLimit(burst, perSecond, now = performance.now()) {
  let available = burst;
  let last = now;
  return (time = performance.now()) => {
    available = Math.min(burst, available + Math.max(0, time - last) * perSecond / 1000);
    last = time;
    if (available < 1) return false;
    available--;
    return true;
  };
}

// Only small maps, integers, strings and bytes occur in our PeerJS packets.
// Never allocate arrays or iterate container lengths supplied by the sender.
function decodePacket(buffer) {
  const view = new DataView(buffer);
  let offset = 0;
  function take(length) {
    const start = offset;
    offset += length;
    if (offset > buffer.byteLength) throw new Error("Truncated packet");
    return start;
  }

  function read(depth) {
    const tag = view.getUint8(take(1));
    if (tag <= 0x7f) return tag;
    if (tag === 0xcc) return view.getUint8(take(1));
    if (tag === 0xcd) return view.getUint16(take(2));
    if (tag === 0xce) return view.getUint32(take(4));
    if (tag === 0xd3) {
      const number = Number(view.getBigInt64(take(8)));
      if (!Number.isSafeInteger(number)) throw new Error("Invalid integer");
      return number;
    }
    if (tag >= 0x80 && tag <= 0x8f && depth < 2) {
      const record = Object.create(null);
      for (let i = 0; i < tag - 0x80; i++) {
        const key = read(2);
        if (typeof key !== "string" || key.length > 32 || Object.hasOwn(record, key)) {
          throw new Error("Invalid packet field");
        }
        record[key] = read(depth + 1);
      }
      return record;
    }
    if ((tag >= 0xa0 && tag <= 0xbf) || tag === 0xd8 || tag === 0xda) {
      const size = tag >= 0xd8 ? view.getUint16(take(2)) : tag & 15;
      const start = take(size);
      if (tag < 0xb0 || tag === 0xda) return buffer.slice(start, offset);
      return decoder.decode(new Uint8Array(buffer, start, size));
    }
    throw new Error("Unsupported packet field");
  }

  const packet = read(0);
  if (offset !== buffer.byteLength || !packet || Object.getPrototypeOf(packet) !== null) {
    throw new Error("Invalid packet");
  }
  return packet;
}

// PrivateLink uses ordered channels. Only one packet may be in flight between
// fragments, and its byte budget applies before decoding the assembled packet.
export function createPacketReader(fileChannel) {
  const limit = fileChannel ? MAX_FILE_PACKET_BYTES : MAX_CHAT_BYTES;
  const allowFrame = fileChannel ? createRateLimit(4096, 8192) : createRateLimit(96, 48);
  let partial;
  return (buffer) => {
    if (!allowFrame() || !(buffer instanceof ArrayBuffer) || buffer.byteLength > MAX_FRAME_BYTES) {
      throw new Error("Frame limit exceeded");
    }
    const frame = decodePacket(buffer);
    if (!Object.hasOwn(frame, "__peerData")) {
      if (partial) throw new Error("Interrupted fragmented packet");
      return frame;
    }

    const { __peerData: id, n, total, data } = frame;
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(total) ||
        total < 2 || total > Math.ceil(limit / FRAGMENT_BYTES) ||
        n !== (partial?.next ?? 0) || (partial && (partial.id !== id || partial.total !== total)) ||
        !(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > FRAGMENT_BYTES ||
        (n < total - 1 && data.byteLength !== FRAGMENT_BYTES) ||
        n * FRAGMENT_BYTES + data.byteLength > limit) {
      throw new Error("Invalid packet fragment");
    }
    partial ??= { id, total, next: 0, bytes: new Uint8Array(Math.min(limit, total * FRAGMENT_BYTES)) };
    partial.bytes.set(new Uint8Array(data), n * FRAGMENT_BYTES);
    partial.next++;
    if (partial.next < total) return null;
    const bytes = partial.bytes.slice(0, n * FRAGMENT_BYTES + data.byteLength);
    partial = undefined;
    return decodePacket(bytes.buffer);
  };
}

export class LimitedConnection extends BufferedConnection {
  serialization = "binary";
  nextPacketId = 1;
  readPacket = createPacketReader(typeof this.label === "string" && this.label.startsWith("file:"));

  _handleDataMessage({ data }) {
    if (!this.open) return;
    try {
      const packet = this.readPacket(data);
      if (packet) this.emit("data", packet);
    } catch {
      this.close();
    }
  }

  _send(packet) {
    const bytes = pack(packet);
    const limit = this.label.startsWith("file:") ? MAX_FILE_PACKET_BYTES : MAX_CHAT_BYTES;
    if (bytes.byteLength > limit || this.bufferSize > 64) throw new Error("Send limit exceeded");
    if (bytes.byteLength <= FRAGMENT_BYTES) {
      this._bufferedSend(bytes);
      return;
    }
    const id = this.nextPacketId++;
    const total = Math.ceil(bytes.byteLength / FRAGMENT_BYTES);
    for (let n = 0; n < total && this.open; n++) {
      const data = bytes.slice(n * FRAGMENT_BYTES, (n + 1) * FRAGMENT_BYTES);
      this._bufferedSend(pack({ __peerData: id, n, data, total }));
    }
  }
}
