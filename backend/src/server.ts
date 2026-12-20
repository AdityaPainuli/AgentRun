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
//
// Dot assistant layer (shapes in contracts.ts):
//   POST   /v1/turns                { requestId, text, source, location? } -> Turn (202 while working)
//   GET    /v1/turns?active=1                                             -> { turns: Turn[] } newest first
//   GET    /v1/turns/:id                                                  -> Turn
//   POST   /v1/turns/:id/answer     { questionId, optionId?, text? }      -> Turn
//   POST   /v1/turns/:id/confirm    { actionId, decision, editedMessage? } -> Turn
//   POST   /v1/turns/:id/cancel                                           -> Turn
//   POST   /v1/turns/:id/remember   { proposalId, accept }                -> Turn
//   GET    /v1/memory                                                     -> { items: MemoryItem[] }
//   POST   /v1/memory               { kind, title, detail?, data? }       -> MemoryItem
//   PATCH  /v1/memory/:id           { title?, detail?, data? }            -> MemoryItem
//   DELETE /v1/memory/:id                                                 -> { ok: true }

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { config } from "./config.ts";
import { Db } from "./db.ts";
import { Mobilerun, MobilerunError, type PhoneApi } from "./mobilerun.ts";
import { Agent, type AgentOptions, type User } from "./agent.ts";
import type { Contact } from "./intent.ts";
import { ERRAND_KINDS, NEEDS_CITY, type ErrandKind } from "./errands.ts";
import { cityFor } from "./cities.ts";
import type { ContactFinder, Llm, TurnSource } from "./contracts.ts";
import { SqliteMemoryStore, validateMemoryInput, validateMemoryPatch } from "./memory.ts";
import { WhatsAppContactFinder } from "./contacts.ts";
import { Brain } from "./brain.ts";
import { AnthropicLlm } from "./llm.ts";
import { TurnEngine, TurnError } from "./turns.ts";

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

const TURN_SOURCES: TurnSource[] = ["app", "lock_screen", "earbud"];

const optStr = (v: unknown, field: string, max: number): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length > max) throw new HttpError(400, "bad_request", `${field} must be text up to ${max} characters.`);
  return v;
};

function locationFrom(v: unknown): { latitude: number; longitude: number } | undefined {
  if (v === undefined || v === null) return undefined;
  const { latitude, longitude } = v as { latitude?: unknown; longitude?: unknown };
  if (typeof latitude !== "number" || typeof longitude !== "number" || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new HttpError(400, "bad_location", "location needs numeric latitude and longitude.");
  }
  return { latitude, longitude };
}

/** Wraps a validator that throws plain Errors so its message comes back as a 400. */
function valid<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new HttpError(400, "bad_request", e instanceof Error ? e.message : "Invalid request.");
  }
}

export interface ServerDeps {
  /** null forces the rule planner; omitted uses ANTHROPIC_API_KEY when set. */
  llm?: Llm | null;
  contacts?: ContactFinder;
  turnPollMs?: number;
}

