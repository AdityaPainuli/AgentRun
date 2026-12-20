import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Node global, typed here so the web build doesn't need @types/node.
declare const process: { env: Record<string, string | undefined> };

// The backend runs on 8787 (override with BACKEND_URL). Proxying /v1 keeps the web app on one origin, so no CORS setup is needed.
const backend = process.env.BACKEND_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Lets a tunnel (ngrok) reach the dev server so the app can be tested on a phone over https.
    allowedHosts: [".ngrok-free.app", ".ngrok.app", ".ngrok.io"],
    proxy: { "/v1": backend, "/health": backend },
  },
});
