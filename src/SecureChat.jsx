import React, { useCallback, useEffect, useRef, useState } from "react";
import { SignalingPeer, validPeerAddress } from "./signaling";
import { LimitedConnection, createRateLimit } from "./peerTransport";
import { loadOrCreateIdentity } from "./identity";
import { generateDHKeyPair, computeDHSecret, DoubleRatchetSession, MAX_RATCHET_PLAINTEXT_BYTES } from "./ratchet";
import { createSignedHandshake, verifySignedHandshake, deriveSessionMaterial, importConfirmationKey, createKeyConfirmation, verifyKeyConfirmation, HANDSHAKE_MAX_AGE_MS, PROTOCOL_VERSION } from "./handshake";
import { sendSessionEnvelope, receiveSessionEnvelope } from "./sessionTransport";
import { loadTrustedStore, saveTrustedStore, peerTrustState, verifyPeerFingerprint, revokePeerPin } from "./trustStore";
import { getRoutingId, createRoutingId, loadRelayConfig } from "./peerConfig";
import { isRelayConnection } from "./relayPolicy";
import {
  MAX_FILE_SIZE_BYTES,
  FILE_CHUNK_SIZE,
  FILE_WINDOW,
  FILE_IDLE_MS,
  FILE_OFFER_MS,
  admitFilePacket,
  appendTransfer,
  fileMetadata,
  hasFileCapacity,
  parseFileOffer,
  validTransferId,
  bytesToB64,
  makeTransferId,
  fileAAD,
  encryptFileChunk,
  decryptFileChunk,
  waitForWritableBuffer,
} from "./fileTransfer";
import AlfaRomeoUI from "./AlfaRomeoUI";
import {
  getFriends,
  saveFriend,
  removeFriend,
  generateInvitePayload,
  parseInvitePayload,
} from "./friendsStore";

/* ========================================================================= */
/* === UTILITIES & SECURITY LIMITS ========================================= */
/* ========================================================================= */

const MAX_MESSAGES = 1000;
const MAX_NONCES = 1000;
const MAX_MESSAGE_LENGTH = 8192;          // 8 KB text per message
const MAX_UNVERIFIED_PACKETS = 32;
const HANDSHAKE_TIMEOUT_MS = 20_000;

// Timestamped sliding window nonce eviction map
const seenHandshakeNonces = new Map();

function evictOldNonces() {
  const now = Date.now();
  for (const [nonce, ts] of seenHandshakeNonces.entries()) {
    if (now - ts > HANDSHAKE_MAX_AGE_MS) {
      seenHandshakeNonces.delete(nonce);
    }
  }
  if (seenHandshakeNonces.size >= MAX_NONCES) {
    const oldestKey = seenHandshakeNonces.keys().next().value;
    if (oldestKey) seenHandshakeNonces.delete(oldestKey);
  }
}

function armFileTimeout(transfer, onTimeout, delay = FILE_IDLE_MS) {
  clearTimeout(transfer.timeout);
  transfer.timeout = setTimeout(onTimeout, delay);
}

function releaseFile(transfer) {
  if (!transfer) return;
  clearTimeout(transfer.timeout);
  transfer.resume?.();
  transfer.chunks = [];
  transfer.writable?.abort().catch((err) => console.warn("Could not abort file save:", err));
}

async function fingerprint(pubKeyRaw) {
  const hash = await crypto.subtle.digest("SHA-256", pubKeyRaw);
  const hashArray = Array.from(new Uint8Array(hash));
  const hex = hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
  // Canonical 8-chunk formatted fingerprint
  return hex.toUpperCase().match(/.{1,4}/g).slice(0, 8).join(" ");
}

/* ========================================================================= */
/* === MAIN COMPONENT ====================================================== */
/* ========================================================================= */

