import { useRef, useEffect, useState } from "react";
import {
  Send,
  Lock,
  Shield,
  Copy,
  CheckCircle,
  Power,
  MessageSquare,
  Zap,
  AlertTriangle,
  CheckCheck,
  Fingerprint,
  ChevronRight,
  Users,
  UserPlus,
  Trash2,
  Share2,
  Check,
  Plus,
  Paperclip,
  Pencil,
  Search,
  X,
  Loader2,
} from "lucide-react";
import ThemeToggle from "./ThemeToggle";
import { parseInvitePayload } from "./friendsStore";

/* ─────────────────────────────────────────────
   ALFA ROMEO MOTORSPORT TELEMETRY EMBLEM
───────────────────────────────────────────── */
function AlfaEmblem({ size = 72 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 72 72" fill="none">
      <polygon
        points="36,4 68,36 36,68 4,36"
        fill="var(--canvas-deep)"
        stroke="var(--brand)"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <polygon
        points="36,14 58,36 36,58 14,36"
        fill="var(--canvas-dark)"
        stroke="var(--hairline)"
        strokeWidth="0.8"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <line x1="36" y1="20" x2="36" y2="52" stroke="var(--brand)" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="20" y1="36" x2="52" y2="36" stroke="var(--brand)" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="36" cy="36" r="3" fill="var(--brand)" />
    </svg>
  );
}

function initials(name, fallback = "AR") {
  const clean = (name || "").trim();
  if (!clean) return fallback;
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : clean.slice(0, 2);
  return letters.toUpperCase();
}

