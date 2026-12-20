import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { Agent, type User } from "../src/agent.ts";
import { Brain, rulePlan, validateStep } from "../src/brain.ts";
import { TurnEngine, PENDING_TTL_MS, TurnError } from "../src/turns.ts";
import type { ContactFinder, ContactMatch, Llm, MemoryItem, MemoryStore, Turn } from "../src/contracts.ts";
import { sleep } from "../src/mobilerun.ts";
import { FakePhone, chatScreen } from "./fake-phone.ts";

class FakeMemory implements MemoryStore {
  items: (MemoryItem & { userId: string })[] = [];
  private n = 0;
  list(userId: string) { return this.items.filter((i) => i.userId === userId); }
  get(userId: string, id: string) { return this.list(userId).find((i) => i.id === id); }
  add(userId: string, item: Omit<MemoryItem, "id" | "createdAt" | "updatedAt">) {
    const m = { ...item, id: `m${++this.n}`, createdAt: 0, updatedAt: 0, userId };
    this.items.push(m);
    return m;
  }
  update() { return undefined; }
  remove() { return false; }
  findPeople(userId: string, spoken: string) {
    const q = spoken.toLowerCase().trim();
    return this.list(userId).filter((i) => i.kind === "person" &&
      [i.data?.alias, i.data?.name].some((v) => typeof v === "string" && v.toLowerCase().split(" ").includes(q)));
  }
  relevant(userId: string) { return this.list(userId).slice(0, 8); }
}

class FakeContacts implements ContactFinder {
  matches: Record<string, ContactMatch[]> = {};
  searches: string[] = [];
  async find(_deviceId: string, name: string) {
    this.searches.push(name);
    return { status: "ok" as const, matches: this.matches[name.toLowerCase()] ?? [] };
  }
}

const user: User = { id: "u1", device_id: "dev-1" };
const msg = "I'll be there in 5 minutes";

function setup(opts: { llm?: Llm; now?: () => number } = {}) {
  const phone = new FakePhone();
  const db = new Db(":memory:");
  const agent = new Agent(phone, db, { resumeTimeoutMs: 2000, idleTimeoutMinutes: 5, taskPollMs: 5, send: { settleMs: 0, confirmMs: 50, pollMs: 5 } });
  const memory = new FakeMemory();
  const contacts = new FakeContacts();
  const engine = new TurnEngine({ agent, db, memory, contacts, brain: new Brain(opts.llm ?? null), now: opts.now, pollMs: 5 });
  return { phone, db, agent, memory, contacts, engine };
}

function chatFor(phone: FakePhone, header: string, text: string) {
  phone.screens = [chatScreen({ header, composerText: text })];
  phone.afterTap = [chatScreen({ header, bubbles: [{ text, status: "Sent" }] })];
}

async function until(engine: TurnEngine, id: string, ok: (t: Turn) => boolean): Promise<Turn> {
  for (let i = 0; i < 400; i++) {
    const t = engine.get(user, id);
    if (ok(t)) return t;
    await sleep(5);
  }
  throw new Error(`turn never reached the expected state: ${engine.get(user, id).status}`);
}
const settled = (t: Turn) => t.status !== "planning" && t.status !== "running";

// ---------- Brain ----------

