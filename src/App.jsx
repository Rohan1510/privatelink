import React, { useCallback, useState } from "react";
import SecureChat from "./SecureChat";
import { getLocalUser, setLocalDisplayName } from "./localUser";
import { useTheme } from "./useTheme";

export default function App() {
  useTheme();

  // Device-local identity: no accounts, no sign-in, no remote auth provider.
  const [user, setUser] = useState(() => getLocalUser());
  const handleRename = useCallback((name) => setUser(setLocalDisplayName(name)), []);

  return (
    <div key="chat-screen" className="fade-in w-full min-h-screen">
      <SecureChat user={user} onRename={handleRename} />
    </div>
  );
}
