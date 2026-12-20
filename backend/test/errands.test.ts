import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.ts";
import { Db } from "../src/db.ts";
import { buildErrand, ERRAND_KINDS } from "../src/errands.ts";
import { FakePhone } from "./fake-phone.ts";
import { sleep } from "../src/mobilerun.ts";

async function start(phone = new FakePhone()) {
  const db = new Db(":memory:");
  const server = buildServer(phone, db, ["I1"], { resumeTimeoutMs: 2000, idleTimeoutMinutes: 5, taskPollMs: 5 });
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
  token = (await call("POST", "/v1/auth", { inviteCode: "I1" })).body.token;
  await call("POST", "/v1/device", { confirm: true });
  return { phone, call, close: () => server.close() };
}

async function until(call: any, id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await call("GET", `/v1/errands/${id}`);
    if (r.body.status !== "running") return r.body;
    await sleep(10);
  }
  throw new Error("errand never finished");
}

test("every errand forbids buying, signing in and CAPTCHAs", () => {
  for (const k of ERRAND_KINDS) {
    const spec = buildErrand(k, { query: "x" });
    assert.match(spec.systemPrompt, /Never buy/);
    assert.match(spec.systemPrompt, /Never sign in/);
    assert.match(spec.systemPrompt, /CAPTCHA/);
    assert.ok(spec.executionTimeout <= 600 && spec.maxSteps <= 60, "bounded cost");
  }
});

test("price comparison runs in India at the user's location, then stops the phone", async () => {
  const s = await start();
  s.phone.state = "stopped";
  s.phone.taskStatuses = [
    { status: "running", steps: 3 },
    { status: "completed", succeeded: true, output: { summary: "Flipkart is cheapest", results: [{ source: "Flipkart", status: "ok", price: 69900 }] } },
  ];
  const started = await s.call("POST", "/v1/errands", { requestId: "e1", kind: "price_compare", query: "iPhone 17 128GB", location: { latitude: 28.61, longitude: 77.21 } });
  assert.equal(started.status, 202);
  const done = await until(s.call, "e1");
  assert.equal(done.status, "completed");
  assert.equal(done.summary, "Flipkart is cheapest");
  assert.equal(s.phone.tasks[0].vpnCountry, "IN");
  assert.deepEqual(s.phone.locations[0], { latitude: 28.61, longitude: 77.21 });
  assert.equal(s.phone.state, "stopped");
  s.close();
});

test("a repeated request ID returns the same errand, no second task", async () => {
  const s = await start();
  await s.call("POST", "/v1/errands", { requestId: "e2", kind: "medicine_prices", query: "Dolo 650", city: "Delhi" });
  await until(s.call, "e2");
  const again = await s.call("POST", "/v1/errands", { requestId: "e2", kind: "medicine_prices", query: "Dolo 650", city: "Delhi" });
  assert.equal(again.body.status, "completed");
  assert.equal(s.phone.tasks.length, 1);
  s.close();
});

test("agent failure is reported and the phone still stops", async () => {
  const s = await start();
  s.phone.taskStatuses = [{ status: "failed", succeeded: false, message: "Login wall on every site" }];
  await s.call("POST", "/v1/errands", { requestId: "e3", kind: "ticket_options", query: "a movie", city: "Delhi" });
  const done = await until(s.call, "e3");
  assert.equal(done.status, "failed");
  assert.equal(done.reason, "agent_failed");
  assert.equal(s.phone.state, "stopped");
  s.close();
});

test("bad input is rejected", async () => {
  const s = await start();
  assert.equal((await s.call("POST", "/v1/errands", { requestId: "e4", kind: "buy_stuff", query: "x" })).status, 400);
  assert.equal((await s.call("POST", "/v1/errands", { requestId: "e5", kind: "price_compare", query: "x", location: { latitude: "a" } })).status, 400);
  s.close();
});

test("ticket and medicine errands need a city and pick it by hand", async () => {
  const s = await start();
  const r = await s.call("POST", "/v1/errands", { requestId: "e6", kind: "ticket_options", query: "comedy tonight" });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, "city_required");
  const spec = buildErrand("ticket_options", { query: "comedy tonight", city: "Delhi" });
  assert.match(spec.task, /pick Delhi by hand/);
  assert.match(spec.task, /Don't allow/);
  s.close();
});

test("city comes from the device location when not typed", async () => {
  const s = await start();
  const r = await s.call("POST", "/v1/errands", { requestId: "e7", kind: "ticket_options", query: "comedy tonight", location: { latitude: 28.566, longitude: 77.233 } });
  assert.equal(r.status, 202);
  assert.equal(r.body.city, "Delhi");
  assert.equal(r.body.citySource, "device_location");
  await until(s.call, "e7");
  assert.match(s.phone.tasks.at(-1)!.task, /pick Delhi by hand/);
  const far = await s.call("POST", "/v1/errands", { requestId: "e8", kind: "ticket_options", query: "x", location: { latitude: 51.5, longitude: -0.12 } });
  assert.equal(far.body.error.code, "city_required");
  s.close();
});

test("brief status-check failures don't abandon a running errand", async () => {
  const s = await start();
  s.phone.statusErrors = 3;
  s.phone.taskStatuses = [{ status: "running" }, { status: "completed", succeeded: true, output: { summary: "found 4 shows", results: [] } }];
  await s.call("POST", "/v1/errands", { requestId: "e9", kind: "price_compare", query: "x" });
  const done = await until(s.call, "e9");
  assert.equal(done.status, "completed");
  assert.equal(s.phone.cancelled.length, 0);
  s.close();
});
