import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("the chat screen hides presented keys and all chat content until verification", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: "custom" });
  try {
    const { default: UI } = await server.ssrLoadModule("/src/AlfaRomeoUI.jsx");
    const own = "ABCD E123 0123 4567 89AB CDEF 0123 4567";
    const remote = "0000 1111 2222 3333 4444 5555 6666 7777";
    const props = {
      myId: "pl-alice", peerId: "pl-bob", localFingerprint: own,
      fingerprint: own + " ↔ " + remote, ratchetEpoch: 1,
      messages: [{ id: "test-message", from: "peer", text: "SYNTHETIC_MESSAGE" }],
      fileTransfers: [{ transferId: "test-file", name: "SYNTHETIC_FILE", direction: "incoming", status: "offered", progress: 0 }],
      input: "test", friends: [{ id: "pl-bob", displayName: "Bob", fingerprint: remote }],
      user: { displayName: "Alice" }
    };
    const render = (status, trust) => renderToStaticMarkup(React.createElement(UI, { ...props, status, trust }));
    for (const trust of ["unverified", "changed"]) {
      const html = render("verification_required", trust);
      assert.match(html, /independent-fingerprint/);
      assert.match(html, /CHAT LOCKED UNTIL PEER VERIFICATION/);
      assert.ok(html.includes(own));
      assert.ok(!html.includes(remote));
      assert.ok(!html.includes("SYNTHETIC_MESSAGE"));
      assert.ok(!html.includes("SYNTHETIC_FILE"));
      assert.match(html, /<button[^>]*disabled=""[^>]*title="Dispatch Message"/);
      if (trust === "changed") assert.match(html, /Verify changed identity/);
    }
    const verified = render("secure", "verified");
    assert.ok(!verified.includes("independent-fingerprint"));
    assert.ok(verified.includes(remote));
    assert.ok(verified.includes("SYNTHETIC_MESSAGE"));
    assert.ok(verified.includes("SYNTHETIC_FILE"));
    const inconsistent = render("secure", "unverified");
    assert.ok(!inconsistent.includes("SYNTHETIC_MESSAGE"));
    assert.ok(!inconsistent.includes(remote));
  } finally {
    await server.close();
  }
});