test("rule planner routes messages, lookups and remember", () => {
  const send = rulePlan("message Kabir I'll be there in 5 minutes", []);
  assert.deepEqual(send.steps, [{ skill: "send_message", args: { to: "Kabir", message: msg } }]);
  assert.deepEqual(rulePlan("WhatsApp mom that I'm running late", []).steps[0].args, { to: "mom", message: "I'm running late" });
  assert.deepEqual(rulePlan("tell Kabir Singh I'm here", [
    { id: "m", kind: "person", title: "x", data: { alias: "Kabir Singh" }, source: "user", createdAt: 0, updatedAt: 0 },
  ]).steps[0].args, { to: "Kabir Singh", message: "I'm here" });

  const shows = rulePlan("comedy shows in Delhi tonight", []).steps[0];
  assert.equal(shows.skill, "lookup");
  assert.deepEqual(shows.args, { kind: "ticket_options", query: "comedy shows tonight", city: "Delhi" });
  assert.equal((rulePlan("cheapest iPhone 17 price", []).steps[0].args as any).kind, "price_compare");
  assert.equal((rulePlan("price of Dolo 650", []).steps[0].args as any).kind, "medicine_prices");
  assert.equal((rulePlan("track my Amazon order", []).steps[0].args as any).kind, "track_order");
  assert.equal((rulePlan("find a movie", [], { city: "Pune" }).steps[0].args as any).city, "Pune");

  const rem = rulePlan("remember that I'm vegetarian", []).steps[0];
  assert.deepEqual(rem, { skill: "remember", args: { kind: "preference", title: "I'm vegetarian" } });
  assert.equal((rulePlan("remember to always ask before spending", []).steps[0].args as any).kind, "rule");

  assert.equal(rulePlan("message Kabir", []).ask?.prompt, "What should I say to Kabir?");
  assert.equal(rulePlan("what's up", []).steps[0].skill, "answer");
});

test("LLM planner keeps valid steps, drops bad ones, caps at 3", async () => {
  const calls: any[] = [];
  const llm: Llm = {
    async call(req) {
      calls.push(req);
      return {
        stopReason: "tool_use",
        content: [
          { type: "tool_use", name: "send_message", input: { to: "Kabir", message: msg } },
          { type: "tool_use", name: "send_message", input: { to: "", message: "x" } },
          { type: "tool_use", name: "lookup", input: { kind: "buy_stuff", query: "x" } },
          { type: "tool_use", name: "delete_everything", input: {} },
          { type: "tool_use", name: "lookup", input: { kind: "ticket_options", query: "comedy", city: "Delhi" } },
          { type: "tool_use", name: "answer", input: { text: "ok" } },
          { type: "tool_use", name: "answer", input: { text: "too many" } },
        ],
      };
    },
  };
  const plan = await new Brain(llm).plan("message Kabir I will be there in 5 minutes", []);
  assert.deepEqual(plan.steps.map((s) => s.skill), ["send_message", "lookup", "answer"]);
  assert.equal(calls[0].tools.length, 5);
  assert.match(calls[0].system, /first person/);

  const ask = await new Brain({ async call() { return { stopReason: "tool_use", content: [{ type: "tool_use", name: "ask_user", input: { prompt: "Which show?", options: ["Comedy", "Movie", 7] } }] }; } })
    .plan("book something", []);
  assert.deepEqual(ask, { steps: [], ask: { prompt: "Which show?", options: ["Comedy", "Movie"] } });

  const down = await new Brain({ async call() { throw new Error("503"); } }).plan("message Kabir I'm late", []);
  assert.equal(down.steps[0].skill, "send_message", "falls back to rules when the model is down");

  assert.equal(validateStep("remember", { kind: "secret", title: "x" }), null);
});

// ---------- Turns ----------

test("send with a memory hit: confirm, sent once, no remember proposal", async () => {
  const s = setup();
  s.memory.add(user.id, { kind: "person", title: "Kabir → Kabir Singh", data: { alias: "Kabir", name: "Kabir Singh", phone: "+91 91234 56789", app: "whatsapp" }, source: "user" });
  chatFor(s.phone, "Kabir Singh", msg);
  const t0 = s.engine.create(user, { requestId: "r1", text: "message Kabir I'll be there in 5 minutes", source: "lock_screen" });
  const t = await until(s.engine, t0.id, settled);
  assert.equal(t.status, "needs_confirm");
  assert.equal(t.confirm!.to.name, "Kabir Singh");
  assert.equal(t.confirm!.summary, `WhatsApp to Kabir Singh: ${msg}. Send it?`);
  assert.equal(s.contacts.searches.length, 0, "memory hit skips the phone search");
  assert.equal(s.phone.taps.length, 0, "nothing sent before confirm");

  s.engine.confirm(user, t.id, { actionId: t.confirm!.actionId, decision: "send" });
  assert.throws(() => s.engine.confirm(user, t.id, { actionId: t.confirm!.actionId, decision: "send" }), TurnError);
  const done = await until(s.engine, t.id, settled);
  assert.equal(done.status, "done");
  assert.equal(done.say, "Sent to Kabir Singh.");
  assert.equal(done.remember, undefined);
  assert.equal(s.phone.taps.length, 1);
  assert.ok(done.steps.every((st) => st.status === "done"));
});

