// Finds WhatsApp chats by name on the cloud phone with a fixed script, no AI agent: open WhatsApp,
// search the name, read the result rows from the a11y tree. Read-only: it never types into a chat
// and never taps Send. When a match shows no number, it opens that chat's contact info to read one.
// Always leaves WhatsApp on its main screen.

import { MobilerunError, sleep, type PhoneApi, type UiNode, type UiState } from "./mobilerun.ts";
import { flatten, headerMatches, isSignedOut, WHATSAPP } from "./whatsapp.ts";
import type { ContactFinder, ContactMatch } from "./contracts.ts";

const MAX_MATCHES = 5;

export interface FinderOptions {
  /** Whole lookup, cleanup excluded. */
  timeoutMs?: number;
  /** Phone calls (taps, reads, typing) allowed in one lookup. */
  maxSteps?: number;
  settleMs?: number;
  pollMs?: number;
  cleanupMs?: number;
}

type FindResult = { status: "ok"; matches: ContactMatch[] } | { status: "error"; reason: string };

class Stop extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const label = (n: UiNode) => (n.text || n.contentDescription || "").trim();
const PICTURE = /\b(profile )?(picture|photo)$/i;
const center = (n: UiNode) => {
  const b = n.boundsInScreen!;
  return { x: Math.round((b.left + b.right) / 2), y: Math.round((b.top + b.bottom) / 2) };
};
const digitsOf = (s: string) => s.replace(/\D/g, "");
const looksLikePhone = (s: string) => /^\+?[\d\s\-()]+$/.test(s) && digitsOf(s).length >= 10;

/** Whole-word, case-insensitive: "kabir" matches "Kabir Singh" and "Kabir's", not "Kabira". */
export function nameMatches(text: string, name: string): boolean {
  const want = name.trim().replace(/\s+/g, " ");
  if (!want) return false;
  const esc = want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, "iu").test(text);
}

const SEARCH_ID = /:id\/(menuitem_search|my_search_bar|search_bar\w*|search_button)$/;

function searchEntry(state: UiState): UiNode | undefined {
  return flatten(state.a11y_tree).find((n) => !n.isEditable && n.boundsInScreen && n.isClickable !== false &&
    (SEARCH_ID.test(n.resourceId || "") || /^search$/i.test((n.contentDescription || "").trim()) || /\bsearch\b/i.test(n.hint || "") || /\bsearch\b/i.test(n.text || "")));
}

function searchField(state: UiState): UiNode | undefined {
  const h = state.device_context?.screen_bounds?.height ?? 2400;
  return flatten(state.a11y_tree).find((n) => n.isEditable && n.boundsInScreen && n.boundsInScreen.bottom <= h * 0.25);
}

/** WhatsApp's chat list: a search entry and no text field. */
export function isMainScreen(state: UiState): boolean {
  return state.phone_state?.packageName === WHATSAPP && !!searchEntry(state) && !flatten(state.a11y_tree).some((n) => n.isEditable);
}

const NAME_ID = /:id\/(conversations_row_contact_name|contactpicker_row_name|contact_name|name)$/;
const DATE_ID = /:id\/(conversations_row_date|date)$/;
const HEADER = /^(chats|contacts|other contacts|messages|groups|groups in common|phone numbers)$/i;

interface Row { node: UiNode; title: string; texts: UiNode[] }

function rowsOf(state: UiState): Row[] {
  const field = searchField(state);
  const top = field?.boundsInScreen?.bottom ?? 0;
  const nodes = flatten(state.a11y_tree);
  // Message hits come last and show other people's text; only chats and contacts above them count.
  const messagesHeader = nodes.find((n) => /^messages$/i.test(label(n)) && n.boundsInScreen);
  const bottom = messagesHeader?.boundsInScreen?.top ?? Infinity;
  const textsUnder = (n: UiNode) => flatten(n).filter((c) => c !== n && !c.isEditable && label(c) && !HEADER.test(label(c)));
  const rows: Row[] = [];
  for (const n of nodes) {
    const b = n.boundsInScreen;
    if (!n.isClickable || n.isEditable || !b || b.top < top || b.top >= bottom) continue;
    const texts = textsUnder(n);
    if (!texts.length) continue;
    // The innermost clickable container is the row.
    if (flatten(n).some((c) => c !== n && c.isClickable && textsUnder(c).length)) continue;
    // Avatars carry a "<name> picture" description; the title is the first real text, not that.
    const named = texts.filter((t) => !PICTURE.test(label(t)));
    const titleNode = named.find((t) => NAME_ID.test(t.resourceId || "")) ?? named.find((t) => (t.text || "").trim()) ?? named[0];
    if (!titleNode) continue;
    rows.push({ node: n, title: label(titleNode), texts });
  }
  return rows;
}

