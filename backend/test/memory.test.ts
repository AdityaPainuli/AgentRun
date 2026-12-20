import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { SqliteMemoryStore, validateMemoryInput, validateMemoryPatch } from "../src/memory.ts";

const store = () => new SqliteMemoryStore(new Db(":memory:"));
const person = (alias: string, name: string) =>
  ({ kind: "person" as const, title: `${alias} → ${name}`, data: { alias, name, phone: "+910000000000", app: "whatsapp" }, source: "user" as const });

test("add, get, list, update and remove an item", () => {
  const m = store();
  const a = m.add("u1", { kind: "preference", title: "  Vegetarian  ", detail: "no eggs", source: "user" });
  assert.equal(a.title, "Vegetarian");
  assert.equal(a.detail, "no eggs");
  assert.deepEqual(m.get("u1", a.id), a);
  assert.equal(m.list("u1").length, 1);

  const b = m.update("u1", a.id, { title: "Vegan", data: { strict: true } })!;
  assert.equal(b.title, "Vegan");
  assert.equal(b.detail, "no eggs");
  assert.deepEqual(b.data, { strict: true });
  assert.ok(b.updatedAt > a.updatedAt);
  assert.equal(b.createdAt, a.createdAt);

  const c = m.update("u1", a.id, { detail: "" })!;
  assert.equal(c.detail, undefined);

  assert.equal(m.remove("u1", a.id), true);
  assert.equal(m.remove("u1", a.id), false);
  assert.equal(m.get("u1", a.id), undefined);
  assert.equal(m.update("u1", a.id, { title: "x" }), undefined);
});

test("list is newest-updated first", () => {
  const m = store();
  const a = m.add("u1", { kind: "rule", title: "A", source: "user" });
  m.add("u1", { kind: "rule", title: "B", source: "learned" });
  m.update("u1", a.id, { title: "A2" });
  assert.deepEqual(m.list("u1").map((i) => i.title), ["A2", "B"]);
  assert.equal(m.list("u1")[1].source, "learned");
});

test("a user can never read, change or delete another user's items", () => {
  const m = store();
  const a = m.add("u1", person("Kabir", "Kabir Singh"));
  assert.equal(m.get("u2", a.id), undefined);
  assert.deepEqual(m.list("u2"), []);
  assert.equal(m.update("u2", a.id, { title: "hijacked" }), undefined);
  assert.equal(m.remove("u2", a.id), false);
  assert.deepEqual(m.findPeople("u2", "Kabir"), []);
  assert.deepEqual(m.relevant("u2", "message Kabir"), []);
  assert.equal(m.get("u1", a.id)!.title, "Kabir → Kabir Singh");
});

test("add caps lengths and rejects bad input", () => {
  const m = store();
  const a = m.add("u1", { kind: "place", title: "x".repeat(500), detail: "y".repeat(500), source: "user" });
  assert.equal(a.title.length, 120);
  assert.equal(a.detail!.length, 300);
  assert.throws(() => m.add("u1", { kind: "bogus" as any, title: "t", source: "user" }));
  assert.throws(() => m.add("u1", { kind: "rule", title: "   ", source: "user" }));
  assert.throws(() => m.add("u1", { kind: "rule", title: "t", data: { big: "z".repeat(3000) }, source: "user" }));
});

test("findPeople matches alias or name as whole words, case-insensitive", () => {
  const m = store();
  const singh = m.add("u1", person("Kabir", "Kabir Singh"));
  const raj = m.add("u1", person("KR", "Kabirraj Mehta"));
  const mom = m.add("u1", person("Mom", "Sunita Sharma"));
  const kapoor = m.add("u1", person("KK", "Kabir Kapoor"));

  assert.deepEqual(m.findPeople("u1", "kabir").map((i) => i.id), [singh.id, kapoor.id]);
  assert.deepEqual(m.findPeople("u1", "Kabir Singh").map((i) => i.id), [singh.id]);
  assert.deepEqual(m.findPeople("u1", "MOM").map((i) => i.id), [mom.id]);
  assert.deepEqual(m.findPeople("u1", "sharma").map((i) => i.id), [mom.id]);
  assert.deepEqual(m.findPeople("u1", "Kabirraj").map((i) => i.id), [raj.id]);
  assert.deepEqual(m.findPeople("u1", "Kab"), []);
  assert.deepEqual(m.findPeople("u1", "  "), []);
  assert.deepEqual(m.findPeople("u1", "Kabir.*"), []);
});

