// HTTP API for any client (Android app or web). Plain node:http, no framework.
//
//   POST   /v1/auth                 { inviteCode }                        -> { token }
//   GET    /v1/device                                                     -> { device }
//   POST   /v1/device               { confirm: true }                     -> creates the user's cloud phone
//   POST   /v1/device/prewarm                                             -> starts waking it, returns at once
//   POST   /v1/device/stop                                                -> parks it
//   POST   /v1/device/link-session  { origin }                            -> wakes it, returns a stream token for WhatsApp linking
//   DELETE /v1/device               { confirm: true }                     -> erases it
//   POST   /v1/intents/parse        { utterance, contacts[] }             -> read-back, or why not
//   POST   /v1/actions/whatsapp-send { requestId, contact, text, confirmed: true }
//   GET    /v1/actions/:requestId                                         -> stored outcome
//   POST   /v1/errands              { requestId, kind, query, city?, location? } -> starts a read-only errand (202)
//   GET    /v1/errands/:requestId                                         -> running, or the result
//   GET    /v1/metrics                                                    -> counts, timings, estimated minutes

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { config } from "./config.ts";
import { Db } from "./db.ts";
import { Mobilerun, MobilerunError, type PhoneApi } from "./mobilerun.ts";
import { Agent, type AgentOptions, type User } from "./agent.ts";
import type { Contact } from "./intent.ts";
import { ERRAND_KINDS, type ErrandKind } from "./errands.ts";

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, "too_large", "Request body too large.");
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch { /* fall through */ }
  throw new HttpError(400, "bad_json", "Body must be a JSON object.");
}

const str = (v: unknown, field: string, max = 500): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new HttpError(400, "bad_request", `${field} is required.`);
  return v.trim();
};

function contactsFrom(v: unknown): Contact[] {
  if (!Array.isArray(v) || v.length > 3) throw new HttpError(400, "bad_request", "contacts must be a list of up to 3.");
  return v.map((c, i) => ({ name: str(c?.name, `contacts[${i}].name`, 80), phone: str(c?.phone, `contacts[${i}].phone`, 32) }));
}