test("ambiguous contact: question, answer, confirm, sent, remember proposal", async () => {
  const s = setup();
  s.contacts.matches.kabir = [
    { name: "Kabir Singh", phone: "+91 91234 56789", lastChat: "Yesterday" },
    { name: "Kabir Mehta", phone: "+91 98765 43210", lastChat: "Monday" },
  ];
  chatFor(s.phone, "Kabir Mehta", msg);
  const t0 = s.engine.create(user, { requestId: "r2", text: "message Kabir I'll be there in 5 minutes", source: "app" });
  const q = await until(s.engine, t0.id, settled);
  assert.equal(q.status, "needs_input");
  assert.equal(q.question!.prompt, "Which Kabir?");
  assert.deepEqual(q.question!.options.map((o) => [o.label, o.detail]), [["Kabir Singh", "Yesterday"], ["Kabir Mehta", "Monday"]]);
  assert.equal(s.phone.taps.length, 0);

  s.engine.answer(user, q.id, { questionId: q.question!.id, optionId: q.question!.options[1].id });
  const c = await until(s.engine, q.id, settled);
  assert.equal(c.status, "needs_confirm");
  assert.equal(c.confirm!.to.name, "Kabir Mehta");

  s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send" });
  const done = await until(s.engine, c.id, settled);
  assert.equal(done.status, "done");
  assert.equal(s.phone.taps.length, 1);
  assert.equal(done.remember!.title, "Kabir → Kabir Mehta");
  assert.deepEqual(done.remember!.data, { alias: "Kabir", name: "Kabir Mehta", phone: "+91 98765 43210", app: "whatsapp" });

  const after = s.engine.remember(user, done.id, { proposalId: done.remember!.id, accept: true });
  assert.equal(after.remember, undefined);
  assert.equal(s.memory.findPeople(user.id, "Kabir").length, 1);
});

test("unknown contact asks who it is, free text searches again", async () => {
  const s = setup();
  s.contacts.matches["kabir singh"] = [{ name: "Kabir Singh", phone: "+91 91234 56789" }];
  const t0 = s.engine.create(user, { requestId: "r3", text: "message Kabir I'm late", source: "app" });
  const q = await until(s.engine, t0.id, settled);
  assert.equal(q.question!.prompt, "I couldn't find Kabir. Who is it?");
  assert.equal(q.question!.allowFreeText, true);
  s.engine.answer(user, q.id, { questionId: q.question!.id, text: "Kabir Singh" });
  const c = await until(s.engine, q.id, settled);
  assert.equal(c.status, "needs_confirm");
  assert.equal(c.confirm!.to.name, "Kabir Singh");
});

test("cancel at confirm sends nothing", async () => {
  const s = setup();
  s.contacts.matches.kabir = [{ name: "Kabir Singh", phone: "+91 91234 56789" }];
  const t0 = s.engine.create(user, { requestId: "r4", text: "message Kabir I'm late", source: "app" });
  const c = await until(s.engine, t0.id, settled);
  assert.equal(c.status, "needs_confirm");
  const r = s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "cancel" });
  assert.equal(r.status, "cancelled");
  assert.equal(r.confirm, undefined);
  await sleep(30);
  assert.equal(s.phone.taps.length, 0);
  assert.throws(() => s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send" }), TurnError);
  assert.equal(s.phone.taps.length, 0);
});

