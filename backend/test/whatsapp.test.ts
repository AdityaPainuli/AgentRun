import { test } from "node:test";
import assert from "node:assert/strict";
import { sendWhatsApp } from "../src/whatsapp.ts";
import { FakePhone, chatScreen } from "./fake-phone.ts";

const to = { name: "Kabir", phone: "+91 91234 56789" };
const text = "I'm leaving now";
const fast = { settleMs: 0, confirmMs: 50, pollMs: 5 };

function ready() {
  const p = new FakePhone();
  p.state = "ready";
  p.screens = [chatScreen({ composerText: text })];
  return p;
}

test("happy path: one tap, confirmed by the Sent tick", async () => {
  const p = ready();
  p.afterTap = [chatScreen({ bubbles: [{ text, status: "Sent" }] })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.status, "sent");
  assert.equal(r.deliveryState, "sent");
  assert.equal(p.taps.length, 1);
  assert.equal(p.taps[0].x, 980);
  assert.equal(p.deepLinks[0], "https://wa.me/919123456789?text=I'm%20leaving%20now");
});

test("pending clock icon is reported honestly, never re-tapped", async () => {
  const p = ready();
  p.afterTap = [chatScreen({ bubbles: [{ text, status: "Pending" }] })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.status, "submitted_unconfirmed");
  assert.equal(p.taps.length, 1);
});

test("message not visible after tap is uncertain", async () => {
  const p = ready();
  p.afterTap = [chatScreen({ composerText: "" })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.status, "uncertain");
  assert.equal(p.taps.length, 1);
});

test("wrong chat is never tapped", async () => {
  const p = ready();
  p.screens = [chatScreen({ header: "Someone Else", composerText: text })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.status, "not_sent");
  assert.equal(r.reason, "recipient_unverified");
  assert.equal(p.taps.length, 0);
});

test("header showing the number instead of a name is accepted", async () => {
  const p = ready();
  p.screens = [chatScreen({ header: "+91 91234 56789", composerText: text })];
  p.afterTap = [chatScreen({ header: "+91 91234 56789", bubbles: [{ text, status: "Delivered" }] })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.status, "sent");
});

test("text mismatch is never tapped", async () => {
  const p = ready();
  p.screens = [chatScreen({ composerText: "I'm leaving" })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.reason, "text_mismatch");
  assert.equal(p.taps.length, 0);
});

test("signed-out WhatsApp asks to reconnect", async () => {
  const p = ready();
  p.screens = [chatScreen({ extra: [{ text: "Agree and continue", boundsInScreen: { left: 0, top: 1800, right: 1080, bottom: 1900 } }] })];
  const r = await sendWhatsApp(p, "d", to, text, fast);
  assert.equal(r.reason, "whatsapp_signed_out");
  assert.equal(p.taps.length, 0);
});

test("WhatsApp missing or not opening", async () => {
  const p = ready();
  p.installed = [];
  assert.equal((await sendWhatsApp(p, "d", to, text, fast)).reason, "whatsapp_not_installed");
  const q = ready();
  q.screens = [chatScreen({ pkg: "com.android.chrome", composerText: text })];
  assert.equal((await sendWhatsApp(q, "d", to, text, fast)).reason, "whatsapp_not_open");
});