const WA_ID = (n: UiNode, id: string) => (n.resourceId || "") === `${WHATSAPP}:id/${id}`;

/** WhatsApp's own result layout: chat rows (`conversations_row_contact_name`) and People rows (`name` + `subtitle`).
 *  Group chats show the sender before the last message ("Aditya: …"), so those rows are skipped. */
function matchesById(state: UiState, name: string): (ContactMatch & { row: UiNode })[] | undefined {
  const nodes = flatten(state.a11y_tree).filter((n) => n.boundsInScreen);
  const titles = nodes.filter((n) => WA_ID(n, "conversations_row_contact_name") || WA_ID(n, "name"));
  if (!titles.length) return undefined;
  const messagesHeader = nodes.find((n) => /^messages$/i.test(label(n)));
  const bottom = messagesHeader?.boundsInScreen?.top ?? Infinity;
  const sorted = [...titles].sort((a, b) => a.boundsInScreen!.top - b.boundsInScreen!.top);
  const out: (ContactMatch & { row: UiNode })[] = [];
  for (const [i, t] of sorted.entries()) {
    const top = t.boundsInScreen!.top;
    if (top >= bottom) break;
    const next = sorted[i + 1]?.boundsInScreen!.top ?? Math.min(bottom, top + 260);
    const inRow = nodes.filter((n) => n.boundsInScreen!.top >= top - 20 && n.boundsInScreen!.top < next - 20);
    if (inRow.some((n) => WA_ID(n, "msg_from_tv") && !/^you\b/i.test(label(n)))) continue;
    const title = label(t);
    let shown = title;
    let phone: string | undefined;
    if (looksLikePhone(title)) {
      const alias = inRow.map(label).find((x) => /^~/.test(x) && nameMatches(x, name));
      if (!alias) continue;
      phone = title;
      shown = alias.replace(/^~\s*/, "");
    } else if (!nameMatches(title, name)) continue;
    if (out.some((m) => m.name === shown && (m.phone ?? "") === (phone ?? ""))) continue;
    const date = inRow.find((n) => WA_ID(n, "conversations_row_date"));
    out.push({ name: shown, ...(phone ? { phone } : {}), ...(date ? { lastChat: label(date) } : {}), row: t });
    if (out.length >= MAX_MATCHES) break;
  }
  return out;
}

/** Search result rows whose title (or, for unsaved numbers, the shown profile name) matches `name`. */
export function matchesOnScreen(state: UiState, name: string): (ContactMatch & { row: UiNode })[] {
  const byId = matchesById(state, name);
  if (byId) return byId;
  const out: (ContactMatch & { row: UiNode })[] = [];
  for (const r of rowsOf(state)) {
    let shown = r.title;
    let phone: string | undefined;
    if (looksLikePhone(r.title)) {
      phone = r.title;
      const alias = r.texts.map(label).find((t) => t !== r.title && nameMatches(t, name));
      if (!alias) continue;
      shown = alias.replace(/^~\s*/, "");
    } else if (!nameMatches(r.title, name)) {
      continue;
    }
    if (out.some((m) => m.name === shown && (m.phone ?? "") === (phone ?? ""))) continue;
    const date = r.texts.find((t) => DATE_ID.test(t.resourceId || ""));
    out.push({ name: shown, ...(phone ? { phone } : {}), ...(date ? { lastChat: label(date) } : {}), row: r.node });
    if (out.length >= MAX_MATCHES) break;
  }
  return out;
}