/* ─────────────────────────────────────────────
   SIDEBAR: PROFILE + ALLIES + DIRECT CONNECT
───────────────────────────────────────────── */
function Sidebar({
  myId,
  peerId,
  connectionRequest,
  onRespond,
  connect,
  isSelfConnect,
  status,
  isConnected,
  user,
  onRename,
  peerNotice,
  friends = [],
  onAddFriend,
  onRemoveFriend,
  myInvite,
  inboundInvite,
  onAcceptInvite,
  onDismissInvite,
}) {
  const [copiedId, setCopiedId] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [showAddPanel, setShowAddPanel] = useState(false);
  const [inviteInput, setInviteInput] = useState("");
  const [contactAlias, setContactAlias] = useState("");
  const [incomingAlias, setIncomingAlias] = useState("");
  const [addError, setAddError] = useState("");
  const [addSuccess, setAddSuccess] = useState("");
  const [search, setSearch] = useState("");
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [directId, setDirectId] = useState("");

  const displayName = user?.displayName || user?.username || "Local Operator";
  const isConnecting = status === "connecting";

  const copyMyId = () => {
    if (!myId) return;
    navigator.clipboard.writeText(myId);
    setCopiedId(true);
    setTimeout(() => setCopiedId(false), 2000);
  };

  const copyMyInvite = () => {
    if (!myInvite?.url && !myInvite?.token) return;
    navigator.clipboard.writeText(myInvite.url || myInvite.token);
    setCopiedInvite(true);
    setTimeout(() => setCopiedInvite(false), 2000);
  };

  const startRename = () => {
    setNameDraft(displayName);
    setEditingName(true);
  };

  const saveRename = (e) => {
    e?.preventDefault();
    if (onRename && nameDraft.trim()) onRename(nameDraft.trim());
    setEditingName(false);
  };

  const handleManualAddFriend = (e) => {
    e.preventDefault();
    setAddError("");
    setAddSuccess("");

    if (!inviteInput.trim()) {
      setAddError("Paste an invite link or token.");
      return;
    }

    const parsed = parseInvitePayload(inviteInput.trim());
    if (!parsed) {
      setAddError("Invalid invite. Check the link or token.");
      return;
    }

    if (parsed.id === myId) {
      setAddError("You cannot add yourself as an ally.");
      return;
    }

    const saved = onAddFriend({ ...parsed, displayName: contactAlias });
    if (saved) {
      setAddSuccess(`Added ${saved.displayName}`);
      setContactAlias("");
      setInviteInput("");
      setTimeout(() => {
        setShowAddPanel(false);
        setAddSuccess("");
      }, 1500);
    } else {
      setAddError("Could not save ally. Check contact details.");
    }
  };

  const connectDirect = (e) => {
    e.preventDefault();
    const target = directId.trim();
    if (!target || !myId || isConnecting || isConnected || target === myId) return;
    if (connect(target)) setDirectId("");
  };

  const query = search.trim().toLowerCase();
  const visibleFriends = query
    ? friends.filter(
        (f) =>
          f.displayName?.toLowerCase().includes(query) ||
          f.id.toLowerCase().includes(query)
      )
    : friends;

  const directIsSelf = Boolean(myId && directId.trim() === myId);

  return (
    <aside className="sidebar">
      {/* BRAND ROW */}
      <div className="sidebar-brand">
        <div className="sidebar-brand-left">
          <AlfaEmblem size={30} />
          <span className="sidebar-brand-title">QUADRIFOGLIO</span>
        </div>
        <ThemeToggle />
      </div>

      {connectionRequest && (
        <section aria-label="Incoming connection" aria-live="polite" className="profile-card mx-4 mt-3">
          <h2 className="label-caps mb-2">Incoming connection</h2>
          <p className="caption font-mono break-all mb-2">{connectionRequest.peerId}</p>
          <p className="caption mb-3">
            Accepting may reveal your IP address to this peer. This request expires in 30 seconds.
          </p>
          <div className="inbound-invite-actions">
            <button type="button" className="btn-accent btn-sm" onClick={() => onRespond(connectionRequest, true)}>
              Accept connection
            </button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => onRespond(connectionRequest, false)}>
              Decline
            </button>
          </div>
        </section>
      )}

      <div className="sidebar-scroll">
        {/* PROFILE CARD */}
        <section className="profile-card">
          <div className="profile-top">
            <div className="profile-avatar">
              {initials(displayName, "ME")}
              <span className="profile-online-dot" title={myId ? "Online" : "Connecting"} data-online={Boolean(myId)} />
            </div>
            <div className="profile-meta">
              {editingName ? (
                <form onSubmit={saveRename} className="profile-name-form">
                  <input
                    className="field profile-name-input"
                    value={nameDraft}
                    autoFocus
                    maxLength={48}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => e.key === "Escape" && setEditingName(false)}
                  />
                  <button type="submit" className="icon-btn" title="Save name">
                    <Check size={14} />
                  </button>
                  <button type="button" className="icon-btn" title="Cancel" onClick={() => setEditingName(false)}>
                    <X size={14} />
                  </button>
                </form>
              ) : (
                <div className="profile-name-row">
                  <span className="profile-name">{displayName}</span>
                  {onRename && (
                    <button className="icon-btn" onClick={startRename} title="Edit display name">
                      <Pencil size={12} />
                    </button>
                  )}
                </div>
              )}
              <div className="profile-status">
                <span className={myId ? "dot-live" : "dot-idle"} />
                {myId ? "Online · reachable" : "Starting endpoint…"}
              </div>
            </div>
          </div>

          <label className="label-caps profile-id-label">YOUR CONNECTION ID</label>
          <div className="profile-id-row">
            <div className="profile-id-box" title={myId}>
              {myId || <span className="shimmer-text">Initializing…</span>}
            </div>
            <button onClick={copyMyId} className="icon-btn" disabled={!myId} title="Copy Connection ID">
              {copiedId ? <CheckCircle size={14} /> : <Copy size={14} />}
            </button>
          </div>

          <div className="error-alert profile-notice">
            <AlertTriangle size={12} />
            <span>Direct mode: peers may see your IP address. Some networks block direct connections.</span>
          </div>

          {peerNotice && (
            <div className="error-alert profile-notice">
              <AlertTriangle size={12} />
              <span>{peerNotice}</span>
            </div>
          )}

          <div className="profile-actions">
            <button onClick={copyMyInvite} className="btn-accent btn-sm flex-1" disabled={!myInvite}>
              {copiedInvite ? <Check size={13} /> : <Share2 size={13} />}
              {copiedInvite ? "Copied!" : "Share Invite"}
            </button>
            <button onClick={() => setShowAddPanel(!showAddPanel)} className="btn-ghost btn-sm">
              {showAddPanel ? <X size={13} /> : <Plus size={13} />}
              {showAddPanel ? "Cancel" : "Add Ally"}
            </button>
          </div>
        </section>

        {/* ADD ALLY PANEL */}
        {showAddPanel && (
          <form onSubmit={handleManualAddFriend} className="add-ally-panel slide-down">
            <label className="label-caps mb-2 block">Paste invite link or token</label>
            <div className="add-ally-row">
              <input
                className="field add-ally-input"
                value={inviteInput}
                autoFocus
                onChange={(e) => setInviteInput(e.target.value)}
                placeholder="https://...#invite=… or token"
              />
              <button type="submit" className="btn-accent btn-sm">
                <UserPlus size={13} />
              </button>
            </div>
            <input className="field w-full mt-2" aria-label="Local contact name" placeholder="Local name (optional)" maxLength={50} value={contactAlias} onChange={e => setContactAlias(e.target.value)} />
            {addError && <div className="error-alert mt-2"><AlertTriangle size={12} /> {addError}</div>}
            {addSuccess && <div className="success-alert mt-2"><CheckCircle size={12} /> {addSuccess}</div>}
          </form>
        )}

        {/* INCOMING INVITE */}
        {inboundInvite && (
          <div className="inbound-invite-banner slide-down">
            <div className="inbound-invite-top">
              <UserPlus size={16} style={{ color: "var(--brand)" }} />
              <span className="inbound-invite-title">ALLY REQUEST</span>
            </div>
            <p className="inbound-invite-text">
              You received a routing address, not a verified identity. Choose a local name if you want.
            </p>
            <div className="inbound-invite-fp">
              {inboundInvite.id}
            </div>
            <div className="inbound-invite-actions">
              <input className="field w-full" aria-label="Local contact name" placeholder="Local name (optional)" maxLength={50} value={incomingAlias} onChange={e => setIncomingAlias(e.target.value)} />
              <button className="btn-accent btn-sm" onClick={() => { onAcceptInvite({ ...inboundInvite, displayName: incomingAlias }); setIncomingAlias(""); }}>
                <Check size={13} /> Accept
              </button>
              <button className="btn-ghost btn-sm" onClick={() => { onDismissInvite(); setIncomingAlias(""); }}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* ALLIES LIST */}
        <section className="sidebar-section">
          <div className="sidebar-section-head">
            <span className="label-caps">
              <Users size={12} /> ALLIES
            </span>
            <span className="caption">{friends.length} / 100</span>
          </div>

          {friends.length > 3 && (
            <div className="sidebar-search">
              <Search size={13} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search allies…"
              />
            </div>
          )}

          {friends.length === 0 ? (
            <div className="allies-empty-state">
              <Users size={26} className="mx-auto mb-2" style={{ color: "var(--hairline)" }} />
              <div className="allies-empty-title">NO ALLIES YET</div>
              <p className="allies-empty-desc">
                Send your <strong>invite link</strong> to a friend, or paste theirs with <strong>Add Ally</strong>.
              </p>
            </div>
          ) : visibleFriends.length === 0 ? (
            <div className="caption sidebar-no-match">No allies match “{search}”.</div>
          ) : (
            <ul className="contact-list">
              {visibleFriends.map((friend) => {
                const isActive = peerId === friend.id && (isConnected || isConnecting);
                const isLinking = isConnecting && peerId === friend.id;
                return (
                  <li key={friend.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      className={`contact-item ${isActive ? "contact-item-active" : ""}`}
                      onClick={() => {
                        if (isConnected || isConnecting) return;
                        connect(friend.id);
                      }}
                      onKeyDown={(e) => {
                        if ((e.key === "Enter" || e.key === " ") && !isConnected && !isConnecting) {
                          e.preventDefault();
                          connect(friend.id);
                        }
                      }}
                      title={isActive ? "Current chat" : `Chat with ${friend.displayName}`}
                    >
                      <div className="contact-avatar">{initials(friend.displayName)}</div>
                      <div className="contact-meta">
                        <div className="contact-name-row">
                          <span className="contact-name">{friend.displayName}</span>

                        </div>
                        <div className="contact-sub">
                          {isLinking ? (
                            <span className="contact-linking">
                              <Loader2 size={10} className="spin" /> Connecting…
                            </span>
                          ) : isActive ? (
                            <span className="contact-live">
                              <span className="dot-live" /> In chat
                            </span>
                          ) : (
                            friend.id
                          )}
                        </div>
                      </div>
                      <button
                        className="contact-remove"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(`Remove ${friend.displayName} from your allies?`)) {
                            onRemoveFriend(friend.id);
                          }
                        }}
                        title="Remove ally"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {/* CONNECT BY ID */}
      <form className="sidebar-direct" onSubmit={connectDirect}>
        <label className="label-caps">
          <Lock size={11} /> CONNECT BY CONNECTION ID
        </label>
        <div className="sidebar-direct-row">
          <input
            className={`field ${directIsSelf || isSelfConnect ? "field-error" : ""}`}
            value={directId}
            maxLength={128}
            onChange={(e) => setDirectId(e.target.value)}
            placeholder="Paste a friend's Secure ID…"
            disabled={isConnecting || isConnected}
          />
          <button
            type="submit"
            className="btn-accent btn-sm"
            disabled={!directId.trim() || !myId || isConnecting || isConnected || directIsSelf}
            title="Connect"
          >
            {isConnecting ? <Loader2 size={14} className="spin" /> : <ChevronRight size={14} />}
          </button>
        </div>
        {directIsSelf && <div className="caption sidebar-direct-error">That is your own ID.</div>}
      </form>
    </aside>
  );
}

/* ─────────────────────────────────────────────
   RIGHT PANE: WELCOME / CONNECTING STATE
───────────────────────────────────────────── */
function WelcomePane({ status, peerId, friends = [], myInvite }) {
  const isConnecting = status === "connecting";
  const target = friends.find((f) => f.id === peerId);

  return (
    <div className="welcome-pane">
      <div className="bg-grid-overlay" />
      <div className="welcome-inner">
        {isConnecting ? (
          <>
            <div className="welcome-pulse">
              <AlfaEmblem size={84} />
            </div>
            <h2 className="welcome-title">Connecting…</h2>
            <p className="welcome-text">
              Opening an encrypted channel to <strong>{target?.displayName || peerId}</strong>.
              Ask them to accept the connection in PrivateLink.
            </p>
          </>
        ) : (
          <>
            <AlfaEmblem size={84} />
            <h2 className="welcome-title">QUADRIFOGLIO TELEMETRY</h2>
            <p className="welcome-text">
              {friends.length > 0
                ? "Pick an ally on the left to start an end-to-end encrypted chat."
                : "Add your first ally to start chatting. Share your invite link, or paste theirs."}
            </p>
            <div className="welcome-steps">
              <div className="welcome-step">
                <Share2 size={14} />
                <span>{myInvite ? "Share your invite link" : "Preparing your invite…"}</span>
              </div>
              <div className="welcome-step">
                <UserPlus size={14} />
                <span>Add your friend's invite</span>
              </div>
              <div className="welcome-step">
                <MessageSquare size={14} />
                <span>Click their name to chat</span>
              </div>
            </div>
          </>
        )}
        <div className="welcome-footer">
          <Shield size={12} style={{ color: "var(--brand)" }} />
          Double Ratchet · AES-256-GCM · ECDH P-256 · peer-to-peer
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   RIGHT PANE: CHAT
───────────────────────────────────────────── */
const activeFileStatuses = new Set([
  "waiting for acceptance",
  "offered",
  "choosing destination",
  "accepted",
  "connecting",
  "sending",
  "receiving",
]);

function PeerVerification({ changed, localFingerprint, trustIdentity }) {
  const [expected, setExpected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function verify(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await trustIdentity(expected);
      if (!result?.ok) setError(result?.error || "Verification failed. Reconnect and try again.");
    } catch {
      setError("Verification failed. Reconnect and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function copyLocal() {
    try {
      await navigator.clipboard.writeText(localFingerprint);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="trust-banner-container">
      <form onSubmit={verify} className={`trust-banner slide-down ${changed ? "trust-banner-danger" : "trust-banner-warn"}`}>
        <div className="flex flex-col gap-3 w-full min-w-0">
          <div className="flex items-start gap-3">
            <AlertTriangle size={16} style={{ color: changed ? "var(--error)" : "var(--warn)", flexShrink: 0, marginTop: "2px" }} />
            <div>
              <div className="trust-banner-title">
                {changed ? "Identity changed — re-verification required" : "Verify your contact independently"}
              </div>
              <p className="caption" style={{ color: "var(--ink-muted)" }}>
                {changed ? "The key differs from your saved verification. Do not continue unless your contact confirms the change." : "A signed handshake alone does not identify your contact."}
                {" Ask your contact to share their own fingerprint in person or through an already trusted channel. Enter that complete value below. Do not use a fingerprint from this unverified connection."}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="label-caps">YOUR FINGERPRINT</span>
            <span className="caption font-mono break-all">{localFingerprint || "CALCULATING…"}</span>
            <button type="button" className="btn-ghost btn-sm" disabled={!localFingerprint} onClick={copyLocal}>
              <Copy size={13} /> {copied ? "Copied" : "Copy yours"}
            </button>
          </div>
          <label className="caption" htmlFor="independent-fingerprint">Contact’s fingerprint from your trusted channel</label>
          <input
            id="independent-fingerprint"
            className="field w-full font-mono"
            type="text"
            maxLength={128}
            autoComplete="off"
            spellCheck={false}
            value={expected}
            onChange={(event) => { setExpected(event.target.value); setError(""); }}
            placeholder="32 hexadecimal characters"
            aria-describedby={error ? "fingerprint-error" : undefined}
            aria-invalid={Boolean(error)}
            disabled={busy}
            required
          />
          {error && <p id="fingerprint-error" role="alert" className="caption" style={{ color: "var(--error)" }}>{error}</p>}
          <button type="submit" className="btn-accent btn-sm self-start" disabled={busy || !expected.trim() || !localFingerprint}>
            <CheckCheck size={13} /> {busy ? "Verifying…" : changed ? "Verify changed identity" : "Verify contact"}
          </button>
        </div>
      </form>
    </div>
  );
}

function ChatScreen({
  peerId,
  status,
  trust,
  fingerprint,
  localFingerprint,
  ratchetEpoch,
  messages,
  input,
  setInput,
  send,
  trustIdentity,
  disconnect,
  selectFile,
  fileTransfers,
  acceptFile,
  cancelFile,
  friends = [],
}) {
  const endRef = useRef(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const isSecure = status === "secure" && trust === "verified";
  const isHandshaking = status === "handshaking";
  const activeAlly = friends.find((f) => f.id === peerId);
  const title = activeAlly?.displayName || `${peerId?.slice(0, 16)}…`;

  return (
    <div className="chat-pane">
      <div className="bg-grid-overlay" />

      {/* HEADER */}
      <header className="chat-header">
        <div className="header-brand">
          <div className="contact-avatar contact-avatar-lg">{initials(activeAlly?.displayName, "ID")}</div>
          <div className="min-w-0">
            <div className="header-title">{title}</div>
            <div className="header-peer-id">
              {activeAlly ? (
                <span className="inline-flex items-center gap-2">
                  <Shield size={11} style={{ color: "var(--brand)" }} /> {isSecure ? "Verified contact" : "Saved contact"}
                </span>
              ) : (
                <span>Unsaved contact</span>
              )}
            </div>
          </div>
        </div>

        <div className="header-actions">
          {isSecure && (
            <>
              <span className="badge badge-accent hide-narrow">
                <Zap size={12} />
                DOUBLE RATCHET
              </span>
              <span className="badge badge-success hide-narrow">
                <span className="dot-live" />
                EPOCH {ratchetEpoch}
              </span>
            </>
          )}
          {isHandshaking && (
            <span className="badge badge-warn">
              <Zap size={12} />
              HANDSHAKING…
            </span>
          )}
          <button className="btn-danger btn-sm" onClick={disconnect}>
            <Power size={12} /> <span className="hide-narrow">DISCONNECT</span>
          </button>
        </div>
      </header>

      {/* TRUST BANNER */}
      {status === "verification_required" && trust !== "verified" && (
        <PeerVerification key={`${peerId}:${trust}`} changed={trust === "changed"} localFingerprint={localFingerprint} trustIdentity={trustIdentity} />
      )}

      {/* FINGERPRINT STRIP — do not expose the presented peer value as a source for verification */}
      {isSecure && (
        <div className="fingerprint-strip">
          <Fingerprint size={12} style={{ color: "var(--brand)" }} />
          <span className="label-caps" style={{ color: "var(--brand)" }}>VERIFIED FINGERPRINTS:</span>
          <span className="caption font-mono fingerprint-value">{fingerprint}</span>
        </div>
      )}

      <div className="error-alert direct-mode-notice">
        <AlertTriangle size={12} />
        <span>Direct mode: peers may see your IP address. No TURN relay.</span>
      </div>

      {/* MESSAGE STREAM */}
      <div className="chat-messages-scroll">
        {!isSecure || messages.length === 0 ? (
          <div className="empty-chat-state">
            <MessageSquare size={36} style={{ color: "var(--hairline)" }} />
            <div className="empty-chat-text">{isSecure ? "ENCRYPTED CHANNEL SECURED" : "CHAT LOCKED UNTIL PEER VERIFICATION"}</div>
            <div className="caption text-center" style={{ maxWidth: "420px" }}>
              {isSecure ? "Messages and files use the experimental encrypted session." : "Verify the contact before exchanging messages or files."}
            </div>
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`message-row ${m.from === "me" ? "message-row-me" : "message-row-peer"}`}>
              <div className={m.from === "me" ? "bubble-me" : "bubble-peer"}>
                <div className="message-text">{m.text}</div>
                <div className={`message-meta ${m.from === "me" ? "message-meta-me" : "message-meta-peer"}`}>
                  <span className="timestamp-tag">{m.time}</span>
                  {m.from === "me" && <CheckCheck size={11} style={{ color: "var(--brand)" }} />}
                </div>
              </div>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>

      {/* ACTIVE FILE TRANSFERS */}
      {isSecure && fileTransfers && fileTransfers.length > 0 && (
        <div className="file-transfers-panel">
          <div className="label-caps mb-2" style={{ color: "var(--ink-muted)" }}>TELEMETRY FILE STREAM</div>
          <div className="file-transfers-grid">
            {fileTransfers.map((ft) => (
              <div key={ft.transferId} className="file-transfer-item flex flex-col items-stretch gap-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 flex-1 min-w-0">
                    <Paperclip size={13} style={{ color: "var(--brand)" }} />
                    <span className="transfer-filename">{ft.name}</span>
                    <span className="caption font-medium" style={{ color: "var(--brand)" }}>
                      {ft.status} ({Math.round(ft.progress || 0)}%)
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {ft.status === "offered" && ft.direction === "incoming" && (
                      <button type="button" className="btn-accent btn-sm" onClick={() => acceptFile(ft.transferId)}>
                        Save
                      </button>
                    )}
                    {activeFileStatuses.has(ft.status) && (
                      <button type="button" className="btn-ghost btn-sm" onClick={() => cancelFile(ft.transferId)}>
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
                {ft.error && <div className="error-alert" role="alert">{ft.error}</div>}
                <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: "var(--canvas-deep)" }}>
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${Math.round(ft.progress || 0)}%`,
                      background: "linear-gradient(90deg, var(--brand), var(--brand-hover))",
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* CHAT INPUT BAR */}
      <form
        className="chat-input-bar"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim() && isSecure) send();
        }}
      >
        <div className="input-controls-row">
          <input
            type="file"
            ref={fileInputRef}
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                selectFile(file);
                e.target.value = "";
              }
            }}
          />
          <button
            type="button"
            className="btn-ghost p-3"
            onClick={() => fileInputRef.current?.click()}
            title="Send Encrypted Binary File"
            disabled={!isSecure}
          >
            <Paperclip size={16} />
          </button>
          <div className="input-field-wrapper">
            <input
              className="field chat-input-field"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={isSecure ? "Type encrypted message…" : "Waiting for secure telemetry link…"}
              disabled={!isSecure}
            />
            <div className="input-lock-icon">
              <Lock size={14} className={isSecure ? "lock-accent" : "lock-muted"} />
            </div>
          </div>
          <button type="submit" className="btn-accent p-3" disabled={!isSecure || !input.trim()} title="Dispatch Message">
            <Send size={16} />
          </button>
        </div>
        <div className="input-bar-footer">
          <span className="crypto-tag">AES-256-GCM · DOUBLE RATCHET PFS</span>
          <span className="crypto-tag" style={{ color: "var(--brand)" }}>
            {isSecure ? "LINK SECURED" : "STANDBY"}
          </span>
        </div>
      </form>
    </div>
  );
}

/* ─────────────────────────────────────────────
   ROOT UI: SIDEBAR (LEFT) + CHAT (RIGHT)
───────────────────────────────────────────── */
export default function AlfaRomeoUI({
  myId,
  peerId,
  connectionRequest,
  onRespond,
  status,
  trust,
  fingerprint,
  localFingerprint,
  ratchetEpoch,
  messages,
  input,
  setInput,
  connect,
  send,
  trustIdentity,
  disconnect,
  selectFile,
  fileTransfers,
  acceptFile,
  cancelFile,
  user,
  onRename,
  peerNotice,
  friends = [],
  onAddFriend,
  onRemoveFriend,
  myInvite,
  inboundInvite,
  onAcceptInvite,
  onDismissInvite,
}) {
  const isConnected =
    status === "secure" || status === "handshaking" || status === "verification_required";
  const isSelfConnect = Boolean(myId && peerId && peerId.trim() === myId.trim());

  return (
    <div className={`app-shell ${isConnected ? "app-shell-chat-open" : ""}`}>
      <Sidebar
        myId={myId}
        peerId={peerId}
        connectionRequest={connectionRequest}
        onRespond={onRespond}
        connect={connect}
        isSelfConnect={isSelfConnect}
        status={status}
        isConnected={isConnected}
        user={user}
        onRename={onRename}
        peerNotice={peerNotice}
        friends={friends}
        onAddFriend={onAddFriend}
        onRemoveFriend={onRemoveFriend}
        myInvite={myInvite}
        inboundInvite={inboundInvite}
        onAcceptInvite={onAcceptInvite}
        onDismissInvite={onDismissInvite}
      />

      <main className="main-pane">
        {isConnected ? (
          <ChatScreen
            peerId={peerId}
            status={status}
            trust={trust}
            fingerprint={fingerprint}
            localFingerprint={localFingerprint}
            ratchetEpoch={ratchetEpoch}
            messages={messages}
            input={input}
            setInput={setInput}
            send={send}
            trustIdentity={trustIdentity}
            disconnect={disconnect}
            selectFile={selectFile}
            fileTransfers={fileTransfers}
            acceptFile={acceptFile}
            cancelFile={cancelFile}
            friends={friends}
          />
        ) : (
          <WelcomePane status={status} peerId={peerId} friends={friends} myInvite={myInvite} />
        )}
      </main>
    </div>
  );
}
