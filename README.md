# PrivateLink

**Peer-to-peer encrypted messaging for two people.**

PrivateLink is a browser-based research and portfolio project exploring real-time communication, applied cryptography and privacy-aware application design. It connects two online peers through relay-only WebRTC (Cloudflare TURN), encrypts chat messages at the application layer, and avoids a centralized message history database.

> **Status: Experimental security prototype (not production-ready).**
> PrivateLink is not an independently audited messenger. Do not use it for confidential, regulated or safety-critical communications. Its custom cryptographic protocol and deployment require further security hardening.

[Live demo](https://privatelink-snowy.vercel.app/) · [Design notes](DESIGN.md)

## Features

| Feature | Current implementation |
| --- | --- |
| One-to-one chat | Real-time WebRTC data channels using PeerJS |
| Session encryption | Ephemeral P-256 ECDH, signed transcript-bound HKDF session keys, and AES-GCM authenticated encryption |
| Peer identity | P-256 ECDSA-signed handshakes, independent fingerprint confirmation, and locally verified pins |
| Message ratcheting | Experimental classical Double Ratchet–style engine using HKDF-SHA-256 and HMAC-SHA-256; transactional, serialized state updates |
| Replay and tampering checks | Versioned signed handshake, freshness checks, session-bound authenticated headers, and bounded skipped-message key cache |
| Contacts | Persistent browser-local identities, editable display name, saved contacts and shareable invite links |
| File transfer | Encrypted chunked file transfer, with receiver acceptance, cancellation, progress, and a 250 MiB per-file size limit |
| Interface | React-based responsive chat interface with light and dark themes |
| Storage | Device-local identity and minimized contact aliases; message history kept in application memory, not a backend database |

Both peers must be online. The project deliberately excludes group chat, bots, workspace administration, cloud accounts, offline delivery and multi-device synchronization.

## Architecture

```mermaid
flowchart LR
    A["Browser A"]
    B["Browser B"]
    S["PeerJS signaling"]
    A <-->|"Connection setup"| S
    B <-->|"Connection setup"| S
    A <-->|"Encrypted data"| T["Cloudflare TURN"]
    T <-->|"Encrypted data"| B
```

1. Each browser creates or loads its local identity key pair.
2. The receiver accepts an incoming connection request before PrivateLink starts WebRTC on their device.
3. The peers exchange signed ephemeral session keys and check handshake freshness. A new or changed key must match a fingerprint obtained independently before the session unlocks. Previously verified pins can authenticate reconnects.
4. Both signed handshakes bind fresh ECDH material to the complete session transcript and require role-bound HMAC key confirmation before trust unlocks. The experimental ratchet authenticates the session context and packet header with AES-GCM. Both peers must use the v2 client; no downgrade to v1 is permitted.
5. Chat and file-control messages use bounded session queues. The ratchet commits state only after successful authenticated processing; transport or authentication failure closes the session and requires a fresh handshake. Accepted files transfer over a separate channel in encrypted 16 KiB chunks, with integrity checks and a stream-to-disk option where the browser supports it.
6. On disconnect, the app clears active session state and the displayed conversation.

PeerJS signaling, Vercel and Cloudflare TURN remain infrastructure providers that can observe network and connection metadata. Relay-only ICE is intended to prevent disclosing local addresses to peers; this must be verified with real selected ICE candidates on both clients. Message encryption alone does not hide network addresses. A peer routing ID is not proof of identity.

## Technology

- **Frontend:** React, Vite, Tailwind CSS, Lucide icons
- **Transport:** PeerJS, WebRTC with mandatory TLS TURN (relay-only)
- **Cryptography:** Browser Web Crypto API (ECDSA, ECDH, HKDF, HMAC, AES-GCM)
- **Local identity and contacts:** IndexedDB and localStorage
- **Quality checks:** Node.js test runner, ESLint, GitHub Actions, npm dependency audit

## Getting started

Use Node.js 22 (22.12 or newer) and npm.

```bash
git clone https://github.com/Rohan1510/privatelink.git
cd privatelink
npm ci

# With the Vercel CLI installed and environment configured:
vercel dev
```

Open the development URL shown by Vercel in two separate browser profiles. For testing across devices, use a trusted HTTPS development deployment; Web Crypto requires a secure context.

1. Enter the shared relay access code, then copy the connection ID or share an invite.
2. Connect to the other peer. Ask them to choose **Accept connection** within 30 seconds. Accept only requests you expect.
3. Each peer copies their own displayed fingerprint and shares it in person or through a separate, already trusted channel. Paste the complete fingerprint received from your contact into the verification field. Chat stays locked if it does not match. The presented remote fingerprint is hidden until verified. Existing pins from older versions require one-time re-verification.
4. Exchange test messages or explicitly accept a non-sensitive file.

Invites are encoded contact cards, not encrypted secrets or identity proofs. Avoid sharing them publicly if they contain information you want to keep private.

### Cloudflare TURN deployment (private test mode)

The Vercel function `POST /api/turn-credentials` generates one-hour credentials at runtime. The browser accepts only Cloudflare TLS TURN on TCP 443 or 5349, enforces `iceTransportPolicy: "relay"` for chat and file transfers, and refreshes credentials before expiry. Missing configuration, authorization or failed refresh stops networking; no STUN or direct fallback.

Set the following server-side variables in Vercel (Preview first, separate key from Production) or your ignored local `.env`. Do not prefix with `VITE_`.

| Variable | Value |
| --- | --- |
| `TURN_KEY_ID` | Cloudflare Realtime TURN key ID |
| `TURN_KEY_API_TOKEN` | Cloudflare TURN key secret, not a general Cloudflare API token |
| `TURN_ALLOWED_ORIGIN` | Exact deployment origin, including https, no trailing slash |
| `TURN_ACCESS_CODE` | Separate random 64-character hex value (generate with `openssl rand -hex 32`) |
| `TURN_ISSUER_ENABLED` | `false` initially; `true` only for authorized testing after usage protections are checked |

Keep the Cloudflare secret server-side; never commit or share it. Give the separate relay access code only to trusted testers; it is retained in browser memory for the session and is not a peer identity credential. Anonymous and cross-origin issuance are denied. A shared access code is not a full account system or a quota: authorized holders can still consume relay bandwidth. Configure rate limits, usage monitoring and spending protection before public deployment. Enable Vercel Authentication for Preview and confirm signed-out requests cannot access it before enabling the issuer. Rotate any key exposed in chat or source control.

Before merging or enabling Production, test two independent browsers/devices, confirm both selected local ICE candidates are `relay` in WebRTC diagnostics, exercise reconnect and file transfers, and check refresh/expiry and provider failure. Confirm actual Cloudflare usage/billing separately; do not treat the free allowance as a hard spending cap. See [Cloudflare TURN credentials](https://developers.cloudflare.com/realtime/turn/generate-credentials/).

Only routing IDs appear in new invite links. They are independent random signaling addresses, not proof of identity. Upgraded clients receive new addresses and must share new links and verify again. Local contact aliases are not transmitted. Legacy invite metadata is discarded on import and old local contact records are minimized when loaded. Fonts use local/system fallbacks without third-party fetches.

### Signaling limits and metadata retention

PrivateLink accepts one pending chat request at a time. The receiver allows a burst of four chat requests and replenishes one slot every 10 seconds. Declined and unanswered requests suppress repeat prompts from that address for 60 seconds from arrival. File channels require a previously accepted transfer from the verified chat peer.

The browser holds a pending offer and up to 32 ICE candidates in memory for at most 30 seconds. It discards unrelated candidates and removes expired requests. An unverified session closes after two minutes. The app removes an invite fragment from the current URL on import. The local routing address, saved contacts and verified pins persist across visits so that contacts can reconnect.

PeerServer Cloud handles signaling addresses, session descriptions, ICE candidates and channel labels. The shared service controls its own logging, retention and server-side quotas. These require separate verification with the operator before production use. The client pins PeerJS 1.5.5 because admission runs inside its message dispatch. Run the signaling tests and verify the consent prompt before upgrading. [PeerServer Cloud](https://peerjs.com/server/cloud)

### Build and checks

```bash
npm run build
npm run preview
npm test
npm run lint
npm audit --omit=dev
```

The December 22 baseline passed all 41 unit tests. The peer-verification baseline passed 47 tests; the v2 session update adds handshake, key-confirmation, fault rollback and concurrent-traffic regression tests. The GitHub Actions workflow runs tests on supported Node.js versions and checks the build and runtime dependencies. Lint is currently non-blocking in CI. A passing test suite or dependency audit does not establish cryptographic security.

## Security posture and release roadmap

The application implements security mechanisms rather than making an audited security guarantee. The custom ratchet is a learning implementation, not the official Signal protocol or library.

| Area | Status / next step |
| --- | --- |
| Peer authentication | Independent fingerprint entry and explicit changed-key re-verification now gate chat. Invites do not confer trust. Contact blocking and signaling authorization remain separate release gates. |
| Encryption and session integrity | v2 adds signed transcript binding, role-bound key confirmation, transactional ratchet state, bounded queues, and tests for handshake, reconnect, concurrency, and failure paths. Independent cryptographic review or replacement and real two-browser integration testing remain release requirements. Forward secrecy is a design goal, not a validated guarantee. |
| Network and metadata privacy | Cloudflare TLS TURN with relay-only policy and gated runtime issuance. Routing-only invites remain. Verify selected candidates end to end; enforce quotas and provider/server abuse controls before public use. |
| Device and browser security | Harden persistent identity-key handling, enforce a strict CSP with response headers and review the browser and dependency supply chain. |
| File handling | File transfers now check acceptance, peer association and transfer tokens; cancellation and connection timeouts are implemented. Validate resource limits, malformed packets and failure paths before enabling for sensitive use. |
| Post-quantum protection | No hybrid PQ key exchange or post-quantum ratchet is currently implemented. Evaluate according to the threat model. |
| Assurance | Expand adversarial and integration tests, perform an independent security review, and document operational requirements. |

The app has no centralized conversation database, remote message deletion, phone-number login, linked-device account system or automated link previews. Risks specific to those features are out of scope for the current implementation, not evidence of general security.

The UI and browser are part of the trust boundary: a compromised endpoint, malicious browser extension or compromised application distribution can expose content before encryption or after decryption. Local metadata and any files saved by users can persist. The app does not promise anonymity, deniability, guaranteed delivery or secure deletion.

## Project structure

```text
privatelink/
├── .github/workflows/ci.yml    # Build and quality checks
├── api/turn-credentials.js     # Serverless credential endpoint
├── server/turnCredentials.js  # Server-side Cloudflare issuance
├── public/
├── src/
│   ├── App.jsx                 # Application entry UI
│   ├── SecureChat.jsx            # Session, handshake and transfer orchestration
│   ├── AlfaRomeoUI.jsx           # Chat interface
│   ├── identity.js              # Device signing keys
│   ├── handshake.js             # Versioned signed handshake and transcript KDF
│   ├── ratchet.js               # Experimental message-key ratchet
│   ├── sessionTransport.js       # Bounded connection-bound packet queue
│   ├── peerConfig.js            # Runtime Cloudflare relay-only ICE configuration
│   ├── fileTransfer.js          # Encrypted file chunks and buffering
│   ├── localUser.js             # Device-local profile
│   ├── friendsStore.js          # Contacts and invitations
│   ├── trustStore.js            # Fingerprint pins
│   ├── *.test.js                 # Unit and security regression tests
│   └── index.css
├── DESIGN.md
├── index.html
├── package.json
├── vercel.json
└── README.md
```

## Purpose

PrivateLink demonstrates browser-native cryptography, peer networking, secure-session design, privacy trade-offs, and security-oriented testing as an engineering project. Its next milestone is a smaller, rigorously hardened text-chat release rather than adding more features.

## License

MIT (as stated in the original README; intended as a learning and experimentation project).

**Author:** Rohan Krishna Surapaneni.
