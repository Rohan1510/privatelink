import * as PeerJS from "peerjs";
import { createRelayConfig, loadRelay } from "./peerConfig.js";
import { TURN_REFRESH_MARGIN_MS } from "./relayPolicy.js";
import { LimitedConnection, createRateLimit } from "./peerTransport.js";
import { validTransferId } from "./fileTransfer.js";

const Peer = PeerJS.Peer ?? PeerJS.default.Peer;
const REQUEST_MS = 30_000;
const COOLDOWN_MS = 60_000;
const MAX_CANDIDATES = 32;
const CONNECTION_ID = /^dc_[a-zA-Z0-9_-]{1,64}$/;

export function validPeerAddress(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(id);
}

function description(sdp, type) {
  if (sdp?.type !== type || typeof sdp.sdp !== "string" || sdp.sdp.length > 16_384) return null;
  const sections = sdp.sdp.match(/^m=.*$/gm);
  if (sections?.length !== 1 || !sections[0].startsWith("m=application ")) return null;
  return { type, sdp: sdp.sdp };
}

function cleanCandidate(value) {
  if (!value || typeof value.candidate !== "string" || value.candidate.length > 2048) return null;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value;
  if (sdpMid != null && (typeof sdpMid !== "string" || sdpMid.length > 64)) return null;
  if (sdpMLineIndex != null && sdpMLineIndex !== 0) return null;
  if (usernameFragment != null && (typeof usernameFragment !== "string" || usernameFragment.length > 256)) return null;
  return { candidate, sdpMid, sdpMLineIndex, usernameFragment };
}

// PeerJS 1.5.5 starts WebRTC before emitting "connection". Gate its signaling
// dispatch here so an unapproved offer cannot start ICE or enter its lost-message cache.
export class SignalingPeer extends Peer {
  pending = null;
  cooldowns = new Map();
  negotiations = new WeakMap();
  allowChat = createRateLimit(4, 0.1);
  allowFile = createRateLimit(8, 1);
  allowDial = createRateLimit(4, 0.2);

  relayController = new AbortController();

  constructor(id, { relay, available, fileAccepted, showRequest }) {
    super(id, {
      secure: true,
      debug: 0,
      config: createRelayConfig(relay),
      token: crypto.randomUUID(),
      referrerPolicy: "no-referrer",
      serializers: { binary: LimitedConnection, default: LimitedConnection },
    });
    this.available = available;
    this.fileAccepted = fileAccepted;
    this.showRequest = showRequest;
    this.scheduleRefresh(relay.expiresAt);
    this.on("disconnected", () => this.clearRequest());
    this.on("close", () => {
      clearTimeout(this.refreshTimer);
      this.relayController.abort();
      this.clearRequest();
      for (const timer of this.cooldowns.values()) clearTimeout(timer);
      this.cooldowns.clear();
    });
  }

  scheduleRefresh(expiresAt) {
    this.relayExpiresAt = expiresAt;
    this.refreshTimer = setTimeout(() => this.refreshRelay(), expiresAt - Date.now() - TURN_REFRESH_MARGIN_MS);
  }

  async refreshRelay() {
    try {
      const relay = await loadRelay(this.relayController.signal);
      if (this.destroyed) return;
      const config = createRelayConfig(relay);
      // PeerJS reads options.config for each new chat or file connection.
      this.options.config = config;
      for (const connections of this._connections.values()) {
        for (const { peerConnection: pc } of connections) {
          if (pc && pc.signalingState !== "closed") pc.setConfiguration(config);
        }
      }
      this.scheduleRefresh(relay.expiresAt);
    } catch {
      if (this.destroyed) return;
      const remaining = this.relayExpiresAt - Date.now();
      if (remaining > 0) {
        this.refreshTimer = setTimeout(() => this.refreshRelay(), Math.min(30_000, remaining));
      } else {
        this.emit("relay-expired");
        this.destroy();
      }
    }
  }

  connect(id, options) {
    if (Date.now() >= this.relayExpiresAt) return null;
    return super.connect(id, options);
  }