export function buildServer(api: PhoneApi, db: Db, inviteCodes: string[], agentOpts: AgentOptions = { resumeTimeoutMs: config.resumeTimeoutMs, idleTimeoutMinutes: config.idleTimeoutMinutes }) {
  const agent = new Agent(api, db, agentOpts);

  const auth = (req: IncomingMessage): User => {
    const m = (req.headers.authorization ?? "").match(/^Bearer\s+(.+)$/);
    const user = m ? db.userByTokenHash(hash(m[1].trim())) : undefined;
    if (!user) throw new HttpError(401, "unauthorized", "Sign in again.");
    return user;
  };

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://local");
    const p = url.pathname;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && p === "/health") return send(200, { ok: true });

    if (req.method === "POST" && p === "/v1/auth") {
      const code = str((await readJson(req)).inviteCode, "inviteCode", 100);
      if (!inviteCodes.includes(code) || db.inviteUsed(code)) throw new HttpError(403, "invalid_invite", "That invite code isn't valid.");
      const token = randomBytes(32).toString("base64url");
      db.createUser(randomUUID(), hash(token), code);
      return send(201, { token });
    }

    const user = auth(req);

    if (p === "/v1/device") {
      if (req.method === "GET") return send(200, { device: user.device_id ? await api.getDevice(user.device_id) : null });
      if (req.method === "POST") {
        if ((await readJson(req)).confirm !== true) throw new HttpError(400, "confirm_required", "Creating a cloud phone costs phone minutes. Send confirm: true.");
        return send(201, { device: await agent.provision(user) });
      }
      if (req.method === "DELETE") {
        if ((await readJson(req)).confirm !== true) throw new HttpError(400, "confirm_required", "This erases the cloud phone and its WhatsApp link. Send confirm: true.");
        if (user.device_id) await api.deleteDevice(user.device_id);
        db.setDevice(user.id, null);
        return send(200, { deleted: true });
      }
    }

    if (req.method === "POST" && p === "/v1/device/prewarm") {
      agent.prewarm(user);
      return send(202, { waking: !!user.device_id });
    }

    if (req.method === "POST" && p === "/v1/device/stop") {
      if (!user.device_id) throw new HttpError(404, "no_device", "No cloud phone yet.");
      await agent.stopQuietly(user.device_id);
      return send(202, { stopping: true });
    }

    if (req.method === "POST" && p === "/v1/device/link-session") {
      if (!user.device_id) throw new HttpError(404, "no_device", "No cloud phone yet.");
      const origin = str((await readJson(req)).origin, "origin", 200);
      if (!/^https?:\/\/[^/]+$/.test(origin)) throw new HttpError(400, "bad_origin", "origin must look like https://example.com");
      await agent.wake(user.device_id);
      const t = await api.createStreamToken(user.device_id, origin, 300);
      return send(201, { streamUrl: `wss://api.mobilerun.ai/v1/devices/${user.device_id}/stream`, token: t.key, expiresAt: t.expiresAt });
    }

    if (req.method === "POST" && p === "/v1/intents/parse") {
      const b = await readJson(req);
      const result = agent.parse(str(b.utterance, "utterance", 500), contactsFrom(b.contacts));
      // Waking early hides most of the ~30 s resume behind the read-back and the user's "Send".
      if (result.ok) agent.prewarm(user);
      return send(200, result);
    }

    if (req.method === "POST" && p === "/v1/actions/whatsapp-send") {
      const b = await readJson(req);
      if (b.confirmed !== true) throw new HttpError(400, "not_confirmed", "Only send after the user says Send.");
      const requestId = str(b.requestId, "requestId", 100);
      const [contact] = contactsFrom([b.contact]);
      const text = str(b.text, "text", 1000);
      return send(200, await agent.whatsappSend(user, requestId, contact, text));
    }

    const action = p.match(/^\/v1\/actions\/([^/]+)$/);
    if (req.method === "GET" && action) {
      const r = db.getRequest(decodeURIComponent(action[1]), user.id);
      if (!r) throw new HttpError(404, "not_found", "No such request.");
      return send(200, { requestId: r.request_id, status: r.status, reason: r.reason });
    }

    if (req.method === "POST" && p === "/v1/errands") {
      const b = await readJson(req);
      const kind = b.kind as ErrandKind;
      if (!ERRAND_KINDS.includes(kind)) throw new HttpError(400, "bad_kind", `kind must be one of ${ERRAND_KINDS.join(", ")}.`);
      const loc = b.location as { latitude?: unknown; longitude?: unknown } | undefined;
      let location: { latitude: number; longitude: number } | undefined;
      if (loc !== undefined) {
        const { latitude, longitude } = loc ?? {};
        if (typeof latitude !== "number" || typeof longitude !== "number" || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
          throw new HttpError(400, "bad_location", "location needs numeric latitude and longitude.");
        }
        location = { latitude, longitude };
      }
      const r = agent.startErrand(user, str(b.requestId, "requestId", 100), kind,
        { query: str(b.query, "query", 300), city: typeof b.city === "string" ? b.city.slice(0, 60) : undefined }, location);
      return send(r.status === "running" ? 202 : 200, r);
    }

    const errand = p.match(/^\/v1\/errands\/([^/]+)$/);
    if (req.method === "GET" && errand) {
      const r = agent.errandResult(user, decodeURIComponent(errand[1]));
      if (!r) throw new HttpError(404, "not_found", "No such errand.");
      return send(200, r);
    }

    if (req.method === "GET" && p === "/v1/metrics") return send(200, { metrics: db.metrics(user.id) });

    throw new HttpError(404, "not_found", "No such route.");
  }

  return createServer((req, res) => {
    route(req, res).catch((e) => {
      const [status, code, message] =
        e instanceof HttpError ? [e.status, e.code, e.message]
        : e instanceof MobilerunError ? [502, e.code, e.message]
        : [500, "internal_error", "Something went wrong."];
      if (status >= 500) console.error(`[${code}]`, e instanceof Error ? e.message : e);
      if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code, message } }));
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new Db(config.dbPath);
  const server = buildServer(new Mobilerun(config.mobilerunApiKey, config.mobilerunBaseUrl), db, config.inviteCodes);
  server.listen(config.port, "127.0.0.1", () => console.log(`AgentRun backend on http://127.0.0.1:${config.port}`));
}
