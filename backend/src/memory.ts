import { randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import type { MemoryItem, MemoryKind, MemoryStore } from "./contracts.ts";

// Per-user memory: people (alias -> WhatsApp contact), preferences, places and rules.
// Every query is scoped by user_id, so one user can never see or change another's items.

export const MEMORY_KINDS: MemoryKind[] = ["person", "preference", "place", "rule"];
export const TITLE_MAX = 120;
export const DETAIL_MAX = 300;
export const DATA_MAX_BYTES = 2048;

type NewItem = Omit<MemoryItem, "id" | "createdAt" | "updatedAt">;
type Patch = Partial<Pick<MemoryItem, "title" | "detail" | "data">>;

interface Row {
  id: string;
  kind: string;
  title: string;
  detail: string | null;
  data_json: string | null;
  source: string;
  created_at: number;
  updated_at: number;
}

function cleanTitle(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new Error("title is required");
  return v.trim().slice(0, TITLE_MAX);
}

function cleanDetail(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error("detail must be a string");
  return v.trim().slice(0, DETAIL_MAX) || undefined;
}

function cleanData(v: unknown): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("data must be an object");
  const json = JSON.stringify(v);
  if (Buffer.byteLength(json) > DATA_MAX_BYTES) throw new Error(`data is too large (max ${DATA_MAX_BYTES} bytes)`);
  return JSON.parse(json) as Record<string, unknown>;
}

function cleanKind(v: unknown): MemoryKind {
  if (!MEMORY_KINDS.includes(v as MemoryKind)) throw new Error(`kind must be one of ${MEMORY_KINDS.join(", ")}`);
  return v as MemoryKind;
}

/** Validates a POST /v1/memory body. Throws an Error whose message is safe to return as a 400. */
export function validateMemoryInput(body: unknown): NewItem {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const b = body as Record<string, unknown>;
  const item: NewItem = { kind: cleanKind(b.kind), title: cleanTitle(b.title), source: "user" };
  const detail = cleanDetail(b.detail);
  const data = cleanData(b.data);
  if (detail !== undefined) item.detail = detail;
  if (data !== undefined) item.data = data;
  return item;
}

/** Validates a PATCH /v1/memory/:id body. An empty detail clears it. Throws like validateMemoryInput. */
export function validateMemoryPatch(body: unknown): Patch {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const b = body as Record<string, unknown>;
  const patch: Patch = {};
  if ("title" in b) patch.title = cleanTitle(b.title);
  if ("detail" in b) patch.detail = cleanDetail(b.detail) ?? "";
  if ("data" in b) patch.data = cleanData(b.data);
  return patch;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True if `needle` appears in `haystack` as whole word(s), ignoring case. */
function containsWords(haystack: string, needle: string): boolean {
  const n = needle.trim().replace(/\s+/g, " ");
  if (!n) return false;
  const pattern = n.split(" ").map(escapeRe).join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "iu").test(haystack);
}

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "what", "when", "where", "near", "tonight", "today", "please", "some", "any", "me", "my"]);

function words(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w.length >= 3 && !STOP.has(w)) out.add(w);
  return out;
}

