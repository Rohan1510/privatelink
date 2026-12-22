import React, { useCallback, useEffect, useRef, useState } from "react";
import { Peer } from "peerjs";
import { loadOrCreateIdentity } from "./identity";
import { generateDHKeyPair, computeDHSecret, DoubleRatchetSession } from "./ratchet";
import { loadTrustedStore, saveTrustedStore, peerTrustState, verifyPeerFingerprint, revokePeerPin } from "./trustStore";
import { PEER_CONFIG } from "./peerConfig";
import {
  MAX_FILE_SIZE_BYTES,
  FILE_CHUNK_SIZE,
  bytesToB64,
  b64ToBytes,
  makeTransferId,
  fileAAD,
  encryptFileChunk,
  decryptFileChunk,
  waitForWritableBuffer,
} from "./fileTransfer";
import AlfaRomeoUI from "./AlfaRomeoUI";
import {
  getDeterministicPeerId,
  getFriends,
  saveFriend,
  removeFriend,
  generateInvitePayload,
  parseInvitePayload,
} from "./friendsStore";

/* ========================================================================= */
/* === UTILITIES & SECURITY LIMITS ========================================= */
/* ========================================================================= */

const MAX_PACKET_SIZE_BYTES = 64 * 1024; // 64 KB
const HANDSHAKE_MAX_AGE_MS = 60_000;      // 60 seconds
const MAX_NONCES = 1000;
const MAX_MESSAGE_LENGTH = 8192;          // 8 KB text per message
const MAX_UNVERIFIED_PACKETS = 32;

// Timestamped sliding window nonce eviction map
const seenHandshakeNonces = new Map();

function evictOldNonces() {
  const now = Date.now();
  for (const [nonce, ts] of seenHandshakeNonces.entries()) {
    if (now - ts > HANDSHAKE_MAX_AGE_MS) {
      seenHandshakeNonces.delete(nonce);
    }
  }
  if (seenHandshakeNonces.size > MAX_NONCES) {
    const oldestKey = seenHandshakeNonces.keys().next().value;
    if (oldestKey) seenHandshakeNonces.delete(oldestKey);
  }
}

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function isValidBase64String(str, minLen = 1, maxLen = 8192) {
  if (typeof str !== "string" || str.length < minLen || str.length > maxLen) return false;
  try {
    return btoa(atob(str)) === str;
  } catch {
    return false;
  }
}

const isBufferSource = (val) => Boolean(val && (val instanceof ArrayBuffer || ArrayBuffer.isView(val)));

function normalizeBufferSource(val) {
  if (val instanceof ArrayBuffer) return val;
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  return val;
}

function releaseIncomingFile(transfer) {
  if (!transfer) return;
  clearTimeout(transfer.connectTimeout);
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

function handshakePayload(pkt) {
  return new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      from: pkt.from,
      to: pkt.to,
      sessionPub: pkt.sessionPub,
      nonce: pkt.nonce,
      replyTo: pkt.replyTo || "",
      timestamp: pkt.timestamp,
    })
  );
}

/* ========================================================================= */
/* === MAIN COMPONENT ====================================================== */
/* ========================================================================= */

