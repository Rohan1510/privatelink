import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { preview } from "vite";

// Vite preview serves dist with the same site-wide headers configured for Vercel.
const server = await preview({ preview: { host: "127.0.0.1", port: 0, open: false } });
try {
  const response = await fetch(`http://127.0.0.1:${server.httpServer.address().port}/`);
  assert.equal(response.status, 200, "Could not load the built index.html");
  const policy = response.headers.get("content-security-policy");
  assert.ok(policy, "Missing Content-Security-Policy response header");
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/i);
  assert.match(policy, /(?:^|;)\s*frame-ancestors\s+'none'\s*(?:;|$)/i);
  assert.equal(response.headers.get("x-frame-options"), "DENY");

  const html = await response.text();
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, "Expected exactly one startup script");
  const hash = createHash("sha256").update(scripts[0][1]).digest("base64");
  const directives = policy.split(";").map(rule => rule.trim());
  assert.ok(
    directives.includes(`script-src 'sha256-${hash}' 'strict-dynamic'`),
    "The CSP does not authorize the built startup script"
  );
} finally {
  await server.close();
}