function personNames(item: MemoryItem): string[] {
  const d = item.data ?? {};
  return [d.alias, d.name].filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

function itemText(item: MemoryItem): string {
  const parts = [item.title, item.detail ?? ""];
  for (const v of Object.values(item.data ?? {})) if (typeof v === "string") parts.push(v);
  return parts.join(" ");
}

export class SqliteMemoryStore implements MemoryStore {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  private toItem(r: Row): MemoryItem {
    const item: MemoryItem = {
      id: r.id,
      kind: r.kind as MemoryKind,
      title: r.title,
      source: r.source === "learned" ? "learned" : "user",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
    if (r.detail) item.detail = r.detail;
    if (r.data_json) item.data = JSON.parse(r.data_json) as Record<string, unknown>;
    return item;
  }

  list(userId: string): MemoryItem[] {
    const rows = this.db.sql.prepare(
      "SELECT * FROM memory WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC",
    ).all(userId) as unknown as Row[];
    return rows.map((r) => this.toItem(r));
  }

  get(userId: string, id: string): MemoryItem | undefined {
    const r = this.db.sql.prepare("SELECT * FROM memory WHERE id = ? AND user_id = ?").get(id, userId) as unknown as Row | undefined;
    return r ? this.toItem(r) : undefined;
  }

  add(userId: string, input: NewItem): MemoryItem {
    const kind = cleanKind(input.kind);
    const title = cleanTitle(input.title);
    const detail = cleanDetail(input.detail);
    const data = cleanData(input.data);
    const source = input.source === "learned" ? "learned" : "user";
    const id = randomUUID();
    const now = Date.now();
    this.db.sql.prepare(
      "INSERT INTO memory (id, user_id, kind, title, detail, data_json, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, userId, kind, title, detail ?? null, data ? JSON.stringify(data) : null, source, now, now);
    return this.get(userId, id)!;
  }

  update(userId: string, id: string, patch: Patch): MemoryItem | undefined {
    const cur = this.get(userId, id);
    if (!cur) return undefined;
    const title = patch.title !== undefined ? cleanTitle(patch.title) : cur.title;
    const detail = "detail" in patch ? cleanDetail(patch.detail) : cur.detail;
    const data = "data" in patch ? cleanData(patch.data) : cur.data;
    // Strictly newest for this user, so list() order is stable even within one millisecond.
    const newest = (this.db.sql.prepare("SELECT MAX(updated_at) AS t FROM memory WHERE user_id = ?").get(userId) as { t: number | null }).t ?? 0;
    this.db.sql.prepare(
      "UPDATE memory SET title = ?, detail = ?, data_json = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(title, detail ?? null, data ? JSON.stringify(data) : null, Math.max(Date.now(), newest + 1), id, userId);
    return this.get(userId, id);
  }

  remove(userId: string, id: string): boolean {
    return this.db.sql.prepare("DELETE FROM memory WHERE id = ? AND user_id = ?").run(id, userId).changes === 1;
  }

  findPeople(userId: string, spokenName: string): MemoryItem[] {
    const spoken = spokenName.trim();
    if (!spoken) return [];
    const scored: Array<{ item: MemoryItem; score: number }> = [];
    for (const item of this.list(userId)) {
      if (item.kind !== "person") continue;
      const d = item.data ?? {};
      const alias = typeof d.alias === "string" ? d.alias : "";
      const name = typeof d.name === "string" ? d.name : "";
      const lower = spoken.toLowerCase();
      let score = 0;
      if (alias.trim().toLowerCase() === lower) score = 4;
      else if (name.trim().toLowerCase() === lower) score = 3;
      else if (alias && containsWords(alias, spoken)) score = 2;
      else if (name && containsWords(name, spoken)) score = 1;
      if (score) scored.push({ item, score });
    }
    // Stable sort keeps list() order (most recently updated first) within a score.
    return scored.sort((a, b) => b.score - a.score).map((s) => s.item);
  }

  relevant(userId: string, text: string, limit = 12): MemoryItem[] {
    const all = this.list(userId);
    const textWords = words(text);
    const people: MemoryItem[] = [];
    const rules: MemoryItem[] = [];
    const overlap: MemoryItem[] = [];
    const rest: MemoryItem[] = [];
    for (const item of all) {
      if (item.kind === "person" && personNames(item).some((n) => containsWords(text, n))) people.push(item);
      else if (item.kind === "rule") rules.push(item);
      else if ((item.kind === "preference" || item.kind === "place") && [...words(itemText(item))].some((w) => textWords.has(w))) overlap.push(item);
      else rest.push(item);
    }
    return [...people, ...rules, ...overlap, ...rest].slice(0, Math.max(0, limit));
  }
}