test("a confirm left for 10 minutes expires and sends nothing", async () => {
  let clock = 1_000_000;
  const s = setup({ now: () => clock });
  s.contacts.matches.kabir = [{ name: "Kabir Singh", phone: "+91 91234 56789" }];
  const t0 = s.engine.create(user, { requestId: "r5", text: "message Kabir I'm late", source: "app" });
  const c = await until(s.engine, t0.id, settled);
  assert.equal(c.confirm!.expiresAt, clock + PENDING_TTL_MS);
  clock += PENDING_TTL_MS;
  const expired = s.engine.get(user, c.id);
  assert.equal(expired.status, "cancelled");
  assert.match(expired.say, /Nothing was sent/);
  assert.throws(() => s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send" }), TurnError);
  assert.equal(s.phone.taps.length, 0);
});

test("an edited message is what gets sent; a bad edit keeps the confirm waiting", async () => {
  const s = setup();
  s.contacts.matches.kabir = [{ name: "Kabir Singh", phone: "+91 91234 56789" }];
  const edited = "Running 10 minutes late";
  chatFor(s.phone, "Kabir Singh", edited);
  const t0 = s.engine.create(user, { requestId: "r-edit", text: "message Kabir I'm late", source: "app" });
  const c = await until(s.engine, t0.id, settled);
  assert.throws(() => s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send", editedMessage: "   " }), TurnError);
  assert.equal(s.engine.get(user, c.id).status, "needs_confirm");
  s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send", editedMessage: ` ${edited} ` });
  const done = await until(s.engine, c.id, settled);
  assert.equal(done.status, "done");
  assert.equal(s.phone.deepLinks.length, 1);
  assert.ok(s.phone.deepLinks[0].endsWith(`?text=${encodeURIComponent(edited)}`));
  assert.equal(s.phone.taps.length, 1);
});

test("a send in flight can't be cancelled, so the turn never claims nothing was sent", async () => {
  const s = setup();
  s.contacts.matches.kabir = [{ name: "Kabir Singh", phone: "+91 91234 56789" }];
  chatFor(s.phone, "Kabir Singh", "I'm late");
  const t0 = s.engine.create(user, { requestId: "r-inflight", text: "message Kabir I'm late", source: "app" });
  const c = await until(s.engine, t0.id, settled);
  s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send" });
  assert.throws(() => s.engine.cancel(user, c.id), (e: unknown) => e instanceof TurnError && e.status === 409);
  const done = await until(s.engine, c.id, settled);
  assert.equal(done.status, "done");
  assert.equal(s.phone.taps.length, 1);
});

test("Send waits while another turn's contact search has the phone", async () => {
  const s = setup();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow: ContactFinder = {
    async find(_d, name) {
      if (name.toLowerCase() === "riya") await gate;
      return { status: "ok", matches: [{ name: name === "riya" ? "Riya Das" : "Kabir Singh", phone: "+91 91234 56789" }] };
    },
  };
  (s.engine as unknown as { contacts: ContactFinder }).contacts = slow;
  chatFor(s.phone, "Kabir Singh", "I'm late");
  const a = s.engine.create(user, { requestId: "r-a", text: "message Kabir I'm late", source: "app" });
  const c = await until(s.engine, a.id, settled);
  assert.equal(c.status, "needs_confirm");
  const b = s.engine.create(user, { requestId: "r-b", text: "message riya hi", source: "app" });
  await until(s.engine, b.id, (t) => t.say.startsWith("Looking for"));
  assert.throws(() => s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send" }), (e: unknown) => e instanceof TurnError && e.code === "busy");
  assert.equal(s.engine.get(user, c.id).status, "needs_confirm", "the confirm is still waiting");
  release();
  await until(s.engine, b.id, settled);
  s.engine.confirm(user, c.id, { actionId: c.confirm!.actionId, decision: "send" });
  assert.equal((await until(s.engine, c.id, settled)).status, "done");
  assert.equal(s.phone.taps.length, 1);
});

test("lookup runs the errand and reports the summary", async () => {
  const s = setup();
  s.phone.taskStatuses = [{ status: "running" }, { status: "completed", succeeded: true, output: { summary: "4 comedy shows tonight", results: [] } }];
  const t0 = s.engine.create(user, { requestId: "r6", text: "comedy shows in Delhi tonight", source: "app" });
  const done = await until(s.engine, t0.id, settled);
  assert.equal(done.status, "done");
  assert.equal(done.say, "4 comedy shows tonight");
  assert.equal(done.result!.summary, "4 comedy shows tonight");
  assert.match(s.phone.tasks[0].task, /pick Delhi by hand/);
  assert.equal(s.phone.state, "stopped");
});

test("lookup without a city asks for one", async () => {
  const s = setup();
  const t0 = s.engine.create(user, { requestId: "r7", text: "comedy shows tonight", source: "app" });
  const q = await until(s.engine, t0.id, settled);
  assert.equal(q.question!.prompt, "Which city?");
  s.engine.answer(user, q.id, { questionId: q.question!.id, text: "Mumbai" });
  const done = await until(s.engine, q.id, settled);
  assert.equal(done.status, "done");
  assert.match(s.phone.tasks[0].task, /pick Mumbai by hand/);
});

test("a busy phone fails the lookup with a plain message", async () => {
  const s = setup();
  s.phone.taskStatuses = [...Array(20).fill({ status: "running" }), { status: "completed", succeeded: true, output: { summary: "ok", results: [] } }];
  s.agent.startErrand(user, "other", "price_compare", { query: "x" });
  const t0 = s.engine.create(user, { requestId: "r8", text: "cheapest iPhone 17 price", source: "app" });
  const t = await until(s.engine, t0.id, settled);
  assert.equal(t.status, "failed");
  assert.equal(t.error!.code, "busy");
  assert.match(t.say, /busy/);
  assert.notEqual(s.phone.calls.at(-1), "stop", "the other errand's phone is left running");
});

test("remember and answer steps finish without the phone", async () => {
  const s = setup();
  const t0 = s.engine.create(user, { requestId: "r9", text: "remember that I'm vegetarian", source: "app" });
  const done = await until(s.engine, t0.id, settled);
  assert.equal(done.status, "done");
  assert.equal(s.memory.list(user.id)[0].source, "user");
  assert.equal(s.phone.calls.length, 0, "phone never woken");
});

test("the same requestId returns the same turn and runs once", async () => {
  const s = setup();
  s.phone.taskStatuses = [{ status: "completed", succeeded: true, output: { summary: "ok", results: [] } }];
  const a = s.engine.create(user, { requestId: "same", text: "track my Amazon order", source: "app" });
  const b = s.engine.create(user, { requestId: "same", text: "track my Amazon order", source: "app" });
  assert.equal(a.id, b.id);
  await until(s.engine, a.id, settled);
  assert.equal(s.phone.tasks.length, 1);
  assert.equal(s.engine.list(user).length, 1);
  assert.equal(s.engine.list(user, true).length, 0);
  assert.throws(() => s.engine.get({ id: "u2", device_id: null }, a.id), TurnError, "other users can't see it");
});

test("AnthropicLlm sends the key in a header, retries once on 5xx, never leaks the key", async () => {
  const { AnthropicLlm, LlmError } = await import("../src/llm.ts");
  const seen: { headers: Record<string, string>; body: any }[] = [];
  let status = 529;
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    seen.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    if (status !== 200) return new Response(JSON.stringify({ error: { type: "overloaded_error" } }), { status });
    return new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" }), { status: 200 });
  }) as typeof fetch;
  const llm = new AnthropicLlm("sk-test-secret", { fetch: fakeFetch, retryDelayMs: 1 });
  const p = llm.call({ system: "s", messages: [{ role: "user", content: "x" }], tools: [] });
  status = 200;
  const r = await p;
  assert.equal(r.stopReason, "end_turn");
  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers["x-api-key"], "sk-test-secret");
  assert.equal(seen[0].body.model, "claude-haiku-5-5");

  status = 500;
  const err = await llm.call({ system: "s", messages: [], tools: [] }).catch((e) => e);
  assert.ok(err instanceof LlmError);
  assert.ok(!String(err.message).includes("sk-test"));
  assert.ok(!JSON.stringify(llm).includes("sk-test"), "key not serialised");
});

test("rule planner: 'on WhatsApp' ends the name", () => {
  const steps = rulePlan("send a message to Aditya Pancholi on WhatsApp I will be there in 5 minutes", []).steps;
  assert.deepEqual(steps.map((s) => s.args), [{ to: "Aditya Pancholi", message: "I will be there in 5 minutes" }]);
});
