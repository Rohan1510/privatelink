// Orders app-level sends and receives around the ratchet and transport.
export const MAX_SESSION_PACKETS = 128;

export function queueSessionPacket(session, isActive, operation) {
  const active = () => isActive() && !session.packetFailed;
  if (!active()) return Promise.reject(new Error("Session is no longer active"));
  if ((session.pendingPackets ?? 0) >= MAX_SESSION_PACKETS) {
    session.packetFailed = true;
    return Promise.reject(new Error("Session packet queue limit exceeded"));
  }
  session.pendingPackets = (session.pendingPackets ?? 0) + 1;
  const result = (session.packetQueue ?? Promise.resolve()).then(async () => {
    try {
      if (!active()) throw new Error("Session is no longer active");
      return await operation(active);
    } catch (err) {
      // A failed packet poisons this transport session before later jobs run.
      session.packetFailed = true;
      throw err;
    }
  });
  session.packetQueue = result.catch(() => {});
  return result.finally(() => { session.pendingPackets--; });
}

export function sendSessionEnvelope(session, conn, isActive, envelope) {
  return queueSessionPacket(session, isActive, async (active) => {
    const packet = await session.ratchet.encrypt(JSON.stringify(envelope));
    if (!active() || !conn.open) throw new Error("Connection changed before send");
    conn.send(packet);
    if (!isActive() || !conn.open) throw new Error("Connection changed during send");
    return packet;
  });
}

export function receiveSessionEnvelope(session, isActive, packet, onEnvelope = () => {}) {
  return queueSessionPacket(session, isActive, async (active) => {
    const text = await session.ratchet.decrypt(packet);
    if (!active()) throw new Error("Connection changed during receive");
    const envelope = JSON.parse(text);
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
        !["chat", "file_offer", "file_accept", "file_cancel"].includes(envelope.kind)) {
      throw new Error("Invalid secure envelope");
    }
    onEnvelope(envelope);
    return envelope;
  });
}
