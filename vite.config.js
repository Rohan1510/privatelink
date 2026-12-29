import { createHash } from "node:crypto";
import { defineConfig, loadEnv } from "vite";
import { createTurnHandler } from "./server/turnCredentials.js";
import react from "@vitejs/plugin-react";
import vercel from "./vercel.json";

const siteHeaders = Object.fromEntries(
  vercel.headers.find(rule => rule.source === "/(.*)").headers.map(({ key, value }) => [key, value])
);

// Vercel sends a static CSP. Keep the trusted loader identical across builds.
const bootstrap = 'const app = document.createElement("script"); app.type = "module"; app.src = "/assets/app.js"; document.head.append(app);';
const strictCsp = {
  name: "strict-csp",
  apply: "build",
  transformIndexHtml(html) {
    const hash = createHash("sha256").update(bootstrap).digest("base64");
    if (!siteHeaders["Content-Security-Policy"].includes(`'sha256-${hash}'`)) {
      throw new Error("The loader hash in vercel.json is out of date");
    }
    const entry = /<script\b[^>]*\bsrc="\/assets\/app\.js"[^>]*><\/script>/;
    if (!entry.test(html)) throw new Error("Missing production app entry script");
    return html.replace(entry, `<script>${bootstrap}</script>`);
  },
};

function serveTurnCredentials({ config, middlewares }) {
  const env = loadEnv(config.mode, config.envDir, "TURN_");
  middlewares.use("/api/turn-credentials", createTurnHandler(env));
}

export default defineConfig({
  plugins: [react(), strictCsp, {
    name: "turn-credentials",
    configureServer: serveTurnCredentials,
    configurePreviewServer: serveTurnCredentials,
  }],
  build: {
    rollupOptions: { output: { entryFileNames: "assets/app.js" } },
  },
  preview: { headers: siteHeaders },
});
