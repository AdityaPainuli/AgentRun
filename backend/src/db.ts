import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Stores who owns which phone, each send request (for exactly-once), and timing/cost events.
// Never stores message text, contacts, audio or secrets: requests keep only a status and a reason.

export type RequestStatus =
  | "in_progress"
  | "sent" | "submitted_unconfirmed" | "not_sent" | "uncertain" // WhatsApp sends
  | "completed" | "failed" | "timed_out" | "running"; // errands

export interface RequestRow {
  request_id: string;
  user_id: string;
  kind: string;
  status: RequestStatus;
  reason: string | null;
  created_at: number;
  finished_at: number | null;
}

export class Db {
  readonly sql: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        token_hash TEXT UNIQUE NOT NULL,
        invite_code TEXT UNIQUE NOT NULL,
        device_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requests (
        request_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        outcome TEXT,
        reason TEXT,
        resume_ms INTEGER,
        action_ms INTEGER,
        total_ms INTEGER,
        ready_ms INTEGER,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT,
        data_json TEXT,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_user ON memory (user_id, updated_at);
    `);
  }

  userByTokenHash(hash: string) {
    return this.sql.prepare("SELECT * FROM users WHERE token_hash = ?").get(hash) as
      { id: string; device_id: string | null } | undefined;
  }

  inviteUsed(code: string) {
    return !!this.sql.prepare("SELECT 1 FROM users WHERE invite_code = ?").get(code);
  }

  createUser(id: string, tokenHash: string, inviteCode: string) {
    this.sql.prepare("INSERT INTO users (id, token_hash, invite_code, created_at) VALUES (?, ?, ?, ?)")
      .run(id, tokenHash, inviteCode, Date.now());
  }

  setDevice(userId: string, deviceId: string | null) {
    this.sql.prepare("UPDATE users SET device_id = ? WHERE id = ?").run(deviceId, userId);
  }

  /** Claims a request ID. Returns false if it was seen before, so a repeat never runs twice. */
  claimRequest(requestId: string, userId: string, kind: string): boolean {
    const r = this.sql.prepare(
      "INSERT OR IGNORE INTO requests (request_id, user_id, kind, status, created_at) VALUES (?, ?, ?, 'in_progress', ?)",
    ).run(requestId, userId, kind, Date.now());
    return r.changes === 1;
  }

  finishRequest(requestId: string, status: RequestStatus, reason: string | null) {
    this.sql.prepare("UPDATE requests SET status = ?, reason = ?, finished_at = ? WHERE request_id = ?")
      .run(status, reason, Date.now(), requestId);
  }

  getRequest(requestId: string, userId: string) {
    return this.sql.prepare("SELECT * FROM requests WHERE request_id = ? AND user_id = ?").get(requestId, userId) as
      RequestRow | undefined;
  }

  logEvent(e: { userId: string; kind: string; outcome?: string; reason?: string | null; resumeMs?: number; actionMs?: number; totalMs?: number; readyMs?: number }) {
    this.sql.prepare(
      "INSERT INTO events (user_id, kind, outcome, reason, resume_ms, action_ms, total_ms, ready_ms, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(e.userId, e.kind, e.outcome ?? null, e.reason ?? null, e.resumeMs ?? null, e.actionMs ?? null, e.totalMs ?? null, e.readyMs ?? null, Date.now());
  }

  metrics(userId?: string) {
    const where = userId ? "WHERE user_id = ?" : "";
    const args = userId ? [userId] : [];
    const rows = this.sql.prepare(`
      SELECT kind, outcome, COUNT(*) AS count,
             CAST(AVG(resume_ms) AS INTEGER) AS avg_resume_ms,
             CAST(AVG(total_ms) AS INTEGER) AS avg_total_ms,
             SUM((ready_ms + 59999) / 60000) AS est_billed_minutes
      FROM events ${where} GROUP BY kind, outcome ORDER BY kind, outcome`).all(...args);
    return rows;
  }
}
