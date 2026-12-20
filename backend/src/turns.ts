// Runs one spoken or typed request ("turn") from plan to result: plans it with the brain, resolves
// who a name means (memory first, then the cloud phone's WhatsApp), asks only when needed, and never
// sends without the user's explicit "send". Turns live in memory for 24 h; nothing here goes in the db
// except the exactly-once request rows the agent already keeps (status and reason only).

import { randomUUID } from "node:crypto";
import type {
  ContactFinder, ContactMatch, ConfirmRequest, MemoryItem, MemoryStore, Question, Turn, TurnSource, TurnStep,
} from "./contracts.ts";
import type { Agent, Location, User } from "./agent.ts";
import type { Db } from "./db.ts";
import { NEEDS_CITY, type ErrandKind } from "./errands.ts";
import { cityFor } from "./cities.ts";
import { toWaNumber } from "./intent.ts";
import { MobilerunError } from "./mobilerun.ts";
import type { Brain, PlanStep } from "./brain.ts";

export const TURN_TTL_MS = 24 * 3_600_000;
export const PENDING_TTL_MS = 10 * 60_000;

export class TurnError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface TurnDeps {
  agent: Agent;
  db: Db;
  memory: MemoryStore;
  contacts: ContactFinder;
  brain: Brain;
  now?: () => number;
  /** How often to check a running errand. */
  pollMs?: number;
}

export interface CreateTurn { requestId: string; text: string; source: TurnSource; location?: Location }

interface Person { name: string; phone: string; viaMemory: boolean }

type Pending =
  | { kind: "clarify" }
  | { kind: "contact"; alias: string; candidates: ContactMatch[]; tries: number }
  | { kind: "city" }
  | { kind: "confirm"; person: Person; alias: string };

