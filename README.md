# PrivateLink

**Peer-to-peer encrypted messaging for two people.**

PrivateLink is a browser-based research and portfolio project exploring real-time communication, applied cryptography and privacy-aware application design. It connects two online peers through relay-only WebRTC, encrypts chat messages at the application layer, and avoids a centralized message history database.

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
    T["Required TURN relay"]
    A <-->|"Connection setup"| S
    B <-->|"Connection setup"| S
    A <-->|"Encrypted relay traffic"| T
    T <-->|"Encrypted relay traffic"| B
```

1. Each browser creates or loads its local identity key pair.
2. PeerJS establishes a connection between the two peers.
3. The peers exchange signed ephemeral session keys and check handshake freshness. A new or changed key must match a fingerprint obtained independently before the session unlocks. Previously verified pins can authenticate reconnects.
4. Both signed handshakes bind fresh ECDH material to the complete session transcript and require role-bound HMAC key confirmation before trust unlocks. The experimental ratchet authenticates the session context and packet header with AES-GCM. Both peers must use the v2 client; no downgrade to v1 is permitted.
5. Chat and file-control messages use bounded session queues. The ratchet commits state only after successful authenticated processing; transport or authentication failure closes the session and requires a fresh handshake. Accepted files transfer over a separate channel in encrypted 16 KiB chunks, with integrity checks and a stream-to-disk option where the browser supports it.
6. On disconnect, the app clears active session state and the displayed conversation.

The signaling service is still infrastructure. TLS TURN relays are required to carry traffic. These services can observe connection metadata even though message encryption is intended to protect content. A peer routing ID is not proof of identity.

## Technology

- **Frontend:** React, Vite, Tailwind CSS, Lucide icons
- **Transport:** PeerJS, WebRTC with mandatory TLS TURN
- **Cryptography:** Browser Web Crypto API (ECDSA, ECDH, HKDF, HMAC, AES-GCM)
- **Local identity and contacts:** IndexedDB and localStorage
- **Quality checks:** Node.js test runner, ESLint, GitHub Actions, npm dependency audit

## Getting started

Use Node.js 22 (22.12 or newer) and npm.

```bash
git clone https://github.com/Rohan1510/privatelink.git
cd privatelink
npm ci
npm run dev
```

Open the development URL shown by Vite in two separate browser profiles. For testing across devices, use a trusted HTTPS development deployment; Web Crypto requires a secure context.

1. Copy the connection ID or share an invite.
2. Connect to the other peer.
3. Each peer copies their own displayed fingerprint and shares it in person or through a separate, already trusted channel. Paste the complete fingerprint received from your contact into the verification field. Chat stays locked if it does not match. The presented remote fingerprint is hidden until verified. Existing pins from older versions require one-time re-verification.
4. Exchange test messages or explicitly accept a non-sensitive file.

Invites are encoded contact cards, not encrypted secrets or identity proofs. Avoid sharing them publicly if they contain information you want to keep private.

### Relay-only deployment (required)

Every PeerJS instance uses `iceTransportPolicy: "relay"` with TLS TURN URLs and per-request credentials. Direct ICE/STUN fallback is disabled in development and production. If the credential issuer or relay is unavailable, the app stays offline.

**Option A: Cloudflare managed TURN (no separate server required).**

1. In [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/), create a TURN key. Save its key ID and secret privately (these are not the Cloudflare account ID or a general API token).
2. In Vercel Project Settings → Environment Variables, set the following for Production:

   | Name | Value |
   | --- | --- |
   | `TURN_PROVIDER` | `cloudflare` |
   | `TURN_KEY_ID` | TURN key ID |
   | `TURN_KEY_API_TOKEN` | TURN key secret (sensitive) |
   | `TURN_ALLOWED_ORIGIN` | `https://privatelink-snowy.vercel.app` (or your exact production origin) |
   | `TURN_ISSUER_ENABLED` | `false` until abuse controls are configured |

3. Configure [edge rate limiting](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting) on POST `/api/turn-credentials` (for example, 10 requests per IP per minute to start); review usage limits and costs. Cloudflare's [free-tier allowance](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) is not a hard billing cap. The issuer is anonymous: Origin validation and rate limiting alone cannot prevent distributed abuse. Monitor egress, restrict access to trusted testers if necessary and revoke the TURN key or disable issuance if abuse is detected. Do not enable an unrestricted public service without stronger abuse controls.
4. Set `TURN_ISSUER_ENABLED=true` once ready, redeploy with the new variables, and test two separate browser profiles. Only Cloudflare's TLS TURN URLs on ports 443 and 5349 are passed to the browser; STUN and plaintext TURN are discarded.

**Option B: Self-hosted coturn.** Provision a TLS-enabled TURN service with `use-auth-secret`, TLS certificates and a strong `static-auth-secret`. Configure TURN allocation/bandwidth quotas, deny unsafe relay destinations, and protect the credential endpoint as above. Set `TURN_PROVIDER=coturn` (the default), `TURN_URLS`, `TURN_SHARED_SECRET`, `TURN_ALLOWED_ORIGIN` and `TURN_ISSUER_ENABLED=true` in server-side deployment settings (see [.env.example](.env.example)).

Never use `VITE_*` for secrets; for local development use a gitignored `.env.local`. Both providers issue one-hour credentials and rotate a minute before expiry; active sessions close and reconnect with a fresh relay. For local `npm run dev`, use the exact localhost origin; `npm run preview` needs its own allowed origin. Responses are not cacheable.

Optionally set `TURN_SIGNAL_HOST`, `TURN_SIGNAL_PORT` and `TURN_SIGNAL_PATH` to a self-hosted TLS PeerJS service. The default hosted signaling service and TURN service still see transport IPs, connection identifiers and timing. Configure their access-log retention and abuse controls; the app does not provide network anonymity or guarantee infrastructure log deletion.

Only routing IDs appear in new invite links. They are independent random signaling addresses, not proof of identity. Upgraded clients receive new addresses and must share new links and verify again. Local contact aliases are not transmitted. Legacy invite metadata is discarded on import and old local contact records are minimized when loaded. Fonts use local/system fallbacks without third-party fetches.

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
| Network and metadata privacy | Relay-only mode is mandatory, runtime credentials are issued server-side, and new invite cards carry only a routing address. Deployment, real ICE-candidate verification, rate limits, TURN quotas and infrastructure log retention still require verification. |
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
├── public/
├── src/
│   ├── App.jsx                 # Application entry UI
│   ├── SecureChat.jsx            # Session, handshake and transfer orchestration
│   ├── AlfaRomeoUI.jsx           # Chat interface
│   ├── identity.js              # Device signing keys
│   ├── handshake.js             # Versioned signed handshake and transcript KDF
│   ├── ratchet.js               # Experimental message-key ratchet
│   ├── sessionTransport.js       # Bounded connection-bound packet queue
│   ├── peerConfig.js            # Runtime relay-only ICE configuration
│   ├── relayPolicy.js           # Relay configuration validation
│   ├── fileTransfer.js          # Encrypted file chunks and buffering
│   ├── localUser.js             # Device-local profile
│   ├── friendsStore.js          # Contacts and invitations
│   ├── trustStore.js            # Fingerprint pins
│   ├── *.test.js                 # Unit and security regression tests
│   └── index.css
├── api/turn-credentials.js     # Same-origin credential endpoint
├── server/turnCredentials.js   # Server-only Cloudflare/coturn credential issuer
├── .env.example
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
