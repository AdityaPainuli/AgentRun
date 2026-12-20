import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The backend runs on 8787 (override with BACKEND_URL). Proxying /v1 keeps the web app on one origin, so no CORS setup is needed.
const backend = process.env.BACKEND_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/v1": backend, "/health": backend },
  },
});