export function buildServer(
  api: PhoneApi,
  db: Db,
  inviteCodes: string[],
  agentOpts: AgentOptions = { resumeTimeoutMs: config.resumeTimeoutMs, idleTimeoutMinutes: config.idleTimeoutMinutes },
  deps: ServerDeps = {},
) {
  const agent = new Agent(api, db, agentOpts);
  const memory = new SqliteMemoryStore(db);
  const llm = deps.llm !== undefined ? deps.llm : config.anthropicApiKey ? new AnthropicLlm(config.anthropicApiKey) : null;
  const turns = new TurnEngine({
    agent, db, memory,
    contacts: deps.contacts ?? new WhatsAppContactFinder(api),
    brain: new Brain(llm),
    pollMs: deps.turnPollMs,
  });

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
      const location = locationFrom(b.location);
      // City: what the user typed wins, otherwise worked out from their device's location.
      const typed = typeof b.city === "string" && b.city.trim() ? b.city.trim().slice(0, 60) : undefined;
      const city = typed ?? (location ? cityFor(location.latitude, location.longitude) ?? undefined : undefined);
      if (NEEDS_CITY.includes(kind) && !city) {
        throw new HttpError(400, "city_required", location
          ? "Couldn't tell your city from your location. Please name it."
          : "Share your location or name your city: sites can't detect the cloud phone's location.");
      }
      const r = agent.startErrand(user, str(b.requestId, "requestId", 100), kind, { query: str(b.query, "query", 300), city }, location);
      return send(r.status === "running" ? 202 : 200, { ...r, city: city ?? null, citySource: typed ? "typed" : city ? "device_location" : null });
    }

    const errand = p.match(/^\/v1\/errands\/([^/]+)$/);
    if (req.method === "GET" && errand) {
      const r = agent.errandResult(user, decodeURIComponent(errand[1]));
      if (!r) throw new HttpError(404, "not_found", "No such errand.");
      return send(200, r);
    }

    if (req.method === "GET" && p === "/v1/metrics") return send(200, { metrics: db.metrics(user.id) });

    if (p === "/v1/turns") {
      if (req.method === "GET") return send(200, { turns: turns.list(user, url.searchParams.get("active") === "1") });
      if (req.method === "POST") {
        const b = await readJson(req);
        const source = b.source as TurnSource;
        if (!TURN_SOURCES.includes(source)) throw new HttpError(400, "bad_source", `source must be one of ${TURN_SOURCES.join(", ")}.`);
        const turn = turns.create(user, {
          requestId: str(b.requestId, "requestId", 100),
          text: str(b.text, "text", 1000),
          source,
          location: locationFrom(b.location),
        });
        return send(turn.status === "planning" || turn.status === "running" ? 202 : 200, turn);
      }
    }

    const turnRoute = p.match(/^\/v1\/turns\/([^/]+)(?:\/(answer|confirm|cancel|remember))?$/);
    if (turnRoute) {
      const id = decodeURIComponent(turnRoute[1]);
      const op = turnRoute[2];
      if (req.method === "GET" && !op) return send(200, turns.get(user, id));
      if (req.method === "POST" && op === "answer") {
        const b = await readJson(req);
        return send(200, turns.answer(user, id, {
          questionId: str(b.questionId, "questionId", 100),
          optionId: optStr(b.optionId, "optionId", 100),
          text: optStr(b.text, "text", 300),
        }));
      }
      if (req.method === "POST" && op === "confirm") {
        const b = await readJson(req);
        if (b.decision !== "send" && b.decision !== "cancel") throw new HttpError(400, "bad_decision", "decision must be send or cancel.");
        return send(200, turns.confirm(user, id, {
          actionId: str(b.actionId, "actionId", 100),
          decision: b.decision,
          editedMessage: optStr(b.editedMessage, "editedMessage", 1000),
        }));
      }
      if (req.method === "POST" && op === "cancel") return send(200, turns.cancel(user, id));
      if (req.method === "POST" && op === "remember") {
        const b = await readJson(req);
        if (typeof b.accept !== "boolean") throw new HttpError(400, "bad_request", "accept must be true or false.");
        return send(200, turns.remember(user, id, { proposalId: str(b.proposalId, "proposalId", 100), accept: b.accept }));
      }
    }

    if (p === "/v1/memory") {
      if (req.method === "GET") return send(200, { items: memory.list(user.id) });
      if (req.method === "POST") {
        const b = await readJson(req);
        return send(201, valid(() => memory.add(user.id, validateMemoryInput(b))));
      }
    }

    const memRoute = p.match(/^\/v1\/memory\/([^/]+)$/);
    if (memRoute) {
      const id = decodeURIComponent(memRoute[1]);
      if (req.method === "PATCH") {
        const b = await readJson(req);
        const item = memory.update(user.id, id, valid(() => validateMemoryPatch(b)));
        if (!item) throw new HttpError(404, "not_found", "No such memory.");
        return send(200, item);
      }
      if (req.method === "DELETE") {
        if (!memory.remove(user.id, id)) throw new HttpError(404, "not_found", "No such memory.");
        return send(200, { ok: true });
      }
    }

    throw new HttpError(404, "not_found", "No such route.");
  }

  return createServer((req, res) => {
    route(req, res).catch((e) => {
      const [status, code, message] =
        e instanceof HttpError || e instanceof TurnError ? [e.status, e.code, e.message]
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