interface Rec {
  user: User;
  turn: Turn;
  plan: PlanStep[];
  /** TurnStep ids for each plan step; send_message has two (find, send). */
  stepIds: string[][];
  index: number;
  location?: Location;
  clarifications: number;
  pending?: Pending;
  person?: Person;
  city?: string;
  errandId?: string;
  /** True from the user's "send" until the phone reports back. The send can't be called off then. */
  sending?: boolean;
  says: string[];
  usedPhone: boolean;
  prewarmed?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const ACTIVE = new Set(["planning", "needs_input", "needs_confirm", "running"]);
const FINAL = new Set(["done", "failed", "cancelled"]);
const MAY_NEED_PHONE = /\b(whats\s?app|message|msg|text|tell|send|price|cheapest|compare|ticket|show|comedy|movie|concert|event|medicine|tablet|track|order|delivery)\b/i;

const LOOKUP_TITLES: Record<ErrandKind, string> = {
  price_compare: "Compare prices",
  medicine_prices: "Check medicine prices",
  ticket_options: "Find shows and tickets",
  track_order: "Track your order",
};

const EXPIRED = "That timed out, so I cancelled it. Nothing was sent.";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class TurnEngine {
  private agent: Agent;
  private memory: MemoryStore;
  private contacts: ContactFinder;
  private brain: Brain;
  private now: () => number;
  private pollMs: number;
  private turns = new Map<string, Rec>();
  private byRequest = new Map<string, string>();
  /** Users whose phone this engine is using right now for a contact search. */
  private searching = new Set<string>();

  constructor(deps: TurnDeps) {
    this.agent = deps.agent;
    this.memory = deps.memory;
    this.contacts = deps.contacts;
    this.brain = deps.brain;
    this.now = deps.now ?? Date.now;
    this.pollMs = deps.pollMs ?? 1500;
  }

  // ---------- Public API ----------

  create(user: User, input: CreateTurn): Turn {
    this.sweep();
    const key = `${user.id}\u0000${input.requestId}`;
    const existing = this.byRequest.get(key);
    if (existing) return this.view(this.mustGet(user, existing));

    const t = this.now();
    const turn: Turn = {
      id: randomUUID(), requestId: input.requestId, source: input.source, text: input.text,
      status: "planning", say: "On it…", steps: [], createdAt: t, updatedAt: t,
    };
    const rec: Rec = { user, turn, plan: [], stepIds: [], index: 0, location: input.location, clarifications: 0, says: [], usedPhone: false };
    this.turns.set(turn.id, rec);
    this.byRequest.set(key, turn.id);
    // Waking takes ~30 s; start now so it overlaps planning and the user's confirm.
    if (MAY_NEED_PHONE.test(input.text)) this.prewarm(rec);
    void this.planAndRun(rec);
    return this.view(rec);
  }

  get(user: User, id: string): Turn {
    return this.view(this.mustGet(user, id));
  }

  list(user: User, activeOnly = false): Turn[] {
    this.sweep();
    const out: Turn[] = [];
    for (const rec of this.turns.values()) {
      if (rec.user.id !== user.id) continue;
      this.checkExpiry(rec);
      if (activeOnly && !ACTIVE.has(rec.turn.status)) continue;
      out.push(this.view(rec));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  answer(user: User, id: string, body: { questionId: string; optionId?: string; text?: string }): Turn {
    const rec = this.mustGet(user, id);
    const q = rec.turn.question;
    if (rec.turn.status !== "needs_input" || !q || !rec.pending) throw new TurnError(409, "no_question", "There's no question waiting on this request.");
    if (body.questionId !== q.id) throw new TurnError(409, "stale_question", "That question has already been answered.");
    const option = body.optionId !== undefined ? q.options.find((o) => o.id === body.optionId) : undefined;
    if (body.optionId !== undefined && !option) throw new TurnError(400, "bad_option", "That option isn't on the list.");
    const free = typeof body.text === "string" ? body.text.trim().slice(0, 300) : "";
    if (!option && !free) throw new TurnError(400, "bad_answer", "Pick an option or type an answer.");
    if (!option && !q.allowFreeText) throw new TurnError(400, "bad_answer", "Pick one of the options.");

    const pending = rec.pending;
    rec.pending = undefined;
    rec.turn.question = undefined;
    this.clearTimer(rec);
    this.update(rec, { status: "running", say: "Got it." });
    void this.guard(rec, () => this.onAnswer(rec, pending, option?.id, option ? option.label : free));
    return this.view(rec);
  }

  confirm(user: User, id: string, body: { actionId: string; decision: "send" | "cancel"; editedMessage?: string }): Turn {
    const rec = this.mustGet(user, id);
    const c = rec.turn.confirm;
    if (rec.turn.status !== "needs_confirm" || !c || rec.pending?.kind !== "confirm") throw new TurnError(409, "no_confirm", "There's nothing waiting for your OK on this request.");
    if (body.actionId !== c.actionId) throw new TurnError(409, "stale_action", "That action is no longer waiting.");
    if (body.decision !== "send" && body.decision !== "cancel") throw new TurnError(400, "bad_decision", "decision must be send or cancel.");
    if (body.decision === "cancel") return this.cancelRec(rec, "Cancelled. Nothing was sent.");
    // Keep the confirm waiting rather than racing a contact search on the same phone.
    if (this.phoneInUse(rec)) throw new TurnError(409, "busy", "Your cloud phone is busy with another request. Tap Send again in a moment.");

    let message = c.message;
    if (body.editedMessage !== undefined) {
      const edited = typeof body.editedMessage === "string" ? body.editedMessage.trim() : "";
      if (!edited || edited.length > 1000) throw new TurnError(400, "bad_message", "The edited message must be 1 to 1000 characters.");
      message = edited;
    }
    const pending = rec.pending;
    rec.pending = undefined;
    rec.turn.confirm = undefined;
    rec.sending = true;
    const sendStep = rec.turn.steps.find((st) => st.id === rec.stepIds[rec.index]?.[1]);
    if (sendStep) sendStep.detail = `“${message}”`;
    this.clearTimer(rec);
    this.update(rec, { status: "running", say: `Sending to ${pending.person.name}…` });
    void this.guard(rec, () => this.send(rec, pending.person, pending.alias, message));
    return this.view(rec);
  }

  cancel(user: User, id: string): Turn {
    const rec = this.mustGet(user, id);
    if (FINAL.has(rec.turn.status)) return this.view(rec);
    if (rec.sending) throw new TurnError(409, "already_sending", "It's already being sent, so it can't be stopped now.");
    return this.cancelRec(rec, "Cancelled.");
  }

  remember(user: User, id: string, body: { proposalId: string; accept: boolean }): Turn {
    const rec = this.mustGet(user, id);
    const p = rec.turn.remember;
    if (!p || p.id !== body.proposalId) throw new TurnError(409, "no_proposal", "There's nothing to remember on this request.");
    if (body.accept === true) {
      this.memory.add(user.id, { kind: p.kind, title: p.title, detail: p.detail, data: p.data, source: "learned" });
    }
    rec.turn.remember = undefined;
    this.update(rec, {});
    return this.view(rec);
  }

  // ---------- Flow ----------

  private async planAndRun(rec: Rec, clarification?: string) {
    await this.guard(rec, async () => {
      const userId = rec.user.id;
      const city = rec.location ? cityFor(rec.location.latitude, rec.location.longitude) ?? undefined : undefined;
      const relevant: MemoryItem[] = this.memory.relevant(userId, rec.turn.text, 8);
      const plan = await this.brain.plan(rec.turn.text, relevant, { city, clarification });
      if (FINAL.has(rec.turn.status)) return;

      if (plan.ask && !plan.steps.length) {
        if (++rec.clarifications > 2) return this.fail(rec, "unclear", "Sorry, I couldn't work out what you need.");
        rec.pending = { kind: "clarify" };
        return this.askQuestion(rec, plan.ask.prompt, plan.ask.options.map((label, i) => ({ id: `o${i + 1}`, label })), true);
      }
      if (!plan.steps.length) return this.finish(rec, "I'm not sure how to help with that yet.");

      rec.plan = plan.steps;
      rec.city = city;
      rec.turn.steps = [];
      rec.stepIds = plan.steps.map((s) => this.stepsFor(s).map((st) => {
        rec.turn.steps.push(st);
        return st.id;
      }));
      if (plan.steps.some((s) => s.skill === "send_message" || s.skill === "lookup")) this.prewarm(rec);
      this.update(rec, { status: "running", say: "Working on it…" });
      await this.runFrom(rec);
    });
  }

  private stepsFor(s: PlanStep): TurnStep[] {
    const id = () => randomUUID().slice(0, 8);
    switch (s.skill) {
      case "send_message":
        return [
          { id: id(), skill: "find_contact", title: `Find ${s.args.to}`, risk: "read_only", status: "pending" },
          { id: id(), skill: "send_message", title: "Send a WhatsApp message", detail: `“${s.args.message}”`, risk: "sends", status: "pending" },
        ];
      case "lookup":
        return [{ id: id(), skill: "lookup", title: LOOKUP_TITLES[s.args.kind], detail: s.args.query, risk: "read_only", status: "pending" }];
      case "remember":
        return [{ id: id(), skill: "remember", title: "Remember this", detail: s.args.title, risk: "read_only", status: "pending" }];
      case "answer":
        return [{ id: id(), skill: "answer", title: "Answer", risk: "read_only", status: "pending" }];
    }
  }

  /** Runs plan steps from rec.index until one needs the user, fails, or all are done. */
  private async runFrom(rec: Rec) {
    while (rec.index < rec.plan.length) {
      if (FINAL.has(rec.turn.status)) return;
      const step = rec.plan[rec.index];
      const paused = await this.runStep(rec, step);
      if (paused || FINAL.has(rec.turn.status)) return;
      rec.index++;
      rec.person = undefined;
    }
    this.finish(rec, rec.says.join(" ") || "Done.");
  }

  /** Returns true when the step is waiting on the user. */
  private async runStep(rec: Rec, step: PlanStep): Promise<boolean> {
    const ids = rec.stepIds[rec.index];
    switch (step.skill) {
      case "answer":
        this.setStep(rec, ids[0], "done");
        rec.says.push(step.args.text);
        return false;
      case "remember":
        this.memory.add(rec.user.id, { ...step.args, source: "user" });
        this.setStep(rec, ids[0], "done");
        rec.says.push(`Saved: ${step.args.title}.`);
        return false;
      case "lookup":
        return this.lookup(rec, step.args, ids[0]);
      case "send_message":
        return this.resolveAndConfirm(rec, step.args.to, step.args.message);
    }
  }

  private async resolveAndConfirm(rec: Rec, alias: string, message: string): Promise<boolean> {
    const [findId] = rec.stepIds[rec.index];
    if (!rec.person) {
      this.setStep(rec, findId, "active");
      const known = this.memory.findPeople(rec.user.id, alias).filter((m) => typeof m.data?.phone === "string" && toWaNumber(m.data.phone as string));
      if (known.length === 1) {
        const d = known[0].data!;
        rec.person = { name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : alias, phone: d.phone as string, viaMemory: true };
      } else {
        const asked = await this.searchPhone(rec, alias, alias, 1);
        if (asked || FINAL.has(rec.turn.status)) return true;
      }
    }
    return this.askConfirm(rec, rec.person!, alias, message);
  }

  /** Looks the name up in WhatsApp on the cloud phone. Returns true if it asked the user (or the turn ended). */
  private async searchPhone(rec: Rec, alias: string, name: string, tries: number): Promise<boolean> {
    const deviceId = rec.user.device_id;
    if (!deviceId) { this.fail(rec, "no_device", "Your cloud phone isn't set up yet. Nothing was sent."); return true; }
    if (this.phoneInUse(rec)) { this.fail(rec, "busy", "Your cloud phone is busy with another request. Nothing was sent."); return true; }
    this.update(rec, { status: "running", say: `Looking for ${name} on WhatsApp…` });
    this.searching.add(rec.user.id);
    rec.usedPhone = true;
    let res: Awaited<ReturnType<ContactFinder["find"]>>;
    try {
      await this.agent.wake(deviceId);
      res = await this.contacts.find(deviceId, name);
    } catch (e) {
      res = { status: "error", reason: e instanceof MobilerunError ? e.code : "error" };
    } finally {
      this.searching.delete(rec.user.id);
    }
    if (FINAL.has(rec.turn.status)) return true;
    if (res.status === "error") {
      console.error(`[turn ${rec.turn.id}] contact search: ${res.reason}`);
      const why = res.reason === "whatsapp_not_installed" ? "WhatsApp isn't installed on your cloud phone."
        : res.reason === "whatsapp_signed_out" ? "WhatsApp isn't signed in on your cloud phone."
        : "I couldn't search WhatsApp on your cloud phone.";
      this.fail(rec, `contact_search_failed:${res.reason}`, `${why} Nothing was sent.`);
      return true;
    }

    const withPhone = res.matches.filter((m) => m.phone && toWaNumber(m.phone));
    if (res.matches.length === 1 && withPhone.length === 1) {
      rec.person = { name: withPhone[0].name, phone: withPhone[0].phone!, viaMemory: false };
      return false;
    }
    rec.pending = { kind: "contact", alias, candidates: withPhone, tries };
    if (withPhone.length) {
      this.askQuestion(rec, `Which ${name}?`, withPhone.slice(0, 6).map((m, i) => ({ id: `c${i + 1}`, label: m.name, detail: m.lastChat })), true);
    } else {
      this.askQuestion(rec, `I couldn't find ${name}. Who is it?`, [], true);
    }
    return true;
  }

  private async onAnswer(rec: Rec, pending: Pending, optionId: string | undefined, answer: string) {
    if (pending.kind === "clarify") return this.planAndRun(rec, answer);
    if (pending.kind === "city") {
      rec.city = answer.slice(0, 60);
      return this.runFrom(rec);
    }
    if (pending.kind !== "contact") return;
    const step = rec.plan[rec.index];
    if (step?.skill !== "send_message") return;

    if (optionId) {
      const idx = Number(optionId.slice(1)) - 1;
      const picked = pending.candidates[idx];
      if (!picked?.phone) return this.fail(rec, "bad_option", "That option isn't available any more. Nothing was sent.");
      rec.person = { name: picked.name, phone: picked.phone, viaMemory: false };
    } else if (toWaNumber(answer) && /^[+\d\s()-]+$/.test(answer)) {
      rec.person = { name: pending.alias, phone: answer, viaMemory: false };
    } else {
      if (pending.tries >= 3) return this.fail(rec, "not_found", `I still couldn't find ${pending.alias}. Nothing was sent.`);
      const asked = await this.searchPhone(rec, pending.alias, answer, pending.tries + 1);
      if (asked || FINAL.has(rec.turn.status)) return;
    }
    this.askConfirm(rec, rec.person!, pending.alias, step.args.message);
  }

  private askConfirm(rec: Rec, person: Person, alias: string, message: string): boolean {
    const [findId, sendId] = rec.stepIds[rec.index];
    this.setStep(rec, findId, "done");
    this.setStep(rec, sendId, "active");
    const confirm: ConfirmRequest = {
      actionId: randomUUID(), skill: "send_message", app: "whatsapp",
      to: { name: person.name, phone: person.phone }, message,
      summary: `WhatsApp to ${person.name}: ${message}. Send it?`,
      expiresAt: this.now() + PENDING_TTL_MS,
    };
    rec.pending = { kind: "confirm", person, alias };
    rec.turn.confirm = confirm;
    this.update(rec, { status: "needs_confirm", say: confirm.summary });
    this.armTimer(rec);
    return true;
  }

  private async send(rec: Rec, person: Person, alias: string, message: string) {
    const [, sendId] = rec.stepIds[rec.index];
    let r: Awaited<ReturnType<Agent["whatsappSend"]>>;
    try {
      r = await this.agent.whatsappSend(rec.user, `${rec.turn.id}:send:${rec.index}`, { name: person.name, phone: person.phone }, message);
    } finally {
      rec.sending = false;
    }
    if (FINAL.has(rec.turn.status)) return;
    if (r.status === "sent" || r.status === "submitted_unconfirmed") {
      this.setStep(rec, sendId, "done");
      rec.says.push(r.status === "sent" ? `Sent to ${person.name}.` : r.say);
      if (!person.viaMemory) {
        rec.turn.remember = {
          id: randomUUID(), kind: "person", title: `${cap(alias)} → ${person.name}`, detail: "WhatsApp",
          data: { alias, name: person.name, phone: person.phone, app: "whatsapp" },
        };
      }
      rec.index++;
      rec.person = undefined;
      return this.runFrom(rec);
    }
    this.setStep(rec, sendId, "failed");
    this.fail(rec, r.reason ?? r.status, r.say);
  }

  private async lookup(rec: Rec, args: { kind: ErrandKind; query: string; city?: string }, stepId: string): Promise<boolean> {
    const city = args.city ?? rec.city;
    if (NEEDS_CITY.includes(args.kind) && !city) {
      rec.pending = { kind: "city" };
      this.askQuestion(rec, "Which city?", [], true);
      return true;
    }
    this.setStep(rec, stepId, "active");
    this.update(rec, { status: "running", say: `${LOOKUP_TITLES[args.kind]}…` });
    const requestId = `${rec.turn.id}:lookup:${rec.index}`;
    rec.errandId = requestId;
    let r = this.agent.startErrand(rec.user, requestId, args.kind, { query: args.query, city }, rec.location);
    while (r.status === "running") {
      await sleep(this.pollMs);
      if (FINAL.has(rec.turn.status)) return true;
      r = this.agent.errandResult(rec.user, requestId) ?? { ...r, status: "failed", reason: "expired" };
    }
    rec.errandId = undefined;
    if (FINAL.has(rec.turn.status)) return true;
    if (r.status === "completed") {
      this.setStep(rec, stepId, "done");
      const summary = r.summary ?? "Done.";
      rec.turn.result = { summary, output: r.output };
      rec.says.push(summary);
      return false;
    }
    this.setStep(rec, stepId, "failed");
    const reason = r.reason ?? r.status;
    const message =
      reason === "busy" ? "Your cloud phone is busy with another request. Try again in a minute."
      : reason === "no_device" ? "Your cloud phone isn't set up yet."
      : r.status === "timed_out" ? "That took too long, so I stopped."
      : "I couldn't finish that lookup.";
    this.fail(rec, reason, message);
    return true;
  }

  // ---------- State helpers ----------

  private askQuestion(rec: Rec, prompt: string, options: Question["options"], allowFreeText: boolean) {
    rec.turn.question = { id: randomUUID(), prompt, options, allowFreeText, expiresAt: this.now() + PENDING_TTL_MS };
    this.update(rec, { status: "needs_input", say: prompt });
    this.armTimer(rec);
  }

  private armTimer(rec: Rec) {
    this.clearTimer(rec);
    const waitingOn = rec.turn.question?.id ?? rec.turn.confirm?.actionId;
    rec.timer = setTimeout(() => {
      if ((rec.turn.question?.id ?? rec.turn.confirm?.actionId) === waitingOn) this.cancelRec(rec, EXPIRED);
    }, PENDING_TTL_MS);
    rec.timer.unref?.();
  }

  private clearTimer(rec: Rec) {
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = undefined;
  }

  /** A question or confirm left too long cancels the turn; nothing is sent. */
  private checkExpiry(rec: Rec) {
    const expiresAt = rec.turn.question?.expiresAt ?? rec.turn.confirm?.expiresAt;
    if (expiresAt !== undefined && this.now() >= expiresAt) this.cancelRec(rec, EXPIRED);
  }

  /** True while this engine has the user's phone busy for another turn: a contact search, a send or a lookup. */
  private phoneInUse(rec: Rec): boolean {
    if (this.searching.has(rec.user.id)) return true;
    for (const other of this.turns.values()) {
      if (other !== rec && other.user.id === rec.user.id && (other.sending || other.errandId)) return true;
    }
    return false;
  }

  /** Stops the phone after a contact search that didn't lead to a send, unless another turn is using it. */
  private parkPhone(rec: Rec) {
    const deviceId = rec.user.device_id;
    if (!rec.usedPhone || rec.errandId || !deviceId || this.searching.has(rec.user.id)) return;
    for (const other of this.turns.values()) {
      if (other !== rec && other.user.id === rec.user.id && other.turn.status === "running") return;
    }
    void this.agent.stopQuietly(deviceId);
  }

  private cancelRec(rec: Rec, say: string): Turn {
    this.clearTimer(rec);
    rec.pending = undefined;
    rec.turn.question = undefined;
    rec.turn.confirm = undefined;
    for (const s of rec.turn.steps) if (s.status === "pending" || s.status === "active") s.status = "skipped";
    if (rec.errandId) {
      // agent.ts has no errand cancel yet; use it once it exists. Until then the result is ignored.
      const agent = this.agent as Agent & { cancelErrand?: (user: User, requestId: string) => unknown };
      try { agent.cancelErrand?.(rec.user, rec.errandId); } catch { /* best effort */ }
    } else {
      this.parkPhone(rec);
    }
    this.update(rec, { status: "cancelled", say });
    return this.view(rec);
  }

  private finish(rec: Rec, say: string) {
    this.clearTimer(rec);
    this.update(rec, { status: "done", say });
  }

  private fail(rec: Rec, code: string, message: string) {
    this.clearTimer(rec);
    rec.pending = undefined;
    rec.turn.question = undefined;
    rec.turn.confirm = undefined;
    for (const s of rec.turn.steps) if (s.status === "pending") s.status = "skipped";
    else if (s.status === "active") s.status = "failed";
    rec.turn.error = { code, message };
    this.parkPhone(rec);
    this.update(rec, { status: "failed", say: message });
  }

  private async guard(rec: Rec, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      if (FINAL.has(rec.turn.status)) return;
      const code = e instanceof MobilerunError ? e.code : "internal_error";
      console.error(`[turn ${rec.turn.id}] ${code}`);
      this.fail(rec, code, "Something went wrong. Nothing was sent.");
    }
  }

  private setStep(rec: Rec, id: string | undefined, status: TurnStep["status"]) {
    const s = rec.turn.steps.find((x) => x.id === id);
    if (s) s.status = status;
  }

  private update(rec: Rec, patch: Partial<Pick<Turn, "status" | "say">>) {
    Object.assign(rec.turn, patch);
    rec.turn.updatedAt = this.now();
  }

  private prewarm(rec: Rec) {
    if (rec.prewarmed) return;
    rec.prewarmed = true;
    this.agent.prewarm(rec.user);
  }

  private mustGet(user: User, id: string): Rec {
    const rec = this.turns.get(id);
    if (!rec || rec.user.id !== user.id) throw new TurnError(404, "not_found", "No such request.");
    // The latest device ID matters (the phone may have been set up since the turn started).
    rec.user = user;
    this.checkExpiry(rec);
    return rec;
  }

  private view(rec: Rec): Turn {
    return structuredClone(rec.turn);
  }

  private sweep() {
    const cutoff = this.now() - TURN_TTL_MS;
    for (const [id, rec] of this.turns) {
      if (rec.turn.updatedAt >= cutoff) continue;
      this.clearTimer(rec);
      this.turns.delete(id);
      this.byRequest.delete(`${rec.user.id}\u0000${rec.turn.requestId}`);
    }
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
