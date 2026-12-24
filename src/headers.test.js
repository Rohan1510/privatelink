import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
const site = config.headers.find(rule => rule.source === "/(.*)");
const headers = new Map(site.headers.map(({ key, value }) => [key.toLowerCase(), value]));

function sources(directive) {
  const rules = headers.get("content-security-policy").split(";").map(rule => rule.trim().split(/\s+/));
  const matches = rules.filter(([name]) => name === directive);
  assert.equal(matches.length, 1, `Expected exactly one ${directive} directive`);
  return matches[0].slice(1);
}

test("all routes deny framing and preserve privacy and MIME protections", () => {
  assert.deepEqual(sources("frame-ancestors"), ["'none'"]);
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
});

test("the response CSP denies by default and limits assets to the app origin", () => {
  for (const name of ["default-src", "base-uri", "object-src", "form-action", "frame-src", "worker-src", "script-src-attr"]) {
    assert.deepEqual(sources(name), ["'none'"], name);
  }
  for (const name of ["style-src", "img-src", "font-src"]) {
    assert.deepEqual(sources(name), ["'self'"], name);
  }
});

test("only the hashed loader can initiate script loading", () => {
  const loader = 'const app = document.createElement("script"); app.type = "module"; app.src = "/assets/app.js"; document.head.append(app);';
  const hash = createHash("sha256").update(loader).digest("base64");
  assert.deepEqual(sources("script-src"), [`'sha256-${hash}'`, "'strict-dynamic'"]);
});

test("the only external connections allowed are HTTPS and WSS to PeerJS Cloud", () => {
  assert.deepEqual(sources("connect-src"), ["'self'", "https://0.peerjs.com", "wss://0.peerjs.com"]);
});
