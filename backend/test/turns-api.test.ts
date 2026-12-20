import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.ts";
import { Db } from "../src/db.ts";
import { sleep } from "../src/mobilerun.ts";
import type { ContactFinder, ContactMatch } from "../src/contracts.ts";
import { FakePhone, chatScreen } from "./fake-phone.ts";

class FakeContacts implements ContactFinder {
  matches: Record<string, ContactMatch[]> = {};
  searches: string[] = [];
  async find(_deviceId: string, name: string) {
    this.searches.push(name);
    return { status: "ok" as const, matches: this.matches[name.toLowerCase()] ?? [] };
  }
}

const msg = "I'll be there in 5 minutes";

async function start() {
  const phone = new FakePhone();
  const contacts = new FakeContacts();
  const db = new Db(":memory:");
  const server = buildServer(phone, db, ["INVITE1", "INVITE2"], {
    resumeTimeoutMs: 2000, idleTimeoutMinutes: 5, taskPollMs: 5, send: { settleMs: 0, confirmMs: 50, pollMs: 5 },
  }, { llm: null, contacts, turnPollMs: 5 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tokens: Record<string, string> = {};
  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...(tokens[who] ? { Authorization: `Bearer ${tokens[who]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  tokens.a = (await call("", "POST", "/v1/auth", { inviteCode: "INVITE1" })).body.token;
  tokens.b = (await call("", "POST", "/v1/auth", { inviteCode: "INVITE2" })).body.token;
  const until = async (who: string, id: string) => {
    for (let i = 0; i < 400; i++) {
      const t = (await call(who, "GET", `/v1/turns/${id}`)).body;
      if (t.status !== "planning" && t.status !== "running") return t;
      await sleep(5);
    }
    throw new Error("turn never settled");
  };
  return { phone, contacts, call, until, close: () => server.close() };
}

test("turn over HTTP: question, answer, confirm, sent once, remember", async () => {
  const s = await start();
  await s.call("a", "POST", "/v1/device", { confirm: true });
  s.contacts.matches.kabir = [
    { name: "Kabir Singh", phone: "+91 91234 56789", lastChat: "Yesterday" },
    { name: "Kabir Mehta", phone: "+91 98765 43210", lastChat: "Monday" },
  ];
  s.phone.screens = [chatScreen({ header: "Kabir Singh", composerText: msg })];
  s.phone.afterTap = [chatScreen({ header: "Kabir Singh", bubbles: [{ text: msg, status: "Sent" }] })];

  assert.equal((await s.call("a", "POST", "/v1/turns", { requestId: "r1", text: "hi", source: "watch" })).status, 400);
  const created = await s.call("a", "POST", "/v1/turns", { requestId: "r1", text: `message Kabir ${msg}`, source: "lock_screen" });
  assert.equal(created.status, 202);
  assert.equal(created.body.source, "lock_screen");

  const q = await s.until("a", created.body.id);
  assert.equal(q.status, "needs_input");
  assert.equal(q.question.prompt, "Which Kabir?");
  assert.equal(s.phone.taps.length, 0, "nothing sent while asking");

  const active = await s.call("a", "GET", "/v1/turns?active=1");
  assert.deepEqual(active.body.turns.map((t: any) => t.id), [q.id]);

  assert.equal((await s.call("a", "POST", `/v1/turns/${q.id}/answer`, { questionId: "old", optionId: "c1" })).status, 409);
  assert.equal((await s.call("a", "POST", `/v1/turns/${q.id}/confirm`, { actionId: "x", decision: "send" })).status, 409, "confirm before a confirm is waiting");
  const ans = await s.call("a", "POST", `/v1/turns/${q.id}/answer`, { questionId: q.question.id, optionId: q.question.options[0].id });
  assert.equal(ans.status, 200);

  const c = await s.until("a", q.id);
  assert.equal(c.status, "needs_confirm");
  assert.equal(c.confirm.to.name, "Kabir Singh");
  assert.equal(s.phone.taps.length, 0, "nothing sent before confirm");

  assert.equal((await s.call("a", "POST", `/v1/turns/${c.id}/confirm`, { actionId: c.confirm.actionId, decision: "maybe" })).status, 400);
  const ok = await s.call("a", "POST", `/v1/turns/${c.id}/confirm`, { actionId: c.confirm.actionId, decision: "send" });
  assert.equal(ok.status, 200);
  const again = await s.call("a", "POST", `/v1/turns/${c.id}/confirm`, { actionId: c.confirm.actionId, decision: "send" });
  assert.equal(again.status, 409, "double confirm is refused");

  const done = await s.until("a", c.id);
  assert.equal(done.status, "done");
  assert.equal(s.phone.taps.length, 1, "sent exactly once");
  assert.equal(done.remember.title, "Kabir → Kabir Singh");

  const kept = await s.call("a", "POST", `/v1/turns/${done.id}/remember`, { proposalId: done.remember.id, accept: true });
  assert.equal(kept.status, 200);
  assert.equal(kept.body.remember, undefined);
  const mem = await s.call("a", "GET", "/v1/memory");
  assert.equal(mem.body.items.length, 1);
  assert.equal(mem.body.items[0].source, "learned");
  assert.equal(mem.body.items[0].data.name, "Kabir Singh");

  assert.equal((await s.call("a", "GET", "/v1/turns?active=1")).body.turns.length, 0);
  assert.equal((await s.call("a", "GET", "/v1/turns")).body.turns.length, 1);
  s.close();
});

test("cancel over HTTP sends nothing", async () => {
  const s = await start();
  await s.call("a", "POST", "/v1/device", { confirm: true });
  s.contacts.matches.kabir = [{ name: "Kabir Singh", phone: "+91 91234 56789" }];
  const t = await s.call("a", "POST", "/v1/turns", { requestId: "r2", text: `message Kabir ${msg}`, source: "app" });
  const c = await s.until("a", t.body.id);
  assert.equal(c.status, "needs_confirm");
  const r = await s.call("a", "POST", `/v1/turns/${c.id}/cancel`);
  assert.equal(r.body.status, "cancelled");
  assert.equal((await s.call("a", "POST", `/v1/turns/${c.id}/confirm`, { actionId: c.confirm.actionId, decision: "send" })).status, 409);
  assert.equal(s.phone.taps.length, 0);
  s.close();
});

test("memory CRUD over HTTP", async () => {
  const s = await start();
  assert.equal((await s.call("a", "POST", "/v1/memory", { kind: "pet", title: "x" })).status, 400);
  assert.equal((await s.call("a", "POST", "/v1/memory", { kind: "rule", title: "  " })).status, 400);

  const add = await s.call("a", "POST", "/v1/memory", { kind: "preference", title: "Vegetarian", detail: "No eggs", source: "learned", id: "evil" });
  assert.equal(add.status, 201);
  assert.equal(add.body.source, "user");
  assert.notEqual(add.body.id, "evil");

  const patched = await s.call("a", "PATCH", `/v1/memory/${add.body.id}`, { detail: "" });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.detail, undefined);
  assert.equal(patched.body.title, "Vegetarian");
  assert.equal((await s.call("a", "PATCH", `/v1/memory/${add.body.id}`, { data: [1] })).status, 400);

  assert.equal((await s.call("a", "GET", "/v1/memory")).body.items.length, 1);
  assert.deepEqual((await s.call("a", "DELETE", `/v1/memory/${add.body.id}`)).body, { ok: true });
  assert.equal((await s.call("a", "DELETE", `/v1/memory/${add.body.id}`)).status, 404);
  assert.equal((await s.call("a", "PATCH", `/v1/memory/${add.body.id}`, { title: "x" })).status, 404);
  assert.deepEqual((await s.call("a", "GET", "/v1/memory")).body.items, []);
  s.close();
});

test("users can't see or touch each other's turns and memory", async () => {
  const s = await start();
  const item = (await s.call("a", "POST", "/v1/memory", { kind: "rule", title: "Ask before spending" })).body;
  const t = (await s.call("a", "POST", "/v1/turns", { requestId: "same", text: "remember that I'm vegetarian", source: "app" })).body;
  await s.until("a", t.id);

  assert.deepEqual((await s.call("b", "GET", "/v1/memory")).body.items, []);
  assert.equal((await s.call("b", "PATCH", `/v1/memory/${item.id}`, { title: "hijacked" })).status, 404);
  assert.equal((await s.call("b", "DELETE", `/v1/memory/${item.id}`)).status, 404);
  assert.equal((await s.call("b", "GET", `/v1/turns/${t.id}`)).status, 404);
  assert.equal((await s.call("b", "POST", `/v1/turns/${t.id}/cancel`)).status, 404);
  assert.deepEqual((await s.call("b", "GET", "/v1/turns")).body.turns, []);

  const other = (await s.call("b", "POST", "/v1/turns", { requestId: "same", text: "remember that I like jazz", source: "app" })).body;
  assert.notEqual(other.id, t.id, "the same requestId from another user is a new turn");
  assert.equal((await s.call("", "GET", "/v1/turns")).status, 401);
  s.close();
});