const noResults = (state: UiState) => flatten(state.a11y_tree).some((n) => /^no (results|chats, contacts or messages) found/i.test(label(n)));

/** Contact info lists the number as its own line. Only trusted when the screen also shows the name. */
export function phoneOnInfo(state: UiState, name: string): string | undefined {
  const nodes = flatten(state.a11y_tree);
  if (state.phone_state?.packageName !== WHATSAPP || !nodes.some((n) => nameMatches(label(n), name))) return undefined;
  return nodes.map(label).find(looksLikePhone);
}

export class WhatsAppContactFinder implements ContactFinder {
  private api: PhoneApi;
  private opts: Required<FinderOptions>;
  constructor(api: PhoneApi, opts: FinderOptions = {}) {
    this.api = api;
    this.opts = { timeoutMs: 90_000, maxSteps: 60, settleMs: 1500, pollMs: 1000, cleanupMs: 10_000, ...opts };
  }

  async find(deviceId: string, name: string): Promise<FindResult> {
    if (!name.trim()) return { status: "error", reason: "empty_name" };
    const run = new Run(this.api, deviceId, this.opts, Date.now() + this.opts.timeoutMs, this.opts.maxSteps);
    let found: ContactMatch[] | undefined;
    try {
      // Right after a resume the phone reports "ready" a few seconds before it can answer; retry briefly.
      let installed: string[] | undefined;
      for (let i = 0; !installed; i++) {
        if (i) await sleep(2500);
        installed = await run.do(() => this.api.packages(deviceId)).catch((e) => { if (e instanceof Stop || i >= 3) throw e; return undefined; });
      }
      if (!installed.includes(WHATSAPP)) return { status: "error", reason: "whatsapp_not_installed" };
      // After a cold wake WhatsApp can show its chat list and then drop back to the home screen; start over then.
      let hits: (ContactMatch & { row: UiNode })[] | undefined;
      for (let attempt = 0; !hits; attempt++) {
        try {
          await run.toMain();
          hits = await run.search(name);
        } catch (e) {
          if (!(e instanceof Stop) || attempt >= 2 || !["search_unavailable", "whatsapp_not_open"].includes(e.reason)) throw e;
          await sleep(3000);
        }
      }
      found = hits.map(({ row: _row, ...m }) => m);
      for (const [i, m] of found.entries()) {
        if (m.phone) continue;
        const phone = await run.phoneFromInfo(name, i, m.name);
        if (phone) m.phone = phone;
      }
      return { status: "ok", matches: found };
    } catch (e) {
      // Running out of time while looking up numbers still returns the names; the caller asks for the rest.
      if (found) return { status: "ok", matches: found };
      if (!(e instanceof Stop)) console.error(`[contacts] ${e instanceof MobilerunError ? `phone_error ${e.status} ${e.code}` : e instanceof Error ? `${e.name}: ${e.message}` : "error"}`);
      return { status: "error", reason: e instanceof Stop ? e.reason : e instanceof MobilerunError ? "phone_error" : "unexpected_error" };
    } finally {
      await run.cleanup(this.opts.cleanupMs);
    }
  }
}

class Run {
  private api: PhoneApi;
  private id: string;
  private o: Required<FinderOptions>;
  private deadline: number;
  private stepsLeft: number;

  constructor(api: PhoneApi, id: string, o: Required<FinderOptions>, deadline: number, steps: number) {
    this.api = api;
    this.id = id;
    this.o = o;
    this.deadline = deadline;
    this.stepsLeft = steps;
  }