test("findPeople ranks an exact alias above a partial name match", () => {
  const m = store();
  const partial = m.add("u1", person("KS", "Kabir Sethi"));
  const exact = m.add("u1", person("Kabir", "Kabir Malhotra"));
  m.update("u1", partial.id, { detail: "newer" });
  assert.deepEqual(m.findPeople("u1", "Kabir").map((i) => i.id), [exact.id, partial.id]);
});

test("relevant orders mentioned people, rules, overlapping preferences/places, then the rest, capped", () => {
  const m = store();
  const kabir = m.add("u1", person("Kabir", "Kabir Singh"));
  const other = m.add("u1", person("Mom", "Sunita Sharma"));
  const rule = m.add("u1", { kind: "rule", title: "Ask before spending over ₹500", data: { maxSpendInr: 500 }, source: "user" });
  const comedy = m.add("u1", { kind: "preference", title: "Likes stand-up comedy", source: "learned" });
  const home = m.add("u1", { kind: "place", title: "Home", data: { label: "Home", city: "Delhi" }, source: "user" });
  const veg = m.add("u1", { kind: "preference", title: "Vegetarian", source: "user" });

  const r = m.relevant("u1", "tell kabir about comedy shows in delhi tonight");
  assert.deepEqual(r.slice(0, 2).map((i) => i.id), [kabir.id, rule.id]);
  assert.deepEqual(new Set(r.slice(2, 4).map((i) => i.id)), new Set([comedy.id, home.id]));
  assert.deepEqual(new Set(r.slice(4).map((i) => i.id)), new Set([other.id, veg.id]));

  assert.deepEqual(m.relevant("u1", "tell kabir about comedy", 2).map((i) => i.id), [kabir.id, rule.id]);
  assert.equal(m.relevant("u1", "anything").length, 6);
  assert.equal(m.relevant("u1", "kabirraj").find((i) => i.id === kabir.id) !== undefined, true);
  assert.equal(m.relevant("u1", "kabirraj")[0].id, rule.id);
});

test("validateMemoryInput returns a clean user item or throws a 400-ready message", () => {
  assert.deepEqual(
    validateMemoryInput({ kind: "person", title: " Kabir → Kabir Singh ", detail: " WhatsApp · friend ", data: { alias: "Kabir" }, source: "learned", id: "x" }),
    { kind: "person", title: "Kabir → Kabir Singh", detail: "WhatsApp · friend", data: { alias: "Kabir" }, source: "user" },
  );
  assert.deepEqual(validateMemoryInput({ kind: "rule", title: "No calls after 10pm" }), { kind: "rule", title: "No calls after 10pm", source: "user" });
  assert.equal(validateMemoryInput({ kind: "rule", title: "t".repeat(200) }).title.length, 120);

  assert.throws(() => validateMemoryInput(null), /body/);
  assert.throws(() => validateMemoryInput([]), /body/);
  assert.throws(() => validateMemoryInput({ kind: "secret", title: "x" }), /kind/);
  assert.throws(() => validateMemoryInput({ kind: "rule" }), /title/);
  assert.throws(() => validateMemoryInput({ kind: "rule", title: 5 }), /title/);
  assert.throws(() => validateMemoryInput({ kind: "rule", title: "x", detail: 5 }), /detail/);
  assert.throws(() => validateMemoryInput({ kind: "rule", title: "x", data: [1] }), /data/);
  assert.throws(() => validateMemoryInput({ kind: "rule", title: "x", data: { s: "a".repeat(2100) } }), /too large/);
});

test("validateMemoryPatch keeps only given fields", () => {
  assert.deepEqual(validateMemoryPatch({ title: " New " }), { title: "New" });
  assert.deepEqual(validateMemoryPatch({ detail: "" }), { detail: "" });
  assert.deepEqual(validateMemoryPatch({}), {});
  assert.throws(() => validateMemoryPatch({ title: "" }), /title/);
});
