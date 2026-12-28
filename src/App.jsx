import React, { useCallback, useState } from "react";
import SecureChat from "./SecureChat";
import { getLocalUser, setLocalDisplayName } from "./localUser";
import { useTheme } from "./useTheme";
import { loadRelayConfig } from "./peerConfig";

export default function App() {
  useTheme();
  const [user, setUser] = useState(() => getLocalUser());
  const handleRename = useCallback((name) => setUser(setLocalDisplayName(name)), []);
  const [code, setCode] = useState("");
  const [relay, setRelay] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function unlock(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const config = await loadRelayConfig({ accessCode: code.trim() });
      setRelay({ config, accessCode: code.trim() });
      setCode("");
    } catch {
      setError("Private relay unavailable. Check the relay access code or deployment configuration.");
    } finally {
      setBusy(false);
    }
  }

  if (!relay) return (
    <main className="min-h-screen grid place-items-center p-6">
      <form className="w-full max-w-sm space-y-4" onSubmit={unlock}>
        <h1 className="text-2xl font-bold">PrivateLink</h1>
        <p>Enter the relay access code shared by your deployment owner. This is not the Cloudflare API key.</p>
        <label className="block" htmlFor="relay-code">Relay access code</label>
        <input id="relay-code" type="password" className="field w-full" autoComplete="off"
          autoCapitalize="none" spellCheck={false} maxLength={64} value={code} onChange={e => setCode(e.target.value)} disabled={busy} required />
        <button className="btn-accent w-full" disabled={busy || !/^[0-9a-f]{64}$/i.test(code.trim())}>
          {busy ? "Connecting to relay…" : "Unlock private relay"}
        </button>
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );

  return (
    <div key="chat-screen" className="fade-in w-full min-h-screen">
      <SecureChat user={user} onRename={handleRename} initialRelay={relay.config} accessCode={relay.accessCode} />
    </div>
  );
}
