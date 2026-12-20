import { test } from "node:test";
import assert from "node:assert/strict";
import { WhatsAppContactFinder, matchesOnScreen, nameMatches } from "../src/contacts.ts";
import type { UiNode, UiState } from "../src/mobilerun.ts";
import { FakePhone } from "./fake-phone.ts";

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const fast = { settleMs: 0, pollMs: 0, timeoutMs: 2000, cleanupMs: 500 };

interface Person { name: string; phone: string; saved?: boolean; date?: string }

/** WhatsApp as a tiny state machine: main list, search, chat, contact info. Taps hit the node under the point. */
class WhatsAppPhone extends FakePhone {
  people: Person[];
  stack: string[] = [];
  query = "";
  signedOut = false;
  backs = 0;
  private targets: { b: ReturnType<typeof box>; go: () => void }[] = [];

  constructor(people: Person[], start: string[] = []) {
    super();
    this.state = "ready";
    this.people = people;
    this.stack = start;
  }

  private screen(children: UiNode[], pkg = "com.whatsapp", isEditable = false): UiState {
    return {
      phone_state: { packageName: pkg, isEditable },
      device_context: { screen_bounds: { width: 1080, height: 2424 } },
      a11y_tree: { className: "FrameLayout", boundsInScreen: box(0, 0, 1080, 2424), children },
    };
  }

  private target(b: ReturnType<typeof box>, go: () => void) { this.targets.push({ b, go }); return b; }

  private row(top: number, title: string, extra: UiNode[], go: () => void): UiNode {
    return {
      isClickable: true, boundsInScreen: this.target(box(0, top, 1080, top + 150), go),
      children: [{ text: title, resourceId: "com.whatsapp:id/conversations_row_contact_name", boundsInScreen: box(150, top + 10, 700, top + 70) }, ...extra],
    };
  }

  private render(): UiState {
    this.targets = [];
    const top = this.stack[this.stack.length - 1];
    if (!top) return this.screen([{ text: "Phone" }], "com.android.launcher3");
    if (this.signedOut) return this.screen([{ text: "Welcome to WhatsApp" }, { text: "Agree and continue", isClickable: true, boundsInScreen: box(100, 2000, 980, 2100) }]);
    if (top === "main") {
      return this.screen([
        { contentDescription: "Search", resourceId: "com.whatsapp:id/menuitem_search", isClickable: true, boundsInScreen: this.target(box(900, 100, 1000, 200), () => { this.stack.push("search"); this.query = ""; }) },
        ...this.people.map((p, i) => this.row(400 + i * 160, p.saved === false ? p.phone : p.name, [], () => this.stack.push(`chat:${i}`))),
      ]);
    }
    if (top === "search") {
      const hits = this.query ? this.people.map((p, i) => ({ p, i })).filter(({ p }) => p.name.toLowerCase().includes(this.query.toLowerCase())) : [];
      const children: UiNode[] = [{ isEditable: true, text: this.query, hint: "Search…", boundsInScreen: box(100, 100, 1000, 200) }];
      if (this.query && !hits.length) children.push({ text: "No results found for '" + this.query + "'", boundsInScreen: box(100, 400, 1000, 460) });
      if (hits.length) {
        children.push({ text: "Chats", boundsInScreen: box(40, 300, 400, 350) });
        hits.forEach(({ p, i }, k) => {
          const extra: UiNode[] = [{ text: p.date ?? "Yesterday", resourceId: "com.whatsapp:id/conversations_row_date", boundsInScreen: box(850, 410 + k * 160, 1040, 460 + k * 160) }];
          if (p.saved === false) extra.push({ text: `~${p.name}`, boundsInScreen: box(150, 480 + k * 160, 700, 530 + k * 160) });
          children.push(this.row(400 + k * 160, p.saved === false ? p.phone : p.name, extra, () => this.stack.push(`chat:${i}`)));
        });
        // A message hit that mentions the name must never count as a contact.
        const mTop = 400 + hits.length * 160 + 100;
        children.push({ text: "Messages", boundsInScreen: box(40, mTop, 400, mTop + 50) });
        children.push(this.row(mTop + 60, `${this.query} Fan Club`, [{ text: `ask ${this.query} about it` }], () => {}));
      }
      return this.screen(children, "com.whatsapp", true);
    }
    const [kind, idx] = top.split(":");
    const p = this.people[Number(idx)];
    const title = p.saved === false ? p.phone : p.name;
    if (kind === "chat") {
      return this.screen([
        { text: title, isClickable: true, boundsInScreen: this.target(box(150, 100, 700, 180), () => this.stack.push(`info:${idx}`)) },
        { isEditable: true, text: "", hint: "Message", boundsInScreen: box(40, 2250, 900, 2350) },
      ]);
    }
    return this.screen([{ text: p.name, boundsInScreen: box(100, 700, 1000, 780) }, { text: p.phone, boundsInScreen: box(100, 800, 1000, 860) }]);
  }

