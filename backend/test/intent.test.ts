import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIntent, toWaNumber } from "../src/intent.ts";

const contacts = [
  { name: "Aditya Painuli", phone: "+91 98765 43210" },
  { name: "Kabir", phone: "+91 91234 56789" },
  { name: "Joanna", phone: "+44 7700 900123" },
];

test("parses the walk phrase and reads back", () => {
  const r = parseIntent("WhatsApp Aditya that I'm leaving now.", contacts);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.contact.name, "Aditya Painuli");
    assert.equal(r.text, "I'm leaving now");
    assert.match(r.readback, /Aditya Painuli.*I'm leaving now.*Send/);
  }
});

test("other phrasings", () => {
  for (const u of ["Message Kabir saying running late", "send a whatsapp to kabir that running late", "tell Kabir running late"]) {
    const r = parseIntent(u, contacts);
    assert.equal(r.ok, true, u);
    if (r.ok) assert.equal(r.contact.name, "Kabir");
  }
});

test("never partial-matches a name", () => {
  const r = parseIntent("WhatsApp Ann that hi", contacts);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "no_match");
});

test("ambiguous first name is refused", () => {
  const r = parseIntent("WhatsApp Kabir that hi", [...contacts, { name: "Kabir Singh", phone: "+91 90000 00000" }]);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "ambiguous");
});

test("unknown phrasing and no contacts", () => {
  const a = parseIntent("what's the weather", contacts);
  assert.equal(a.ok, false);
  const b = parseIntent("WhatsApp Kabir that hi", []);
  assert.equal(b.ok, false);
  if (!b.ok) assert.equal(b.reason, "no_contacts");
});

test("phone numbers for wa.me", () => {
  assert.equal(toWaNumber("+91 98765 43210"), "919876543210");
  assert.equal(toWaNumber("0091-98765-43210"), "919876543210");
  assert.equal(toWaNumber("12345"), null);
});
