import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Reads KEY=value lines from backend/.env. Values are trimmed, so a stray space can't break the key. */
function loadEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const file = loadEnvFile(resolve(root, ".env"));
const env = (k: string, d = "") => (process.env[k] ?? file[k] ?? d).trim();

export const config = {
  mobilerunApiKey: env("MOBILERUN_API_KEY"),
  mobilerunBaseUrl: env("MOBILERUN_BASE_URL", "https://api.mobilerun.ai/v1"),
  /** Optional. Without it, Dot plans requests with simple rules instead of the model. */
  anthropicApiKey: env("ANTHROPIC_API_KEY"),
  port: Number(env("PORT", "8787")),
  dbPath: resolve(root, env("DB_PATH", "./data/agentrun.db")),
  inviteCodes: env("INVITE_CODES").split(",").map((s) => s.trim()).filter(Boolean),
  /** Stopped phones wake in ~30 s; anything past this is treated as a failed wake. */
  resumeTimeoutMs: 120_000,
  idleTimeoutMinutes: 5,
};