  /** One phone call, bounded by the remaining time and step budget. */
  async do<T>(fn: () => Promise<T>): Promise<T> {
    const left = this.deadline - Date.now();
    if (left <= 0) throw new Stop("timeout");
    if (this.stepsLeft-- <= 0) throw new Stop("too_many_steps");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Stop("timeout")), left); });
    try {
      return await Promise.race([fn(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async wait(ms: number) {
    if (Date.now() + ms > this.deadline) throw new Stop("timeout");
    await sleep(ms);
  }

  private read() { return this.do(() => this.api.uiState(this.id)); }
  private back() { return this.do(() => this.api.globalAction(this.id, 1)); }
  private async tapNode(n: UiNode) {
    const { x, y } = center(n);
    await this.do(() => this.api.tap(this.id, x, y));
  }

  /** Opens WhatsApp and backs out of whatever screen it was left on. */
  async toMain(): Promise<UiState> {
    await this.do(() => this.api.startApp(this.id, WHATSAPP));
    await this.wait(this.o.settleMs);
    for (let i = 0; i < 8; i++) {
      const state = await this.read();
      if (isSignedOut(state)) throw new Stop("whatsapp_signed_out");
      if (isMainScreen(state)) return state;
      if (state.phone_state?.packageName !== WHATSAPP) {
        // Right after a wake WhatsApp can take several seconds to come up, and the first launch is sometimes dropped.
        if (i % 2 === 1) await this.do(() => this.api.startApp(this.id, WHATSAPP));
        if (i === 7) throw new Stop("whatsapp_not_open");
      } else {
        await this.back();
      }
      await this.wait(this.o.settleMs);
    }
    throw new Stop("whatsapp_main_unreachable");
  }

  async search(name: string): Promise<(ContactMatch & { row: UiNode })[]> {
    let state = await this.read();
    const entry = searchEntry(state);
    if (!entry) throw new Stop("search_unavailable");
    await this.tapNode(entry);
    let field: UiNode | undefined;
    for (let i = 0; i < 4 && !field; i++) {
      await this.wait(this.o.settleMs);
      state = await this.read();
      field = searchField(state);
    }
    if (!field) throw new Stop("search_unavailable");
    if (!state.phone_state?.isEditable) await this.tapNode(field);
    await this.do(() => this.api.typeText(this.id, name.trim(), true));
    for (let i = 0; i < 4; i++) {
      await this.wait(i === 0 ? this.o.settleMs : this.o.pollMs);
      state = await this.read();
      if (state.phone_state?.packageName !== WHATSAPP) throw new Stop("whatsapp_not_open");
      const hits = matchesOnScreen(state, name);
      if (hits.length || noResults(state)) return hits;
    }
    return [];
  }

  /** Results row -> chat -> contact info, at most 3 steps, then back to the results. */
  async phoneFromInfo(spoken: string, index: number, name: string): Promise<string | undefined> {
    let state = await this.read();
    const hit = matchesOnScreen(state, spoken)[index];
    if (!hit || hit.name !== name) return undefined;
    const row = hit.row;
    await this.tapNode(row);
    await this.wait(this.o.settleMs);
    state = await this.read();
    if (state.phone_state?.packageName !== WHATSAPP || !headerMatches(state, name, "")) {
      await this.back();
      await this.wait(this.o.settleMs);
      return undefined;
    }
    const h = state.device_context?.screen_bounds?.height ?? 2400;
    const header = flatten(state.a11y_tree).find((n) => n.boundsInScreen && n.boundsInScreen.bottom <= h * 0.2 && nameMatches(label(n), name));
    let phone: string | undefined;
    let depth = 1;
    if (header) {
      await this.tapNode(header);
      await this.wait(this.o.settleMs);
      depth = 2;
      phone = phoneOnInfo(await this.read(), name);
    }
    for (let i = 0; i < depth; i++) {
      await this.back();
      await this.wait(this.o.settleMs);
    }
    return phone;
  }

  /** Best effort, with its own small budget: back out until WhatsApp's main screen shows. */
  async cleanup(budgetMs: number) {
    this.deadline = Date.now() + budgetMs;
    this.stepsLeft = 12;
    try {
      for (let i = 0; i < 5; i++) {
        const state = await this.read();
        if (state.phone_state?.packageName !== WHATSAPP || isMainScreen(state) || isSignedOut(state)) return;
        await this.back();
        await this.wait(Math.min(this.o.settleMs, 1000));
      }
    } catch { /* leaving the phone as is beats failing the lookup */ }
  }
}