export default function SecureChat({ user, onRename } = {}) {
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
  const [peerNotice, setPeerNotice] = useState("");

  const myIdRef = useRef("");
  const idFallbackRef = useRef(false);
  const peerRef = useRef(null);
  const connRef = useRef(null);
  const pendingConnRef = useRef(null);
  const identityRef = useRef(null);
  const sessionRef = useRef({});
  const trustedRef = useRef(loadTrustedStore());
  const queuedPacketsRef = useRef([]);
  const failedDecryptionsRef = useRef(0);
  const trustRef = useRef("unverified");
  const statusRef = useRef("disconnected");
  const outgoingFilesRef = useRef(new Map());
  const incomingFilesRef = useRef(new Map());
  const fileConnectionsRef = useRef(new Map());
  const [fileTransfers, setFileTransfers] = useState([]);

  const updateTransfer = useCallback((transferId, patch) => {
    setFileTransfers((current) => current.map((transfer) => (
      transfer.transferId === transferId ? { ...transfer, ...patch } : transfer
    )));
  }, []);

  const stopFileTransfer = useCallback((transferId, patch) => {
    const incoming = incomingFilesRef.current.get(transferId);
    const outgoing = outgoingFilesRef.current.delete(transferId);
    if (!incoming && !outgoing) return false;

    incomingFilesRef.current.delete(transferId);
    releaseIncomingFile(incoming);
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

    if (sessionRef.current?.ratchet) {
      try {
        sessionRef.current.ratchet.destroy();
      } catch (err) {
        console.warn("Ratchet destroy warning:", err);
      }
    }

    const closingConn = connRef.current;
    connRef.current = null;
    sessionRef.current = {};
    try {
      closingConn?.close();
    } catch (err) {
      console.warn("Connection close warning:", err);
    }

    queuedPacketsRef.current = [];
    failedDecryptionsRef.current = 0;
    outgoingFilesRef.current.clear();
    incomingFilesRef.current.forEach(releaseIncomingFile);
    incomingFilesRef.current.clear();
    for (const fileConn of fileConnectionsRef.current.values()) fileConn.close();
    fileConnectionsRef.current.clear();
    setFileTransfers([]);

    setMessages([]);
    setInput("");
    setStatus("disconnected");
    statusRef.current = "disconnected";
    setFingerprintStr("");
    setTrust("unverified");
    trustRef.current = "unverified";
    setRatchetEpoch(0);
  }, []);

  /* ===== SEND HANDSHAKE ===== */
  const sendHandshake = useCallback(async (conn, state, replyTo = "") => {
    const identity = identityRef.current;
    const session = state.session;
    const isActive = () => connRef.current === conn && sessionRef.current === state;
    if (!isActive() || !identity || !session) throw new Error("Handshake unavailable");

    const sessionPubRaw = await crypto.subtle.exportKey(
      "raw",
      session.publicKey
    );

    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const nonceB64 = b64(nonce);
    const timestamp = Date.now();
    const currentMyId = myIdRef.current || peerRef.current?.id;

    const unsignedPacket = {
      v: 1,
      from: currentMyId,
      to: conn.peer,
      sessionPub: b64(sessionPubRaw),
      nonce: nonceB64,
      replyTo,
      timestamp,
    };

    const sig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      identity.privateKey,
      handshakePayload(unsignedPacket)
    );

    if (!isActive()) throw new Error("Handshake session changed");
    if (!replyTo) state.localNonce = nonceB64;

    conn.send({
      type: "handshake",
      ...unsignedPacket,
      identityPub: b64(identity.publicKeyRaw),
      sig: b64(sig),
    });
  }, []);

  /* ===== PROCESS INBOUND RATCHET PACKET ===== */
  async function sendSecureEnvelope(envelope) {
    const session = sessionRef.current;
    const conn = connRef.current;
    if (trustRef.current !== "verified" || statusRef.current !== "secure" || !session.ratchet || !conn?.open) {
      throw new Error("Secure connection is not available");
    }
    const assertConnected = () => {
      if (sessionRef.current !== session || connRef.current !== conn || !conn.open || trustRef.current !== "verified" || statusRef.current !== "secure") {
        throw new Error("Secure connection is not available");
      }
    };
    // File offers, acceptances, and cancellations share the chat packet order.
    const sendPacket = (session.packetQueue ?? Promise.resolve()).then(async () => {
      assertConnected();
      const pkt = await session.ratchet.encrypt(JSON.stringify(envelope));
      assertConnected();
      conn.send(pkt);
      setRatchetEpoch(session.ratchet.ratchetCount);
    });
    session.packetQueue = sendPacket.catch(() => {});
    await sendPacket;
  }

  const startOutboundFileTransfer = useCallback((transferId) => {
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
    } catch (err) {
      console.error("File connection failed:", err);
    }
    const fail = (error) => stopFileTransfer(transferId, { status: "failed", error });
    if (!fileConn) {
      fail("File connection failed");
      return;
    }
    fileConnectionsRef.current.set(transferId, fileConn);

    const connectTimeout = setTimeout(() => {
      if (!fileConn.open) fail("Connection timed out");
    }, 30000);

    fileConn.on("error", (err) => {
      clearTimeout(connectTimeout);
      console.error("File connection error:", err);
      fail("File connection failed");
    });

    fileConn.on("close", () => {
      clearTimeout(connectTimeout);
      fileConnectionsRef.current.delete(transferId);
      fail("Transfer interrupted");
    });

    fileConn.on("open", async () => {
      clearTimeout(connectTimeout);
      try {
        fileConn.send({ type: "file_auth", transferId, token: transfer.token });
        fileConn.send({ type: "file_start", transferId, totalChunks: transfer.totalChunks, size: transfer.file.size });
        updateTransfer(transferId, { status: "sending" });
        for (let index = 0; index < transfer.totalChunks; index++) {
          await waitForWritableBuffer(fileConn.dataChannel);
          const start = index * FILE_CHUNK_SIZE;
          const plaintext = await transfer.file.slice(start, Math.min(start + FILE_CHUNK_SIZE, transfer.file.size)).arrayBuffer();
          const { iv, ciphertext } = await encryptFileChunk(transfer.key, plaintext, fileAAD(transferId, index, transfer.totalChunks));
          if (outgoingFilesRef.current.get(transferId) !== transfer) return;
          fileConn.send({ type: "file_chunk", transferId, index, iv, ciphertext });
          if (!fileConn.open) return;
          updateTransfer(transferId, { progress: Math.round(((index + 1) / transfer.totalChunks) * 100) });
        }
        await waitForWritableBuffer(fileConn.dataChannel);
        if (outgoingFilesRef.current.get(transferId) !== transfer) return;
        fileConn.send({ type: "file_end", transferId });
        if (!fileConn.open) return;
        outgoingFilesRef.current.delete(transferId);
        updateTransfer(transferId, { status: "sent", progress: 100 });
      } catch (err) {
        console.error("File transfer failed:", err);
        fail("Transfer interrupted");
      }
    });
  }, [stopFileTransfer, updateTransfer]);

  const handleFileConnection = useCallback((fileConn) => {
    const transferId = fileConn.label.slice("file:".length);
    const transfer = incomingFilesRef.current.get(transferId);
    if (trustRef.current !== "verified" || statusRef.current !== "secure" || !transfer?.accepted || fileConn.peer !== connRef.current?.peer || fileConnectionsRef.current.has(transferId)) {
      fileConn.close();
      return;
    }
    fileConnectionsRef.current.set(transferId, fileConn);
    fileConn.on("open", () => clearTimeout(transfer.connectTimeout));
    const isActive = () => incomingFilesRef.current.get(transferId) === transfer;
    const fail = (error) => {
      if (isActive()) stopFileTransfer(transferId, { status: "failed", error });
    };
    fileConn.on("close", () => {
      // Process packets already queued before deciding whether the file is incomplete.
      void transfer.writeQueue.then(() => fail("Transfer interrupted"));
    });
    fileConn.on("error", () => fail("File connection failed"));
    fileConn.on("data", (packet) => {
      transfer.writeQueue = transfer.writeQueue.then(async () => {
        if (!isActive()) return;
        if (!packet || typeof packet !== "object" || packet.transferId !== transferId) throw new Error("Invalid file packet");
        if (packet.type === "file_auth") {
          if (packet.token !== transfer.token) throw new Error("File authentication failed");
          transfer.authenticated = true;
          return;
        }
        if (!transfer.authenticated) throw new Error("Unauthenticated file channel");
        if (packet.type === "file_start") {
          if (packet.totalChunks !== transfer.totalChunks || packet.size !== transfer.size) throw new Error("File metadata mismatch");
          updateTransfer(transferId, { status: "receiving" });
          return;
        }
        if (packet.type === "file_chunk") {
          if (
            packet.index !== transfer.nextIndex ||
            !isBufferSource(packet.iv) ||
            !isBufferSource(packet.ciphertext)
          ) {
            throw new Error("Invalid file chunk");
          }
          const plaintext = await decryptFileChunk(
            transfer.key,
            normalizeBufferSource(packet.iv),
            normalizeBufferSource(packet.ciphertext),
            fileAAD(transferId, packet.index, transfer.totalChunks)
          );
          if (!isActive()) return;
          if (transfer.receivedBytes + plaintext.byteLength > transfer.size) throw new Error("File size limit exceeded");
          
          if (transfer.writable) {
            await transfer.writable.write(plaintext);
          } else {
            if (!transfer.chunks) transfer.chunks = [];
            transfer.chunks.push(plaintext);
          }

          if (!isActive()) return;
          transfer.nextIndex++;
          transfer.receivedBytes += plaintext.byteLength;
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
            const a = document.createElement("a");
            a.href = downloadUrl;
            a.download = transfer.name || "download";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(downloadUrl), 60_000);
            transfer.chunks = [];
          }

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
  }, [stopFileTransfer, updateTransfer]);

  const handleInboundEnvelope = useCallback((envelope) => {
    if (envelope?.kind === "chat" && typeof envelope.text === "string" && envelope.text.length <= MAX_MESSAGE_LENGTH) {
      setMessages((m) => [...m, { from: "peer", text: envelope.text }]);
      return;
    }
    if (envelope?.kind === "file_offer") {
      if (
        typeof envelope.transferId !== "string" || typeof envelope.name !== "string" ||
        !Number.isSafeInteger(envelope.size) || envelope.size < 1 || envelope.size > MAX_FILE_SIZE_BYTES ||
        !Number.isSafeInteger(envelope.totalChunks) || envelope.totalChunks < 1 ||
        typeof envelope.key !== "string" || typeof envelope.token !== "string"
      ) return;
      if (envelope.totalChunks !== Math.ceil(envelope.size / FILE_CHUNK_SIZE)) return;
      if (incomingFilesRef.current.has(envelope.transferId) || outgoingFilesRef.current.has(envelope.transferId)) return;
      let key;
      try {
        key = b64ToBytes(envelope.key);
      } catch {
        return;
      }
      if (key.byteLength !== 32 || envelope.token.length > 128) return;
      const transfer = {
        ...envelope,
        key,
        nextIndex: 0,
        receivedBytes: 0,
        authenticated: false,
        writeQueue: Promise.resolve(),
      };
      incomingFilesRef.current.set(envelope.transferId, transfer);
      setFileTransfers((current) => [...current, {
        transferId: envelope.transferId, name: envelope.name, size: envelope.size,
        progress: 0, status: "offered", direction: "incoming",
      }]);
      return;
    }
    if (envelope?.kind === "file_accept" && typeof envelope.transferId === "string") {
      startOutboundFileTransfer(envelope.transferId);
    }
    if (envelope?.kind === "file_cancel" && typeof envelope.transferId === "string") {
      stopFileTransfer(envelope.transferId, { status: "cancelled", error: undefined });
    }
  }, [startOutboundFileTransfer, stopFileTransfer]);

  const processInboundRatchetPacket = useCallback((pkt) => {
    const session = sessionRef.current;
    const readPacket = (session.packetQueue ?? Promise.resolve()).then(async () => {
      if (sessionRef.current !== session || trustRef.current !== "verified" || statusRef.current !== "secure") return;
      try {
        const text = await session.ratchet.decrypt(pkt);
        if (sessionRef.current !== session) return;
        if (typeof text === "string" && text.length <= MAX_MESSAGE_LENGTH * 2) {
          setRatchetEpoch(session.ratchet.ratchetCount);
          try {
            handleInboundEnvelope(JSON.parse(text));
          } catch {
            // Backward-compatible rendering for messages created before typed envelopes.
            setMessages((m) => [...m, { from: "peer", text }]);
          }
        }
      } catch (err) {
        if (sessionRef.current !== session) return;
        console.error("Failed to decrypt ratchet message:", err);
        failedDecryptionsRef.current++;
        if (failedDecryptionsRef.current > 10) {
          cleanupAndReset(connRef.current, "Too many decryption failures");
        }
      }
    });
    session.packetQueue = readPacket;
    return readPacket;
  }, [cleanupAndReset, handleInboundEnvelope]);

  /* ===== CONNECTION & HANDSHAKE MANAGEMENT ===== */
  const setupConn = useCallback(async (conn, initiator) => {
    if (connRef.current && connRef.current !== conn) {
      cleanupAndReset(connRef.current, "Replacing connection");
    }

    connRef.current = conn;
    setPeerId(conn.peer);
    setStatus("handshaking");
    statusRef.current = "handshaking";
    setTrust("unverified");
    trustRef.current = "unverified";
    queuedPacketsRef.current = [];
    failedDecryptionsRef.current = 0;

    const state = { session: null, localNonce: null, handshakeAccepted: false, handshakeInProgress: false, trustReady: false };
    sessionRef.current = state;
    const isActive = () => connRef.current === conn && sessionRef.current === state;
    const ready = generateDHKeyPair().then((session) => { state.session = session; return session; });
    conn.on("close", () => { if (isActive()) cleanupAndReset(conn, "Connection closed"); });
    conn.on("error", () => { if (isActive()) cleanupAndReset(conn, "Connection error"); });

    conn.on("data", async (pkt) => {
      if (!isActive()) return;
      try {
        if (!pkt || typeof pkt !== "object" || Array.isArray(pkt)) {
          return;
        }

        const pktSize = new TextEncoder().encode(JSON.stringify(pkt)).length;
        if (pktSize > MAX_PACKET_SIZE_BYTES) {
          console.error("Packet size exceeds limit");
          cleanupAndReset(conn, "Packet size limit exceeded");
          return;
        }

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

          if (
            pkt.v !== 1 ||
            pkt.from !== conn.peer ||
            !currentMyId ||
            pkt.to !== currentMyId ||
            !isValidBase64String(pkt.nonce, 1, 256) ||
            !isValidBase64String(pkt.sessionPub, 1, 1024) ||
            !isValidBase64String(pkt.identityPub, 1, 1024) ||
            !isValidBase64String(pkt.sig, 1, 1024) ||
            !Number.isSafeInteger(pkt.timestamp) ||
            Math.abs(Date.now() - pkt.timestamp) > HANDSHAKE_MAX_AGE_MS ||
            seenHandshakeNonces.has(pkt.nonce) ||
            (initiator && pkt.replyTo !== state.localNonce) ||
            (!initiator && pkt.replyTo)
          ) {
            alert("Handshake rejected (invalid signature, expired timestamp, or target mismatch)");
            cleanupAndReset(conn, "Rejected invalid handshake");
            return;
          }

          let peerIdentityPubRaw, peerSessionPubRaw, peerIdentityPub, peerSessionPub;

          try {
            peerIdentityPubRaw = unb64(pkt.identityPub);
            peerSessionPubRaw = unb64(pkt.sessionPub);

            peerIdentityPub = await crypto.subtle.importKey(
              "raw",
              peerIdentityPubRaw,
              { name: "ECDSA", namedCurve: "P-256" },
              true,
              ["verify"]
            );

            peerSessionPub = await crypto.subtle.importKey(
              "raw",
              peerSessionPubRaw,
              { name: "ECDH", namedCurve: "P-256" },
              true,
              []
            );
          } catch (err) {
            if (isActive()) {
              console.error("Failed to import key from handshake packet:", err);
              cleanupAndReset(conn, "Invalid key format in handshake");
            }
            return;
          }

          const valid = await crypto.subtle.verify(
            { name: "ECDSA", hash: "SHA-256" },
            peerIdentityPub,
            unb64(pkt.sig),
            handshakePayload(pkt)
          );

          if (!isActive()) return;
          if (!valid || seenHandshakeNonces.has(pkt.nonce)) {
            alert("🚨 Identity signature verification failed");
            cleanupAndReset(conn, "Invalid identity signature");
            return;
          }

          seenHandshakeNonces.set(pkt.nonce, Date.now());

          const sharedSecretBits = await computeDHSecret(
            session.privateKey,
            peerSessionPub
          );

          const ratchet = new DoubleRatchetSession();
          await ratchet.init(
            initiator,
            sharedSecretBits,
            session,
            peerSessionPub,
            pkt.sessionPub
          );
          if (!isActive()) { ratchet.destroy(); return; }
          const myFP = await fingerprint(identityRef.current.publicKeyRaw);
          const theirFP = await fingerprint(peerIdentityPubRaw);
          if (!isActive()) { ratchet.destroy(); return; }
          state.ratchet = ratchet;
          state.handshakeAccepted = true;
          setRatchetEpoch(ratchet.ratchetCount);

          state.peerFingerprint = theirFP;
          setFingerprintStr(`${myFP} ↔ ${theirFP}`);

          // An invite is only a claimed contact. Only a separately verified
          // fingerprint pin can authenticate a connection.
          if (!initiator) await sendHandshake(conn, state, pkt.nonce);
          if (!isActive()) return;
          state.trustReady = true;
          trustedRef.current = loadTrustedStore();
          const decision = peerTrustState(trustedRef.current, conn.peer, theirFP);
          trustRef.current = decision;
          statusRef.current = decision === "verified" ? "secure" : "verification_required";
          setTrust(decision);
          setStatus(statusRef.current);
          if (decision === "verified") {
            const queued = queuedPacketsRef.current.splice(0);
            await Promise.all(queued.map(processInboundRatchetPacket));
          }
        }

        if (pkt.type === "ratchet_msg" || pkt.type === "msg") {
          if (!state.ratchet || !state.handshakeAccepted) return;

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
      if (isActive() && initiator) await sendHandshake(conn, state);
    } catch {
      if (isActive()) cleanupAndReset(conn, "Could not initialize handshake");
    }
  }, [cleanupAndReset, processInboundRatchetPacket, sendHandshake]);

  /* ===== INITIALIZATION ===== */
  useEffect(() => {
    setFriends(getFriends(user?.userId));
  }, [user?.userId]);

  // Check for deep-link invite in URL hash
  useEffect(() => {
    if (typeof window === "undefined") return;
    const hash = window.location.hash;
    if (hash && hash.includes("invite=")) {
      const parsed = parseInvitePayload(hash);
      if (parsed) {
        setInboundInvite(parsed);
      }
    }
  }, []);

  useEffect(() => {
    let peerInst = null;
    idFallbackRef.current = false;
    (async () => {
      try {
        identityRef.current = await loadOrCreateIdentity();
        const myFP = await fingerprint(identityRef.current.publicKeyRaw);
        setRawMyFingerprint(myFP);
      } catch (err) {
        console.error("Identity load error:", err);
      }

      function initPeer(configToUse, idOverride) {
        try {
          const deterministicId = idOverride || getDeterministicPeerId(user?.userId);
          const peer = deterministicId
            ? (configToUse ? new Peer(deterministicId, configToUse) : new Peer(deterministicId))
            : (configToUse ? new Peer(configToUse) : new Peer());

          peer.on("open", (id) => {
            setMyId(id);
            myIdRef.current = id;
          });

          peer.on("error", (err) => {
            console.error("PeerJS network error:", err);
            if (err?.type === "unavailable-id") {
              // The signaling server rejects a second concurrent holder of the
              // same ID, which happens whenever this device already has the app
              // open in another tab (same local identity => same derived ID).
              // Fall back to a per-tab ID so this tab still gets a usable
              // endpoint instead of being stuck with no Secure ID at all.
              if (!myIdRef.current && !idFallbackRef.current) {
                idFallbackRef.current = true;
                const base = getDeterministicPeerId(user?.userId) || "pl";
                const suffix = Math.random().toString(16).slice(2, 8);
                console.warn("Stable Peer ID already in use; falling back to a per-tab ID.");
                setPeerNotice(
                  "This device already has PrivateLink open in another tab, so this tab is using a temporary Secure ID. Share the ID shown below for this session."
                );
                try {
                  peer.destroy();
                } catch (destroyErr) {
                  console.warn("Peer cleanup before fallback failed:", destroyErr);
                }
                initPeer(configToUse, `${base}-${suffix}`);
              }
            } else if (err?.type === "peer-unavailable") {
              // PeerJS reports an unknown/offline target on the Peer object,
              // not on the DataConnection, so connect() never hears about it.
              if (statusRef.current === "connecting") {
                setStatus("disconnected");
                statusRef.current = "disconnected";
                alert("❌ That Secure ID is not online. Ask your friend to open PrivateLink and check the ID they shared.");
              }
            } else if (!myIdRef.current && configToUse) {
              console.warn("Retrying PeerJS initialization with default options...");
              initPeer(undefined);
            }
          });

          peer.on("connection", (c) => {
            if (c.label?.startsWith("file:")) {
              handleFileConnection(c);
              return;
            }
            if (connRef.current && connRef.current.open && connRef.current.peer !== c.peer) {
              console.warn("Rejecting concurrent connection from:", c.peer);
              c.close();
              return;
            }
            setupConn(c, false);
          });

          peerRef.current = peer;
          peerInst = peer;
        } catch (err) {
          console.error("Peer initialization error:", err);
          if (!myIdRef.current && configToUse) {
            initPeer(undefined);
          }
        }
      }

      initPeer(PEER_CONFIG);
    })();

    return () => {
      try {
        peerInst?.destroy();
      } catch (err) {
        console.warn("Peer cleanup error:", err);
      }
    };
  }, [user?.userId, setupConn, handleFileConnection]);



  /* ===== INITIATE OUTBOUND CONNECTION ===== */
  function connect(targetId) {
    // Callers like the Allies list pass the ID directly because the peerId
    // state set just before this call has not updated yet (stale closure).
    const target = (typeof targetId === "string" ? targetId : peerId || "").trim();
    if (!target) return;

    if (target === myIdRef.current) {
      alert("❌ You cannot connect to your own Secure ID.");
      return;
    }

    const peer = peerRef.current;
    if (!peer || peer.destroyed || !myIdRef.current) {
      alert("⏳ Your Secure ID is still initializing. Try again in a moment.");
      return;
    }
    if (peer.disconnected) {
      // Lost the signaling server (sleep, network change): re-register first.
      try {
        peer.reconnect();
      } catch (err) {
        console.warn("Peer reconnect failed:", err);
      }
    }

    setPeerId(target);
    setStatus("connecting");
    statusRef.current = "connecting";

    const conn = peer.connect(target, { reliable: true });
    pendingConnRef.current = conn;

    const failConnect = (message) => {
      clearTimeout(connectTimeout);
      if (connRef.current === conn || pendingConnRef.current !== conn) return;
      pendingConnRef.current = null;
      try {
        conn.close();
      } catch {
        // ignore
      }
      if (statusRef.current === "connecting") {
        setStatus("disconnected");
        statusRef.current = "disconnected";
        alert(message);
      }
    };
    const connectTimeout = setTimeout(
      () => failConnect("❌ Connection timed out. Make sure your friend has PrivateLink open and the ID is correct."),
      20000
    );

    conn.on("open", () => {
      clearTimeout(connectTimeout);
      setupConn(conn, true);
    });
    conn.on("error", (err) => {
      console.error("Peer connect error:", err);
      failConnect("❌ Failed to connect to peer");
    });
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
      alert("Files must be between 1 byte and 250 MB.");
      return;
    }
    const transferId = makeTransferId();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const token = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const totalChunks = Math.ceil(file.size / FILE_CHUNK_SIZE);
    outgoingFilesRef.current.set(transferId, { transferId, file, key, token, totalChunks, started: false });
    setFileTransfers((current) => [...current, {
      transferId, name: file.name || "download", size: file.size, progress: 0, status: "waiting for acceptance", direction: "outgoing",
    }]);
    try {
      await sendSecureEnvelope({
        kind: "file_offer", transferId, name: file.name || "download", type: file.type || "application/octet-stream",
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
      releaseIncomingFile({ writable });
      return;
    }
    transfer.choosingDestination = false;
    transfer.writable = writable;
    transfer.chunks = [];
    transfer.accepted = true;
    transfer.connectTimeout = setTimeout(() => {
      stopFileTransfer(transferId, { status: "failed", error: "Connection timed out" });
    }, 30_000);
    updateTransfer(transferId, { status: "accepted" });
    try {
      await sendSecureEnvelope({ kind: "file_accept", transferId });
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
    if (input.length > MAX_MESSAGE_LENGTH) {
      alert("Message exceeds max allowed length");
      return;
    }

    try {
      await sendSecureEnvelope({ kind: "chat", text: input });
      setMessages((m) => [...m, { from: "me", text: input }]);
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
    handleAddFriend(inviteFriend);
    setInboundInvite(null);
    if (typeof window !== "undefined" && window.location.hash.includes("invite=")) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [handleAddFriend]);

  const handleDismissInvite = useCallback(() => {
    setInboundInvite(null);
    if (typeof window !== "undefined" && window.location.hash.includes("invite=")) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  const myInvite = (user && rawMyFingerprint)
    ? generateInvitePayload(user, rawMyFingerprint)
    : null;

  /* ===== RENDER UI ===== */
  return (
    <AlfaRomeoUI
      myId={myId}
      peerId={peerId}
      setPeerId={setPeerId}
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
