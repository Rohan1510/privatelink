import process from "node:process";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { createTurnHandler } from "./server/turnCredentials.js";

// The same server-only endpoint is available in local development and preview.
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), "TURN_"), ...process.env };
  const handler = createTurnHandler(env);
  const install = (server) => { server.middlewares.use((req, res, next) => {
    if (req.url?.split("?")[0] === "/api/turn-credentials") return handler(req, res);
    next();
  }); };
  return { plugins: [react(), { name: "local-private-turn-issuer", configureServer: install, configurePreviewServer: install }] };
});