  override async uiState(): Promise<UiState> { return this.render(); }
  override async tap(_id: string, x: number, y: number) {
    this.taps.push({ x, y });
    const t = this.targets.find(({ b }) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
    t?.go();
  }
  override async globalAction(_id?: string, action?: number) {
    if (action === 1) { this.backs++; this.stack.pop(); }
  }
  override async startApp(_id: string, pkg: string) {
    this.started.push(pkg);
    if (!this.stack.length) this.stack.push("main");
  }
  override async typeText(_id: string, text: string) {
    this.typed.push(text);
    if (this.stack[this.stack.length - 1] === "search") this.query = text;
  }
}

test("whole-word name match", () => {
  assert.ok(nameMatches("Kabir Singh", "kabir"));
  assert.ok(nameMatches("Kabir's birthday", "Kabir"));
  assert.ok(nameMatches("kabir  singh", "Kabir Singh"));
  assert.ok(!nameMatches("Kabira Store", "kabir"));
  assert.ok(!nameMatches("Akabir", "kabir"));
});

test("one match: reads the number from contact info and returns to the chat list", async () => {
  const p = new WhatsAppPhone([{ name: "Kabir Singh", phone: "+91 91234 56789" }, { name: "Rahul", phone: "+91 99999 00000" }]);
  const r = await new WhatsAppContactFinder(p, fast).find("d", "kabir");
  assert.deepEqual(r, { status: "ok", matches: [{ name: "Kabir Singh", phone: "+91 91234 56789", lastChat: "Yesterday" }] });
  assert.deepEqual(p.stack, ["main"]);
  assert.deepEqual(p.typed, ["kabir"]);
  assert.equal(p.deepLinks.length, 0);
});

test("two matches: unsaved number comes from the row, near-miss names and message hits are ignored", async () => {
  const p = new WhatsAppPhone([
    { name: "Kabir Singh", phone: "+91 91234 56789", date: "10:42" },
    { name: "Kabira Store", phone: "+91 80000 11111" },
    { name: "Kabir Mehta", phone: "+91 98765 43210", saved: false },
  ]);
  const r = await new WhatsAppContactFinder(p, fast).find("d", "Kabir");
  assert.equal(r.status, "ok");
  assert.deepEqual(r.status === "ok" && r.matches, [
    { name: "Kabir Singh", phone: "+91 91234 56789", lastChat: "10:42" },
    { name: "Kabir Mehta", phone: "+91 98765 43210", lastChat: "Yesterday" },
  ]);
  assert.deepEqual(p.stack, ["main"]);
});

test("no match returns an empty list", async () => {
  const p = new WhatsAppPhone([{ name: "Rahul", phone: "+91 99999 00000" }]);
  const r = await new WhatsAppContactFinder(p, fast).find("d", "Kabir");
  assert.deepEqual(r, { status: "ok", matches: [] });
  assert.deepEqual(p.stack, ["main"]);
});

test("WhatsApp left inside a chat: backs out to the main screen first", async () => {
  const p = new WhatsAppPhone([{ name: "Kabir Singh", phone: "+91 91234 56789" }, { name: "Rahul", phone: "+91 99999 00000" }], ["main", "chat:1", "info:1"]);
  const r = await new WhatsAppContactFinder(p, fast).find("d", "kabir singh");
  assert.equal(r.status, "ok");
  assert.equal(r.status === "ok" && r.matches[0].phone, "+91 91234 56789");
  assert.deepEqual(p.stack, ["main"]);
});

test("WhatsApp not installed: nothing is opened", async () => {
  const p = new WhatsAppPhone([]);
  p.installed = [];
  const r = await new WhatsAppContactFinder(p, fast).find("d", "Kabir");
  assert.deepEqual(r, { status: "error", reason: "whatsapp_not_installed" });
  assert.equal(p.started.length, 0);
  assert.equal(p.taps.length, 0);
});

test("signed out: stops without tapping anything", async () => {
  const p = new WhatsAppPhone([{ name: "Kabir Singh", phone: "+91 91234 56789" }]);
  p.signedOut = true;
  const r = await new WhatsAppContactFinder(p, fast).find("d", "Kabir");
  assert.deepEqual(r, { status: "error", reason: "whatsapp_signed_out" });
  assert.equal(p.taps.length, 0);
  assert.equal(p.typed.length, 0);
});

test("timeout: a phone that stops answering ends the lookup", async () => {
  const p = new WhatsAppPhone([{ name: "Kabir Singh", phone: "+91 91234 56789" }]);
  p.uiState = () => new Promise<UiState>(() => {});
  const started = Date.now();
  const r = await new WhatsAppContactFinder(p, { ...fast, timeoutMs: 50, cleanupMs: 50 }).find("d", "Kabir");
  assert.deepEqual(r, { status: "error", reason: "timeout" });
  assert.ok(Date.now() - started < 1000);
});

test("step budget running out after results still returns the names", async () => {
  const p = new WhatsAppPhone([{ name: "Kabir Singh", phone: "+91 91234 56789" }]);
  // packages, startApp, read, read, tap, read, type, read = 8 steps to reach results.
  const r = await new WhatsAppContactFinder(p, { ...fast, maxSteps: 9 }).find("d", "Kabir");
  assert.deepEqual(r, { status: "ok", matches: [{ name: "Kabir Singh", lastChat: "Yesterday" }] });
  assert.deepEqual(p.stack, ["main"]);
});

test("row names come from the title text, not the avatar's 'picture' label", () => {
  const node = (o: Partial<UiNode>): UiNode => ({ text: "", contentDescription: "", resourceId: "", className: "", isClickable: false, isEditable: false, children: [], ...o } as UiNode);
  const row = node({ isClickable: true, boundsInScreen: { left: 0, top: 400, right: 1080, bottom: 560 }, children: [
    node({ contentDescription: "Aditya Painuli picture", boundsInScreen: { left: 0, top: 400, right: 140, bottom: 560 } }),
    node({ text: "Aditya Painuli", boundsInScreen: { left: 160, top: 410, right: 700, bottom: 470 } }),
    node({ text: "Yesterday", boundsInScreen: { left: 800, top: 410, right: 1000, bottom: 470 } }),
  ] });
  const state = { a11y_tree: node({ children: [row] }), phone_state: { packageName: "com.whatsapp" } } as unknown as UiState;
  assert.deepEqual(matchesOnScreen(state, "Aditya").map((m) => m.name), ["Aditya Painuli"]);
});