  clearRequest() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending = null;
    this.showRequest(null);
  }

  respond(request, accept) {
    const pending = this.pending;
    if (!pending || pending.request !== request) return;
    this.clearRequest();
    if (!accept || !this.open || Date.now() >= pending.expires || !this.available()) return;
    clearTimeout(this.cooldowns.get(request.peerId));
    this.cooldowns.delete(request.peerId);
    this.startOffer(pending.offer);
    for (const candidate of pending.candidates) this._handleMessage(candidate);
  }

  startOffer(offer) {
    if (Date.now() >= this.relayExpiresAt) return;
    super._handleMessage(offer);
    // The negotiator has copied this into RTCSessionDescription. PeerJS also
    // keeps the original payload on the connection for its entire lifetime.
    delete offer.payload.sdp;
  }

  offer(src, payload) {
    const { connectionId, label, reliable, serialization } = payload;
    if (serialization !== "binary" || reliable !== true || typeof label !== "string" ||
        label.length > 128 || this.getConnection(src, connectionId)) return;
    const file = label.startsWith("file:");
    if (file) {
      const transferId = label.slice(5);
      if (!validTransferId(transferId) || !this.fileAccepted(src, transferId) || !this.allowFile()) return;
    } else if (label !== connectionId || !this.available() || this.pending ||
        this.cooldowns.has(src) || !this.allowChat()) return;

    const sdp = description(payload.sdp, "offer");
    if (!sdp) return;
    const offer = {
      type: "OFFER", src,
      payload: { type: "data", connectionId, label, reliable, serialization, sdp },
    };
    if (file) {
      this.startOffer(offer);
      return;
    }
    // The global bucket also bounds the number of source IDs retained here.
    this.cooldowns.set(src, setTimeout(() => this.cooldowns.delete(src), COOLDOWN_MS));
    const request = { peerId: src };
    this.pending = {
      request, offer, candidates: [], expires: Date.now() + REQUEST_MS,
      timer: setTimeout(() => this.respond(request, false), REQUEST_MS),
    };
    this.showRequest(request);
  }

  _handleMessage(message) {
    if (this.destroyed || !message) return;
    const { type, src, payload } = message;
    if (["OPEN", "ID-TAKEN", "INVALID-KEY"].includes(type)) return super._handleMessage({ type });
    if (type === "ERROR") return super._handleMessage({ type, payload: { msg: "Signaling error" } });
    if (!this.open || !validPeerAddress(src) || src === this.id) return;
    if (type === "LEAVE" || type === "EXPIRE") {
      if (type === "LEAVE" && this.pending?.request.peerId === src) this.clearRequest();
      if (this._connections.has(src)) super._handleMessage({ type, src });
      return;
    }
    if (payload?.type !== "data" || typeof payload.connectionId !== "string" ||
        !CONNECTION_ID.test(payload.connectionId)) return;
    if (type === "OFFER") return this.offer(src, payload);
    if (type !== "CANDIDATE" && type !== "ANSWER") return;

    const { connectionId } = payload;
    const connection = this.getConnection(src, connectionId);
    const pending = this.pending;
    if (!connection && type === "CANDIDATE" && pending?.request.peerId === src &&
        pending.offer.payload.connectionId === connectionId && pending.candidates.length < MAX_CANDIDATES) {
      const candidate = cleanCandidate(payload.candidate);
      if (candidate) pending.candidates.push({ type, src, payload: { type: "data", connectionId, candidate } });
      return;
    }
    if (!connection?.peerConnection || connection.open) return;
    const state = this.negotiations.get(connection) ?? { answered: false, candidates: 0 };
    this.negotiations.set(connection, state);
    const clean = { type: "data", connectionId };
    if (type === "ANSWER") {
      if (state.answered || connection.options._payload) return;
      clean.sdp = description(payload.sdp, "answer");
      if (!clean.sdp) return;
      state.answered = true;
    } else {
      if (state.candidates >= MAX_CANDIDATES) return;
      clean.candidate = cleanCandidate(payload.candidate);
      if (!clean.candidate) return;
      state.candidates++;
    }
    super._handleMessage({ type, src, payload: clean });
  }

  _removeConnection(connection) {
    super._removeConnection(connection);
    // PeerJS leaves empty per-peer entries until the signaling server sends LEAVE.
    if (!this._connections.get(connection.peer)?.length) this._connections.delete(connection.peer);
  }
}
