import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.ts";
import { Db } from "../src/db.ts";
import { FakePhone, chatScreen } from "./fake-phone.ts";

async function start(phone = new FakePhone()) {
  const db = new Db(":memory:");
  const server = buildServer(phone, db, ["INVITE1", "INVITE2"], { resumeTimeoutMs: 2000, idleTimeoutMinutes: 5 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let token = "";
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const auth = await call("POST", "/v1/auth", { inviteCode: "INVITE1" });
  token = auth.body.token;
  return { phone, db, call, close: () => server.close(), setToken: (t: string) => { token = t; } };
}

const contact = { name: "Kabir", phone: "+91 91234 56789" };
const text = "I'm leaving now";

test("invite codes work once and auth is required", async () => {
  const s = await start();
  assert.equal((await s.call("POST", "/v1/auth", { inviteCode: "INVITE1" })).status, 403);
  s.setToken("nope");
  assert.equal((await s.call("GET", "/v1/device")).status, 401);
  s.close();
});

test("full send flow: provision, parse, send, stop, exactly once", async () => {
  const s = await start();
  assert.equal((await s.call("POST", "/v1/device", {})).status, 400, "provision needs confirm");
  const prov = await s.call("POST", "/v1/device", { confirm: true });
  assert.equal(prov.status, 201);
  assert.ok(s.phone.calls.includes("idle"), "idle timeout set on create");

  s.phone.state = "stopped";
  const parsed = await s.call("POST", "/v1/intents/parse", { utterance: "WhatsApp Kabir that I'm leaving now", contacts: [contact] });
  assert.equal(parsed.body.ok, true);
  assert.equal(parsed.body.text, text);

  assert.equal((await s.call("POST", "/v1/actions/whatsapp-send", { requestId: "r1", contact, text })).status, 400, "needs confirmed");

  s.phone.state = "stopped";
  s.phone.screens = [chatScreen({ composerText: text })];
  s.phone.afterTap = [chatScreen({ bubbles: [{ text, status: "Sent" }] })];
  const sent = await s.call("POST", "/v1/actions/whatsapp-send", { requestId: "r1", contact, text, confirmed: true });
  assert.equal(sent.body.status, "sent");
  assert.equal(s.phone.state, "stopped", "phone stopped after the action");

  const again = await s.call("POST", "/v1/actions/whatsapp-send", { requestId: "r1", contact, text, confirmed: true });
  assert.equal(again.body.repeated, true);
  assert.equal(s.phone.taps.length, 1, "repeat request never taps again");

  assert.equal((await s.call("GET", "/v1/actions/r1")).body.status, "sent");
  const m = await s.call("GET", "/v1/metrics");
  assert.equal(m.body.metrics.find((r: any) => r.kind === "whatsapp_send").count, 1);
  s.close();
});

test("failure still stops the phone and reports not sent", async () => {
  const s = await start();
  await s.call("POST", "/v1/device", { confirm: true });
  s.phone.installed = [];
  const r = await s.call("POST", "/v1/actions/whatsapp-send", { requestId: "r2", contact, text, confirmed: true });
  assert.equal(r.body.status, "not_sent");
  assert.equal(s.phone.state, "stopped");
  s.close();
});

test("logs keep no message text", async () => {
  const s = await start();
  await s.call("POST", "/v1/device", { confirm: true });
  s.phone.screens = [chatScreen({ composerText: text })];
  s.phone.afterTap = [chatScreen({ bubbles: [{ text, status: "Sent" }] })];
  await s.call("POST", "/v1/actions/whatsapp-send", { requestId: "r3", contact, text, confirmed: true });
  const dump = JSON.stringify([s.db.sql.prepare("SELECT * FROM requests").all(), s.db.sql.prepare("SELECT * FROM events").all()]);
  assert.ok(!dump.includes("leaving"), "no message text stored");
  assert.ok(!dump.includes("91234"), "no phone number stored");
  s.close();
});