export default function SecureChat({ user, onRename, initialRelay, accessCode } = {}) {
  const [myId, setMyId] = useState("");
  const [peerId, setPeerId] = useState("");
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("disconnected");
  const [fingerprintStr, setFingerprintStr] = useState("");
  const [trust, setTrust] = useState("unverified");
  const [ratchetEpoch, setRatchetEpoch] = useState(0);
  const [friends, setFriends] = useState(() => getFriends(user?.userId));
  const [rawMyFingerprint, setRawMyFingerprint] = useState("");
  const [inboundInvite, setInboundInvite] = useState(null);
  const [connectionRequest, setConnectionRequest] = useState(null);
  const [peerNotice, setPeerNotice] = useState("");

  const myIdRef = useRef("");
  const peerRef = useRef(null);
  const connRef = useRef(null);
  const pendingConnRef = useRef(null);
  const dialTimeoutRef = useRef(null);
  const identityRef = useRef(null);
  const sessionRef = useRef({});
  const trustedRef = useRef(loadTrustedStore());
  const queuedPacketsRef = useRef([]);
  const trustRef = useRef("unverified");
  const statusRef = useRef("disconnected");
  const outgoingFilesRef = useRef(new Map());
  const incomingFilesRef = useRef(new Map());
  const fileConnectionsRef = useRef(new Map());
  const downloadsRef = useRef(new Map());
  const [fileTransfers, setFileTransfers] = useState([]);

  const updateTransfer = useCallback((transferId, patch) => {
    setFileTransfers((current) => current.map((transfer) => (
      transfer.transferId === transferId ? { ...transfer, ...patch } : transfer
    )));
  }, []);

  const stopFileTransfer = useCallback((transferId, patch) => {
    const incoming = incomingFilesRef.current.get(transferId);
    const outgoing = outgoingFilesRef.current.get(transferId);
    if (!incoming && !outgoing) return false;

    incomingFilesRef.current.delete(transferId);
    outgoingFilesRef.current.delete(transferId);
    releaseFile(incoming ?? outgoing);
    const fileConn = fileConnectionsRef.current.get(transferId);
    fileConnectionsRef.current.delete(transferId);
    fileConn?.close();
    updateTransfer(transferId, patch);
    return true;
  }, [updateTransfer]);

  // Sync myId state to ref for stale-closure safety
  useEffect(() => {
    myIdRef.current = myId;
  }, [myId]);

  // Trust and status refs are updated together with state at each transition.

  /* ===== CLEANUP & RESET ===== */
  const cleanupAndReset = useCallback((targetConn = null, reason = "") => {
    if (targetConn && targetConn !== connRef.current) {
      return;
    }

    console.warn("[SecureChat] connection reset:", reason);

    clearTimeout(sessionRef.current?.handshakeTimer);
    clearTimeout(sessionRef.current?.verificationTimer);
    clearTimeout(dialTimeoutRef.current);
    if (sessionRef.current?.ratchet) {
      try {
        sessionRef.current.ratchet.destroy();
      } catch (err) {
        console.warn("Ratchet destroy warning:", err);
      }
    }

    const closingConn = connRef.current;
    const pending = pendingConnRef.current;
    pendingConnRef.current = null;
    connRef.current = null;
    sessionRef.current = {};
    try {
      closingConn?.close();
      if (pending && pending !== closingConn) pending.close();
    } catch (err) {
      console.warn("Connection close warning:", err);
    }

    queuedPacketsRef.current = [];
    outgoingFilesRef.current.forEach(releaseFile);
    outgoingFilesRef.current.clear();
    incomingFilesRef.current.forEach(releaseFile);
    incomingFilesRef.current.clear();
    for (const fileConn of fileConnectionsRef.current.values()) fileConn.close();
    fileConnectionsRef.current.clear();
    for (const [url, download] of downloadsRef.current) {
      clearTimeout(download.timer);
      URL.revokeObjectURL(url);
    }
    downloadsRef.current.clear();
    setFileTransfers([]);

    setMessages([]);
    setPeerId("");
    setInput("");
    setStatus("disconnected");
    statusRef.current = "disconnected";
    setFingerprintStr("");
    setTrust("unverified");
    trustRef.current = "unverified";
    setRatchetEpoch(0);
  }, []);

  /* ===== SEND HANDSHAKE ===== */
  const prepareHandshake = useCallback(async (conn, state, replyTo = "") => {
    const identity = identityRef.current;
    const isActive = () => connRef.current === conn && sessionRef.current === state;
    if (!isActive() || !identity || !state.session) throw new Error("Handshake unavailable");
    const packet = await createSignedHandshake({
      from: myIdRef.current || peerRef.current?.id, to: conn.peer,
      identity, sessionPublicKey: state.session.publicKey, replyTo,
    });
    if (!isActive()) throw new Error("Handshake session changed");
    state.localHandshake = packet;
    return packet;
  }, []);

  /* ===== PROCESS INBOUND RATCHET PACKET ===== */
  const sendSecureEnvelope = useCallback(async (envelope) => {
    const state = sessionRef.current;
    const conn = connRef.current;
    const isCurrent = () => sessionRef.current === state && connRef.current === conn;
    const isActive = () => isCurrent() && !!conn?.open && isRelayConnection(conn) && trustRef.current === "verified" && statusRef.current === "secure";
    if (!isActive() || !state.ratchet) {
      if (conn && isCurrent()) cleanupAndReset(conn, "Secure connection unavailable");
      throw new Error("Secure connection is not available");
    }
    try {
      await sendSessionEnvelope(state, conn, isActive, envelope);
      if (isActive()) setRatchetEpoch(state.ratchet.ratchetCount);
    } catch (err) {
      if (isCurrent()) cleanupAndReset(conn, "Encrypted send failed; reconnect required");
      throw err;
    }
  }, [cleanupAndReset]);

  const startOutboundFileTransfer = useCallback((transferId, windowed) => {
    const transfer = outgoingFilesRef.current.get(transferId);
    if (!transfer || transfer.started || !peerRef.current || !connRef.current || !connRef.current.peer) return;
    transfer.started = true;
    updateTransfer(transferId, { status: "connecting" });

    let fileConn;
    try {
      fileConn = peerRef.current.connect(connRef.current.peer, {
        label: `file:${transferId}`,
        reliable: true,
        serialization: "binary",
      });
    } catch {
      // The failure below is shown locally without logging signaling details.
    }
    const isActive = () => outgoingFilesRef.current.get(transferId) === transfer;
    const fail = (error) => {
      if (isActive()) stopFileTransfer(transferId, { status: "failed", error });
    };
    if (!fileConn) {
      fail("File connection failed");
      return;
    }
    fileConnectionsRef.current.set(transferId, fileConn);

    const timeout = () => fail("Transfer timed out");
    armFileTimeout(transfer, timeout);

    fileConn.on("error", () => {
      fail("File connection failed");
    });

    fileConn.on("close", () => {
      if (!isActive()) return;
      if (transfer.sent) stopFileTransfer(transferId, { status: "sent", progress: 100 });
      else fail("Transfer interrupted");
    });
    fileConn.on("data", (packet) => {
      if (!isActive()) return;
      if (!transfer.resume || packet.type !== "file_ack" || packet.transferId !== transferId ||
          packet.count !== transfer.awaiting) {
        fail("Unexpected file acknowledgement");
        return;
      }
      transfer.resume();
      transfer.resume = null;
    });

    fileConn.on("open", async () => {
      if (!isActive()) return;
      if (!isRelayConnection(fileConn)) { fail("Relay connection configuration rejected"); return; }
      try {
        fileConn.send({ type: "file_auth", transferId, token: transfer.token });
        fileConn.send({ type: "file_start", transferId, totalChunks: transfer.totalChunks, size: transfer.size, window: windowed ? FILE_WINDOW : 0 });
        updateTransfer(transferId, { status: "sending" });
        for (let index = 0; index < transfer.totalChunks; index++) {
          await waitForWritableBuffer(fileConn.dataChannel);
          if (!isActive()) return;
          const start = index * FILE_CHUNK_SIZE;
          const plaintext = await transfer.file.slice(start, Math.min(start + FILE_CHUNK_SIZE, transfer.file.size)).arrayBuffer();
          const { iv, ciphertext } = await encryptFileChunk(transfer.key, plaintext, fileAAD(transferId, index, transfer.totalChunks));
          if (outgoingFilesRef.current.get(transferId) !== transfer) return;
          if (!isRelayConnection(fileConn)) { fail("Relay connection configuration rejected"); return; }
          fileConn.send({ type: "file_chunk", transferId, index, iv, ciphertext });
          if (!fileConn.open) return;
          armFileTimeout(transfer, timeout);
          // New receivers advertise write acknowledgements. Older peers use
          // the existing ordered stream and local bufferedAmount backpressure.
          if (windowed && (index + 1) % FILE_WINDOW === 0 && index + 1 < transfer.totalChunks) {
            transfer.awaiting = index + 1;
            await new Promise(resolve => { transfer.resume = resolve; });
            if (!isActive()) return;
          }
          updateTransfer(transferId, { progress: Math.round(((index + 1) / transfer.totalChunks) * 100) });
        }
        await waitForWritableBuffer(fileConn.dataChannel);
        if (outgoingFilesRef.current.get(transferId) !== transfer) return;
        if (!isRelayConnection(fileConn)) { fail("Relay connection configuration rejected"); return; }
        fileConn.send({ type: "file_end", transferId });
        if (!fileConn.open) return;
        transfer.sent = true;
        armFileTimeout(transfer, timeout);
      } catch (err) {
        console.error("File transfer failed:", err);
        fail("Transfer interrupted");
      }
    });
  }, [stopFileTransfer, updateTransfer]);

  const fileAccepted = useCallback((peerId, transferId) => (
    trustRef.current === "verified" && statusRef.current === "secure" &&
    connRef.current?.peer === peerId && incomingFilesRef.current.get(transferId)?.accepted === true &&
    !fileConnectionsRef.current.has(transferId)
  ), []);

  const handleFileConnection = useCallback((fileConn) => {
    const transferId = fileConn.label.slice("file:".length);
    const transfer = incomingFilesRef.current.get(transferId);
    if (!fileAccepted(fileConn.peer, transferId)) {
      fileConn.close();
      return;
    }
    fileConnectionsRef.current.set(transferId, fileConn);
    const isActive = () => incomingFilesRef.current.get(transferId) === transfer;
    const fail = (error) => {
      if (isActive()) stopFileTransfer(transferId, { status: "failed", error });
    };
    const timeout = () => fail("Transfer timed out");
    fileConn.on("open", () => {
      if (!isActive()) return;
      if (!isRelayConnection(fileConn)) return fail("Relay connection configuration rejected");
      armFileTimeout(transfer, timeout);
    });
    fileConn.on("close", () => {
      // Process packets already queued before deciding whether the file is incomplete.
      void transfer.writeQueue.then(() => fail("Transfer interrupted"));
    });
    fileConn.on("error", () => fail("File connection failed"));
    fileConn.on("data", (packet) => {
      if (!isActive()) return;
      try {
        admitFilePacket(transfer, packet);
      } catch {
        fail("Invalid file packet or receive queue full");
        return;
      }
      armFileTimeout(transfer, timeout);
      if (packet.type === "file_auth") return;
      if (packet.type === "file_start") {
        updateTransfer(transferId, { status: "receiving" });
        return;
      }
      transfer.writeQueue = transfer.writeQueue.then(async () => {
        if (!isActive()) return;
        if (!isRelayConnection(fileConn)) throw new Error("Relay connection configuration rejected");
        if (packet.type === "file_chunk") {
          const plaintext = await decryptFileChunk(
            transfer.key,
            packet.iv,
            packet.ciphertext,
            fileAAD(transferId, packet.index, transfer.totalChunks)
          );
          if (!isActive()) return;
          if (transfer.receivedBytes + plaintext.byteLength > transfer.size) throw new Error("File size limit exceeded");
          
          if (transfer.writable) {
            await transfer.writable.write(plaintext);
          } else {
            transfer.chunks.push(plaintext);
          }

          if (!isActive()) return;
          armFileTimeout(transfer, timeout);
          transfer.nextIndex++;
          transfer.receivedBytes += plaintext.byteLength;
          if (transfer.windowed && transfer.nextIndex % FILE_WINDOW === 0 && transfer.nextIndex < transfer.totalChunks) {
            fileConn.send({ type: "file_ack", transferId, count: transfer.nextIndex });
          }
          updateTransfer(transferId, { progress: Math.round((transfer.nextIndex / transfer.totalChunks) * 100) });
          return;
        }
        if (packet.type === "file_end") {
          if (transfer.nextIndex !== transfer.totalChunks || transfer.receivedBytes !== transfer.size) throw new Error("Incomplete file transfer");
          
          if (transfer.writable) {
            await transfer.writable.close();
            if (!isActive()) return;
          } else if (transfer.chunks) {
            const blob = new Blob(transfer.chunks, { type: transfer.type || "application/octet-stream" });
            const downloadUrl = URL.createObjectURL(blob);
            const timer = setTimeout(() => {
              URL.revokeObjectURL(downloadUrl);
              downloadsRef.current.delete(downloadUrl);
            }, 60_000);
            downloadsRef.current.set(downloadUrl, { timer, size: blob.size });
            const a = document.createElement("a");
            a.href = downloadUrl;
            a.download = transfer.name || "download";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            transfer.chunks = [];
          }

          clearTimeout(transfer.timeout);
          incomingFilesRef.current.delete(transferId);
          fileConnectionsRef.current.delete(transferId);
          fileConn.close();
          updateTransfer(transferId, { status: "received", progress: 100 });
        }
      }).catch((err) => {
        console.error("Rejected file packet:", err);
        fail("Could not receive file");
      });
    });
  }, [fileAccepted, stopFileTransfer, updateTransfer]);

  const handleInboundEnvelope = useCallback((envelope) => {
    if (envelope.kind === "chat") {
      if (typeof envelope.text !== "string" || envelope.text.length > MAX_MESSAGE_LENGTH) throw new Error("Invalid message");
      setMessages((m) => [...m.slice(1 - MAX_MESSAGES), { from: "peer", text: envelope.text }]);
      return;
    }
    const { transferId } = envelope;
    if (!validTransferId(transferId)) throw new Error("Invalid transfer ID");
    if (envelope.kind === "file_offer") {
      if (!sessionRef.current.allowOffer()) throw new Error("Too many file offers");
      if (incomingFilesRef.current.has(transferId) || outgoingFilesRef.current.has(transferId)) return;
      const transfer = parseFileOffer(envelope);
      let retained = 0;
      for (const download of downloadsRef.current.values()) retained += download.size;
      if (!hasFileCapacity(incomingFilesRef.current, transfer.size, retained)) {
        void sendSecureEnvelope({ kind: "file_cancel", transferId }).catch(() => {});
        return;
      }
      incomingFilesRef.current.set(transferId, transfer);
      armFileTimeout(transfer, () => stopFileTransfer(transferId, { status: "failed", error: "Offer expired" }), FILE_OFFER_MS);
      setFileTransfers((current) => appendTransfer(current, {
        transferId, name: transfer.name, size: transfer.size,
        progress: 0, status: "offered", direction: "incoming",
      }));
      return;
    }
    if (envelope.kind === "file_accept") {
      startOutboundFileTransfer(transferId, envelope.window === FILE_WINDOW);
    }
    if (envelope.kind === "file_cancel") {
      stopFileTransfer(transferId, { status: "cancelled", error: undefined });
    }
  }, [startOutboundFileTransfer, stopFileTransfer, sendSecureEnvelope]);

  const processInboundRatchetPacket = useCallback((pkt) => {
    const state = sessionRef.current;
    const conn = connRef.current;
    const isCurrent = () => sessionRef.current === state && connRef.current === conn;
    const isActive = () => isCurrent() && !!conn?.open && isRelayConnection(conn) && trustRef.current === "verified" && statusRef.current === "secure";
    return receiveSessionEnvelope(state, isActive, pkt, (envelope) => {
      setRatchetEpoch(state.ratchet.ratchetCount);
      handleInboundEnvelope(envelope);
    }).catch(() => {
      if (isCurrent()) cleanupAndReset(conn, "Encrypted packet authentication or processing failed; reconnect required");
    });
  }, [cleanupAndReset, handleInboundEnvelope]);

  /* ===== CONNECTION & HANDSHAKE MANAGEMENT ===== */
  const setupConn = useCallback(async (conn, initiator) => {
    if (connRef.current && connRef.current !== conn) {
      cleanupAndReset(connRef.current, "Replacing connection");
    }

    if (!isRelayConnection(conn)) { conn.close(); cleanupAndReset(null, "Relay configuration rejected"); setPeerNotice("Relay connection configuration rejected"); return; }
    connRef.current = conn;
    setPeerId(conn.peer);
    setStatus("handshaking");
    statusRef.current = "handshaking";
    setTrust("unverified");
    trustRef.current = "unverified";
    queuedPacketsRef.current = [];

    const state = { session: null, localHandshake: null, handshakeAccepted: false, handshakeInProgress: false, trustReady: false, confirmationReady: false, confirming: false, pendingConfirmation: null };
    state.allowOffer = createRateLimit(6, 0.2);
    state.allowSendOffer = createRateLimit(6, 0.2);
    sessionRef.current = state;
    const isActive = () => connRef.current === conn && sessionRef.current === state;
    state.handshakeTimer = setTimeout(() => { if (isActive()) cleanupAndReset(conn, "Authenticated handshake timed out"); }, HANDSHAKE_TIMEOUT_MS);
    const ready = generateDHKeyPair().then((session) => { state.session = session; return session; });
    conn.on("close", () => { if (isActive()) cleanupAndReset(conn, "Connection closed"); });
    conn.on("error", () => { if (isActive()) cleanupAndReset(conn, "Connection error"); });

    const finishConfirmation = async (packet) => {
      if (!isActive()) return;
      if (state.confirming || state.trustReady || !state.confirmationReady) throw new Error("Unexpected key confirmation");
      state.confirming = true;
      await verifyKeyConfirmation(packet, state.confirmationKey, state.confirmationContext,
        initiator ? "responder" : "initiator");
      if (!isActive()) return;
      state.confirmationKey = null;
      state.confirmationContext = null;
      clearTimeout(state.handshakeTimer);
      state.trustReady = true;
      trustedRef.current = loadTrustedStore();
      const decision = peerTrustState(trustedRef.current, conn.peer, state.peerFingerprint);
      trustRef.current = decision;
      statusRef.current = decision === "verified" ? "secure" : "verification_required";
      setTrust(decision);
      setStatus(statusRef.current);
      if (decision === "verified") {
        const queued = queuedPacketsRef.current.splice(0);
        await Promise.all(queued.map(processInboundRatchetPacket));
      } else {
        state.verificationTimer = setTimeout(() => {
          if (isActive() && statusRef.current === "verification_required") {
            cleanupAndReset(conn, "Verification expired");
            setPeerNotice("Verification expired. Reconnect to try again.");
          }
        }, 120_000);
      }
    };

    conn.on("data", async (pkt) => {
      if (!isActive()) return;
      if (!isRelayConnection(conn)) {
        cleanupAndReset(conn, "Relay connection configuration rejected");
        return;
      }
      try {
        if (!["disconnect", "handshake", "key_confirm", "ratchet_msg"].includes(pkt.type)) throw new Error("Invalid packet type");

        if (pkt.type === "disconnect") {
          cleanupAndReset(conn, "Peer sent disconnect");
          return;
        }

        if (pkt.type === "handshake") {
          if (state.handshakeInProgress || state.handshakeAccepted) {
            cleanupAndReset(conn, "Duplicate handshake");
            return;
          }
          state.handshakeInProgress = true;
          const session = await ready;
          if (!isActive()) return;
          evictOldNonces();

          const currentMyId = myIdRef.current || peerRef.current?.id;
          if (pkt.v !== PROTOCOL_VERSION) {
            alert("Incompatible PrivateLink protocol. Refresh both clients and reconnect.");
            cleanupAndReset(conn, "Protocol version rejected");
            return;
          }
          const expectedReply = initiator ? state.localHandshake?.nonce : "";
          if (typeof expectedReply !== "string" || seenHandshakeNonces.has(pkt.nonce)) throw new Error("Unexpected or replayed handshake");
          const verified = await verifySignedHandshake(pkt, { from: conn.peer, to: currentMyId, replyTo: expectedReply });
          if (!isActive()) return;
          if (seenHandshakeNonces.has(verified.packet.nonce)) throw new Error("Replayed handshake");
          evictOldNonces();
          seenHandshakeNonces.set(verified.packet.nonce, Date.now());

          // Both signed messages bind the fresh ECDH exchange to this session.
          const localHello = initiator ? state.localHandshake : await prepareHandshake(conn, state, verified.packet.nonce);
          if (!isActive()) return;
          const shared = await computeDHSecret(session.privateKey, verified.peerSessionPub);
          const ratchet = new DoubleRatchetSession();
          let material, confirmationKey, confirmationContext;
          try {
            material = await deriveSessionMaterial(shared,
              initiator ? localHello : verified.packet,
              initiator ? verified.packet : localHello);
            await ratchet.init(initiator, material.root, session, verified.peerSessionPub, verified.packet.sessionPub, material.context);
            confirmationKey = await importConfirmationKey(material.confirmationKey);
            confirmationContext = material.context.slice();
          } catch (err) {
            ratchet.destroy();
            throw err;
          } finally {
            shared.fill(0);
            material?.root.fill(0);
            material?.confirmationKey.fill(0);
            material?.context.fill(0);
          }
          if (!isActive()) { ratchet.destroy(); return; }
          const myFP = await fingerprint(identityRef.current.publicKeyRaw);
          const theirFP = await fingerprint(verified.peerIdentityPubRaw);
          if (!isActive()) { ratchet.destroy(); return; }
          state.ratchet = ratchet;
          state.confirmationKey = confirmationKey;
          state.confirmationContext = confirmationContext;
          state.handshakeAccepted = true;
          setRatchetEpoch(ratchet.ratchetCount);

          state.peerFingerprint = theirFP;
          setFingerprintStr(`${myFP} ↔ ${theirFP}`);

          // Reply and send role-bound key confirmation before unlocking trust.
          if (!initiator) conn.send(localHello);
          if (!isActive()) return;
          const confirmation = await createKeyConfirmation(confirmationKey, confirmationContext,
            initiator ? "initiator" : "responder");
          if (!isActive()) return;
          conn.send(confirmation);
          if (!isActive()) return;
          state.confirmationReady = true;
          if (state.pendingConfirmation) {
            const pending = state.pendingConfirmation;
            state.pendingConfirmation = null;
            await finishConfirmation(pending);
          }
        }

        if (pkt.type === "key_confirm") {
          if (!state.handshakeInProgress || state.confirming || state.trustReady) throw new Error("Unexpected key confirmation");
          if (!state.confirmationReady) {
            if (state.pendingConfirmation) throw new Error("Duplicate key confirmation");
            state.pendingConfirmation = pkt;
            return;
          }
          await finishConfirmation(pkt);
        }

        if (pkt.type === "ratchet_msg") {
          if (!state.ratchet || !state.handshakeAccepted) throw new Error("Premature encrypted packet");

          if (trustRef.current !== "verified" || statusRef.current !== "secure") {
            if (queuedPacketsRef.current.length >= MAX_UNVERIFIED_PACKETS) {
              cleanupAndReset(conn, "Unverified packet limit exceeded");
              return;
            }
            queuedPacketsRef.current.push(pkt);
            return;
          }

          await processInboundRatchetPacket(pkt);
        }
      } catch (err) {
        if (isActive()) {
          console.warn("Peer handshake or packet processing failed:", err);
          cleanupAndReset(conn, "Handshake or packet processing failed");
        }
      }
    });

    try {
      await ready;
      if (isActive() && initiator) {
        if (!isRelayConnection(conn)) {
          cleanupAndReset(conn, "Relay connection configuration rejected");
          return;
        }
        const hello = await prepareHandshake(conn, state);
        if (isActive()) conn.send(hello);
      }
    } catch {
      if (isActive()) cleanupAndReset(conn, "Could not initialize handshake");
    }
  }, [cleanupAndReset, processInboundRatchetPacket, prepareHandshake]);

  /* ===== INITIALIZATION ===== */
  useEffect(() => {
    setFriends(getFriends(user?.userId));
  }, [user?.userId]);

  // Keep only the parsed address while the invitation is awaiting a decision.
  useEffect(() => {
    const readInvite = () => {
      const { hash, pathname, search } = window.location;
      if (!hash.startsWith("#invite=")) return;
      setInboundInvite(parseInvitePayload(hash));
      window.history.replaceState(window.history.state, "", pathname + search);
    };
    readInvite();
    window.addEventListener("hashchange", readInvite);
    return () => window.removeEventListener("hashchange", readInvite);
  }, []);

  useEffect(() => {
    let peerInst = null;
    let cancelled = false;
    let routingId;
    let relay = initialRelay;
    let refreshTimer;
    const relayAbort = new AbortController();

    const clearPeer = () => {
      const oldPeer = peerInst;
      peerInst = null;
      if (peerRef.current === oldPeer) peerRef.current = null;
      if (oldPeer) oldPeer.destroy();
      myIdRef.current = "";
      setMyId("");
    };

    function initPeer(id, temporary = false) {
      if (cancelled) return;
      let peer;
      try {
        if (!relay || relay.expiresAt <= Date.now() + 60_000) throw new Error("Expired relay");
        // Use only fresh Cloudflare TLS TURN credentials; never fall back to STUN.
        peer = new SignalingPeer(id, {
          relayConfig: relay.config, relayExpiresAt: relay.expiresAt,
          available: () => !cancelled && statusRef.current === "disconnected" &&
            !connRef.current && !pendingConnRef.current,
          fileAccepted,
          showRequest: setConnectionRequest,
        });
      } catch {
        clearPeer();
        setPeerNotice("Signaling initialization failed. Reload to retry.");
        return;
      }
      peerInst = peer;
      peerRef.current = peer;
      const current = () => !cancelled && peerInst === peer;
      peer.on("open", (id) => {
        if (!current()) return;
        myIdRef.current = id;
        setMyId(id);
        if (!temporary) setPeerNotice("");
      });
      peer.on("error", (err) => {
        if (!current()) return;
        if (err?.type === "unavailable-id" && !myIdRef.current && !temporary) {
          // Random unrelated temporary address; never derive from the stable ID.
          routingId = createRoutingId();
          peerInst = null;
          peerRef.current = null;
          peer.destroy();
          setPeerNotice("Temporary connection ID for this tab. Share a new invite.");
          initPeer(routingId, true);
          return;
        }
        if (err?.type === "peer-unavailable" && statusRef.current === "connecting") {
          cleanupAndReset(null, "Peer unavailable");
          setPeerNotice("The contact is not reachable. Check their invite and network; relay connectivity may be blocked.");
          return;
        }
        if (!myIdRef.current) {
          cleanupAndReset(null, "Signaling initialization failed");
          clearPeer();
          setPeerNotice("Signaling unavailable. Reload to retry.");
        } else {
          setPeerNotice("Signaling connection interrupted. Reconnect when available.");
        }
      });
      peer.on("connection", (conn) => {
        if (!current() || !(conn instanceof LimitedConnection) ||
            !conn.reliable || typeof conn.label !== "string" || conn.label.length > 128) {
          conn.close();
          return;
        }
        if (conn.label?.startsWith("file:")) {
          handleFileConnection(conn);
          return;
        }
        if (connRef.current || pendingConnRef.current) {
          conn.close();
          return;
        }
        setupConn(conn, false);
      });
    }

    // Refresh before expiry; update every current data channel and future allocations.
    // Any failure closes the session instead of silently changing transport policy.
    function scheduleRefresh() {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(async () => {
        try {
          const fresh = await loadRelayConfig({ accessCode, signal: relayAbort.signal });
          if (cancelled) return;
          relay = fresh;
          if (peerInst) {
            peerInst.refreshRelay(fresh.config, fresh.expiresAt);
          }
          scheduleRefresh();
        } catch {
          if (cancelled) return;
          cleanupAndReset(null, "Private relay refresh failed");
          clearPeer();
          setPeerNotice("Private relay expired or unavailable. Reload to retry.");
        }
      }, Math.max(1_000, relay.expiresAt - Date.now() - 300_000));
    }

    (async () => {
      try {
        identityRef.current = await loadOrCreateIdentity();
        const fp = await fingerprint(identityRef.current.publicKeyRaw);
        if (cancelled) return;
        setRawMyFingerprint(fp);
        routingId = getRoutingId();
        initPeer(routingId);
        scheduleRefresh();
      } catch {
        if (!cancelled) setPeerNotice("Could not initialize private identity or signaling.");
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(refreshTimer);
      relayAbort.abort();
      if (peerInst && peerRef.current === peerInst) {
        cleanupAndReset(null, "Peer closed");
        peerRef.current = null;
        peerInst.destroy();
      }
    };
  }, [setupConn, handleFileConnection, fileAccepted, cleanupAndReset, initialRelay, accessCode]);

  /* ===== INITIATE OUTBOUND CONNECTION ===== */
  function connect(targetId) {
    const target = typeof targetId === "string" ? targetId.trim() : "";
    if (!target || statusRef.current !== "disconnected" || connRef.current || pendingConnRef.current) return;
    if (!validPeerAddress(target)) {
      setPeerId("");
      setPeerNotice("Enter a valid connection ID.");
      return;
    }

    if (target === myIdRef.current) {
      alert("❌ You cannot connect to your own Secure ID.");
      return;
    }

    const peer = peerRef.current;
    if (!peer || peer.destroyed || !myIdRef.current) {
      alert("The connection endpoint is not ready. Please retry.");
      return;
    }
    if (!peer.allowDial()) {
      setPeerId("");
      setPeerNotice("Too many connection attempts. Wait 5 seconds and try again.");
      return;
    }
    peer.clearRequest();
    setPeerNotice("");
    setPeerId(target);
    setStatus("connecting");
    statusRef.current = "connecting";

    let conn = null;
    const failConnect = (message) => {
      peer.off("open", dial);
      if (peerRef.current !== peer || pendingConnRef.current !== conn || statusRef.current !== "connecting") return;
      cleanupAndReset(null, "Outgoing connection failed");
      setPeerNotice(message);
    };
    const dial = () => {
      if (peerRef.current !== peer || statusRef.current !== "connecting" || pendingConnRef.current) return;
      try {
        conn = peer.connect(target, { reliable: true });
      } catch {
        failConnect("Could not start the connection.");
        return;
      }
      if (!conn) {
        conn = null;
        failConnect("Signaling unavailable. Please retry.");
        return;
      }
      pendingConnRef.current = conn;
      conn.on("open", () => {
        if (pendingConnRef.current !== conn) { conn.close(); return; }
        clearTimeout(dialTimeoutRef.current);
        pendingConnRef.current = null;
        setupConn(conn, true);
      });
      conn.on("error", () => failConnect("Could not connect to this peer."));
    };
    dialTimeoutRef.current = setTimeout(
      () => failConnect("Connection timed out. Check the ID and ask your contact to accept the request."),
      50_000
    );
    if (peer.open) dial();
    else {
      peer.once("open", dial);
      try {
        if (peer.disconnected) peer.reconnect();
      } catch {
        failConnect("Signaling unavailable. Please retry.");
      }
    }
    return true;
  }

  /* ===== EXPLICIT TRUST CONFIRMATION ===== */
  async function trustIdentity(suppliedFingerprint) {
    const conn = connRef.current;
    const state = sessionRef.current;
    if (!conn?.open || !state.handshakeAccepted || !state.trustReady ||
        statusRef.current !== "verification_required") return { ok: false, error: "Verification is no longer available. Reconnect and try again." };

    // Never allow a click, invite fingerprint, or claimed routing ID alone
    // to grant trust. The user must supply the complete independent value.
    const next = verifyPeerFingerprint(loadTrustedStore(), conn.peer, state.peerFingerprint, suppliedFingerprint);
    if (!next) return { ok: false, error: "Fingerprint does not match. Confirm it with your contact through a trusted channel." };
    if (!saveTrustedStore(next)) return { ok: false, error: "Could not save verification. Chat remains locked." };
    trustedRef.current = next;

    clearTimeout(state.verificationTimer);
    trustRef.current = "verified";
    statusRef.current = "secure";
    setTrust("verified");
    setStatus("secure");
    const queued = queuedPacketsRef.current.splice(0);
    await Promise.all(queued.map(processInboundRatchetPacket));
    return { ok: true };
  }

  async function selectFile(file) {
    if (!file || trustRef.current !== "verified" || statusRef.current !== "secure") return;
    if (file.size < 1 || file.size > MAX_FILE_SIZE_BYTES) {
      alert("Files must be between 1 byte and 250 MiB.");
      return;
    }
    if (!hasFileCapacity(outgoingFilesRef.current, file.size)) {
      alert("Wait for a transfer to finish. Up to 4 files totaling 250 MiB can be pending or sending.");
      return;
    }
    if (!sessionRef.current.allowSendOffer()) {
      alert("Too many file offers. Wait 5 seconds before sending another.");
      return;
    }
    const transferId = makeTransferId();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const token = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const totalChunks = Math.ceil(file.size / FILE_CHUNK_SIZE);
    const metadata = fileMetadata(file.name, file.type);
    const transfer = { transferId, file, size: file.size, key, token, totalChunks, started: false };
    outgoingFilesRef.current.set(transferId, transfer);
    armFileTimeout(transfer, () => stopFileTransfer(transferId, { status: "failed", error: "Offer expired" }), FILE_OFFER_MS);
    setFileTransfers((current) => appendTransfer(current, {
      transferId, name: metadata.name, size: file.size, progress: 0, status: "waiting for acceptance", direction: "outgoing",
    }));
    try {
      await sendSecureEnvelope({
        kind: "file_offer", transferId, ...metadata,
        size: file.size, totalChunks, key: bytesToB64(key), token,
      });
    } catch (err) {
      console.error("Failed to send file offer:", err);
      stopFileTransfer(transferId, { status: "failed", error: "Could not send file offer" });
    }
  }

  async function acceptFile(transferId) {
    const transfer = incomingFilesRef.current.get(transferId);
    if (trustRef.current !== "verified" || statusRef.current !== "secure" || !transfer || transfer.choosingDestination || transfer.accepted) return;

    transfer.choosingDestination = true;
    updateTransfer(transferId, { status: "choosing destination" });
    let writable = null;

    if (typeof window.showSaveFilePicker === "function") {
      try {
        const ext = transfer.name?.includes(".") ? transfer.name.split(".").pop() : "bin";
        const mimeType = transfer.type && transfer.type.includes("/") ? transfer.type : "application/octet-stream";
        const handle = await window.showSaveFilePicker({
          suggestedName: (transfer.name || "download").replace(/[\\/:*?"<>|]/g, "_"),
          types: [{
            description: "Transferred file",
            accept: { [mimeType]: [`.${ext}`] }
          }],
        });
        if (incomingFilesRef.current.get(transferId) !== transfer) return;
        writable = await handle.createWritable();
      } catch (err) {
        if (err?.name === "AbortError") {
          if (incomingFilesRef.current.get(transferId) === transfer) {
            transfer.choosingDestination = false;
            updateTransfer(transferId, { status: "offered" });
          }
          return;
        }
        console.warn("showSaveFilePicker error, falling back to in-memory download:", err);
      }
    }

    if (incomingFilesRef.current.get(transferId) !== transfer) {
      releaseFile({ writable });
      return;
    }
    transfer.choosingDestination = false;
    transfer.writable = writable;
    transfer.chunks = [];
    transfer.accepted = true;
    armFileTimeout(transfer, () => {
      stopFileTransfer(transferId, { status: "failed", error: "Connection timed out" });
    });
    updateTransfer(transferId, { status: "accepted" });
    try {
      await sendSecureEnvelope({ kind: "file_accept", transferId, window: FILE_WINDOW });
    } catch (err) {
      console.error("Failed to send file acceptance:", err);
      stopFileTransfer(transferId, { status: "failed", error: "Could not send acceptance" });
    }
  }

  async function cancelFile(transferId) {
    if (!stopFileTransfer(transferId, { status: "cancelled" })) return;
    try {
      await sendSecureEnvelope({ kind: "file_cancel", transferId });
    } catch (err) {
      console.warn("Could not notify peer of file cancellation:", err);
    }
  }

  /* ===== SEND ENCRYPTED MESSAGE ===== */
  async function send() {
    if (!input || status !== "secure" || !sessionRef.current.ratchet) return;
    const envelope = { kind: "chat", text: input };
    if (input.length > MAX_MESSAGE_LENGTH ||
        new TextEncoder().encode(JSON.stringify(envelope)).byteLength > MAX_RATCHET_PLAINTEXT_BYTES) {
      alert("Message exceeds max allowed length");
      return;
    }

    try {
      await sendSecureEnvelope(envelope);
      setMessages((m) => [...m.slice(1 - MAX_MESSAGES), { from: "me", text: input }]);
      setInput("");
    } catch (err) {
      console.error("Failed to encrypt ratchet message:", err);
    }
  }

  /* ===== DISCONNECT ===== */
  function disconnect() {
    try {
      connRef.current?.send({ type: "disconnect" });
    } catch (err) {
      console.warn("Disconnect signal failed:", err);
    }
    cleanupAndReset(connRef.current, "Local user disconnect");
  }

  /* ===== ALLIES & INVITES HANDLERS ===== */
  const handleAddFriend = useCallback((friendData) => {
    const saved = saveFriend(user?.userId, friendData);
    if (saved) {
      setFriends(getFriends(user?.userId));
      return saved;
    }
    return null;
  }, [user?.userId]);

  const handleRemoveFriend = useCallback((friendId) => {
    const next = revokePeerPin(loadTrustedStore(), friendId);
    if (!saveTrustedStore(next)) {
      alert("Could not revoke saved verification. The contact was not removed.");
      return;
    }
    trustedRef.current = next;
    if (connRef.current?.peer === friendId) cleanupAndReset(connRef.current, "Contact verification revoked");
    const updated = removeFriend(user?.userId, friendId);
    setFriends(updated);
  }, [user?.userId, cleanupAndReset]);

  const handleAcceptInvite = useCallback((inviteFriend) => {
    if (!myIdRef.current || inviteFriend.id === myIdRef.current) {
      alert("Cannot add this invite. Wait for your connection ID or use a contact’s invite.");
      return;
    }
    handleAddFriend(inviteFriend);
    setInboundInvite(null);
  }, [handleAddFriend]);

  const handleDismissInvite = useCallback(() => {
    setInboundInvite(null);
  }, []);

  const myInvite = myId ? generateInvitePayload(myId) : null;

  /* ===== RENDER UI ===== */
  return (
    <AlfaRomeoUI
      myId={myId}
      peerId={peerId}
      status={status}
      trust={trust}
      fingerprint={trust === "verified" ? fingerprintStr : ""}
      localFingerprint={rawMyFingerprint}
      ratchetEpoch={ratchetEpoch}
      messages={messages}
      input={input}
      setInput={setInput}
      connect={connect}
      send={send}
      trustIdentity={trustIdentity}
      disconnect={disconnect}
      selectFile={selectFile}
      fileTransfers={fileTransfers}
      acceptFile={acceptFile}
      cancelFile={cancelFile}
      user={user}
      onRename={onRename}
      peerNotice={peerNotice}
      connectionRequest={connectionRequest}
      onRespond={(request, accept) => peerRef.current?.respond(request, accept)}
      friends={friends}
      onAddFriend={handleAddFriend}
      onRemoveFriend={handleRemoveFriend}
      myInvite={myInvite}
      inboundInvite={inboundInvite}
      onAcceptInvite={handleAcceptInvite}
      onDismissInvite={handleDismissInvite}
    />
  );
}
