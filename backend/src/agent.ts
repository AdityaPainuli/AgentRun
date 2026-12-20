// The agent layer: owns each user's cloud phone and runs actions on it.
// Wakes the phone only when needed, stops it after every action (success, failure or timeout),
// runs one action per user at a time, and never runs the same request ID twice.

import { MobilerunError, TERMINAL, sleep, waitForState, type PhoneApi, type TaskStatusInfo } from "./mobilerun.ts";
import { buildErrand, type ErrandInput, type ErrandKind } from "./errands.ts";
import { sendWhatsApp, type SendOptions, type SendResult } from "./whatsapp.ts";
import { parseIntent, type Contact } from "./intent.ts";
import type { Db } from "./db.ts";

export interface User { id: string; device_id: string | null }

export interface Location { latitude: number; longitude: number }

export interface ErrandResult {
  requestId: string;
  kind: ErrandKind;
  status: "running" | "completed" | "failed" | "timed_out";
  summary?: string;
  output?: unknown;
  reason?: string | null;
  steps?: number;
}

/** Network country for the cloud phone. The phone is hosted in the EU; this makes sites see an Indian connection. */
export const ERRAND_COUNTRY = "IN";

export interface AgentOptions { resumeTimeoutMs: number; idleTimeoutMinutes: number; send?: SendOptions; taskPollMs?: number }

export class Agent {
  private busy = new Set<string>();
  private api: PhoneApi;
  private db: Db;
  private opts: AgentOptions;
  /** Errand results live in memory only and expire after an hour; the database keeps just status and reason. */
  private errands = new Map<string, { userId: string; result: ErrandResult; at: number }>();

  constructor(api: PhoneApi, db: Db, opts: AgentOptions) {
    this.api = api;
    this.db = db;
    this.opts = opts;
  }

  /** Creates the user's cloud phone once. The idempotency key makes a retry return the same phone instead of a second one. */
  async provision(user: User) {
    if (user.device_id) return this.api.getDevice(user.device_id);
    const device = await this.api.createDevice(`agentrun-${user.id.slice(0, 8)}`, `agentrun-user-${user.id}`);
    this.db.setDevice(user.id, device.id);
    await waitForState(this.api, device.id, "ready", this.opts.resumeTimeoutMs);
    await this.api.setIdleTimeout(device.id, this.opts.idleTimeoutMinutes);
    return this.api.getDevice(device.id);
  }

  /** Brings the phone to `ready`. Returns how long the wake took (0 if it was already awake). */
  async wake(deviceId: string): Promise<number> {
    const start = Date.now();
    const { state } = await this.api.getDevice(deviceId);
    if (state === "ready") return 0;
    if (state === "stopping") await waitForState(this.api, deviceId, "stopped", this.opts.resumeTimeoutMs);
    if (state === "stopped" || state === "stopping") await this.api.resume(deviceId);
    else if (state === "terminated") throw new MobilerunError(410, "DEVICE_TERMINATED", "The cloud phone was removed.");
    await waitForState(this.api, deviceId, "ready", this.opts.resumeTimeoutMs);
    return Date.now() - start;
  }

  async stopQuietly(deviceId: string) {
    try {
      await this.api.stop(deviceId);
    } catch { /* the 5-minute idle timeout is the backstop */ }
  }

  /** Starts waking the phone without waiting, e.g. when the user presses the earbud, so it's ready by the time they say Send. */
  prewarm(user: User) {
    if (!user.device_id || this.busy.has(user.id)) return;
    const id = user.device_id;
    this.wake(id).then(
      (ms) => this.db.logEvent({ userId: user.id, kind: "prewarm", outcome: "ok", resumeMs: ms }),
      (e) => this.db.logEvent({ userId: user.id, kind: "prewarm", outcome: "error", reason: e instanceof MobilerunError ? e.code : "error" }),
    );
  }

  parse(utterance: string, contacts: Contact[]) {
    return parseIntent(utterance, contacts);
  }

  /**
   * Sends one confirmed WhatsApp message. Caller must have had the user say "Send" after the read-back.
   * Returns the stored result if this request ID was already handled.
   */
  async whatsappSend(user: User, requestId: string, contact: Contact, text: string): Promise<SendResult & { requestId: string; repeated?: boolean }> {
    const existing = this.db.getRequest(requestId, user.id);
    if (existing) {
      return { requestId, repeated: true, status: existing.status === "in_progress" ? "uncertain" : existing.status, reason: existing.reason,
        say: "That request was already handled. I won't send it again." };
    }
    if (!user.device_id) return { requestId, status: "not_sent", reason: "no_device", say: "Your cloud phone isn't set up yet. Nothing was sent." };
    if (this.busy.has(user.id)) return { requestId, status: "not_sent", reason: "busy", say: "Your cloud phone is still busy. Nothing was sent." };
    if (!this.db.claimRequest(requestId, user.id, "whatsapp_send")) {
      return { requestId, repeated: true, status: "uncertain", reason: "duplicate", say: "That request was already handled. I won't send it again." };
    }

    this.busy.add(user.id);
    const deviceId = user.device_id;
    const t0 = Date.now();
    let resumeMs = 0;
    let readyAt = 0;
    let result: SendResult;
    try {
      resumeMs = await this.wake(deviceId);
      readyAt = Date.now();
      result = await sendWhatsApp(this.api, deviceId, contact, text, this.opts.send);
    } catch (e) {
      const code = e instanceof MobilerunError ? e.code : "internal_error";
      // Errors before the tap are safe to report as not sent. sendWhatsApp catches tap errors itself.
      result = { status: "not_sent", reason: code, say: "I couldn't reach your cloud phone. Nothing was sent." };
    } finally {
      await this.stopQuietly(deviceId);
      this.busy.delete(user.id);
    }
    const end = Date.now();
    this.db.finishRequest(requestId, result.status, result.reason);
    this.db.logEvent({ userId: user.id, kind: "whatsapp_send", outcome: result.status, reason: result.reason, resumeMs,
      actionMs: readyAt ? end - readyAt : 0, totalMs: end - t0, readyMs: readyAt ? end - readyAt : 0 });
    return { requestId, ...result };
  }

  /**
   * Starts a read-only errand and returns at once; poll errandResult. Runs on the user's cloud phone,
   * routed through India and placed at the user's location, then stops the phone.
   */
  startErrand(user: User, requestId: string, kind: ErrandKind, input: ErrandInput, location?: Location): ErrandResult {
    const existing = this.errandResult(user, requestId);
    if (existing) return existing;
    const fail = (reason: string): ErrandResult => ({ requestId, kind, status: "failed", reason });
    if (!user.device_id) return fail("no_device");
    if (this.busy.has(user.id)) return fail("busy");
    if (!this.db.claimRequest(requestId, user.id, `errand:${kind}`)) return fail("duplicate");

    const result: ErrandResult = { requestId, kind, status: "running" };
    this.errands.set(requestId, { userId: user.id, result, at: Date.now() });
    this.busy.add(user.id);
    void this.runErrand(user.id, user.device_id, result, input, location);
    return result;
  }

  errandResult(user: User, requestId: string): ErrandResult | undefined {
    const now = Date.now();
    for (const [k, v] of this.errands) if (now - v.at > 3_600_000) this.errands.delete(k);
    const hit = this.errands.get(requestId);
    if (hit && hit.userId === user.id) return hit.result;
    const row = this.db.getRequest(requestId, user.id);
    if (!row || !row.kind.startsWith("errand:")) return undefined;
    // Older than an hour: the outcome is known, the details were dropped.
    return { requestId, kind: row.kind.slice(7) as ErrandKind, status: row.status === "in_progress" ? "failed" : (row.status as ErrandResult["status"]), reason: row.reason ?? "expired" };
  }

  private async runErrand(userId: string, deviceId: string, result: ErrandResult, input: ErrandInput, location?: Location) {
    const spec = buildErrand(result.kind, input);
    const t0 = Date.now();
    let resumeMs = 0;
    let readyAt = 0;
    let taskId: string | undefined;
    try {
      resumeMs = await this.wake(deviceId);
      readyAt = Date.now();
      if (location) await this.api.setLocation(deviceId, location.latitude, location.longitude);
      const task = await this.api.runTask({
        deviceId,
        task: spec.task,
        systemPrompt: spec.systemPrompt,
        outputSchema: spec.outputSchema,
        maxSteps: spec.maxSteps,
        executionTimeout: spec.executionTimeout,
        llmModel: "mobilerun/mobile-agent-fast",
        vpnCountry: ERRAND_COUNTRY,
      }, `agentrun-errand-${result.requestId}`);
      taskId = task.id;

      const deadline = Date.now() + (spec.executionTimeout + 60) * 1000;
      let st: TaskStatusInfo = { status: task.status };
      let pollErrors = 0;
      while (!TERMINAL.includes(st.status) && Date.now() < deadline) {
        await sleep(this.opts.taskPollMs ?? 5000);
        try {
          st = await this.api.taskStatus(taskId);
          pollErrors = 0;
        } catch (e) {
          // A failed status check doesn't mean the task failed: the agent keeps running on the phone.
          if (++pollErrors >= 6) throw e;
          console.error(`[errand ${result.requestId}] status check failed (${pollErrors}/6): ${e instanceof Error ? e.message : e}`);
          continue;
        }
        result.steps = st.steps ?? undefined;
      }
      if (!TERMINAL.includes(st.status)) {
        await this.api.cancelTask(taskId).catch(() => {});
        Object.assign(result, { status: "timed_out", reason: "task_timeout" });
      } else if (st.status === "completed" && st.succeeded !== false) {
        const out = st.output as { summary?: string } | null | undefined;
        Object.assign(result, { status: "completed", output: st.output ?? null, summary: out?.summary ?? st.message ?? undefined, reason: null });
      } else {
        Object.assign(result, { status: "failed", reason: st.status === "cancelled" ? "cancelled" : "agent_failed", summary: st.message ?? undefined });
      }
    } catch (e) {
      console.error(`[errand ${result.requestId}] ${e instanceof MobilerunError ? e.code : "error"}: ${e instanceof Error ? e.message : e}`);
      if (taskId) await this.api.cancelTask(taskId).catch(() => {});
      Object.assign(result, { status: "failed", reason: e instanceof MobilerunError ? e.code : "internal_error" });
    } finally {
      await this.stopQuietly(deviceId);
      this.busy.delete(userId);
    }
    const end = Date.now();
    this.db.finishRequest(result.requestId, result.status, result.reason ?? null);
    this.db.logEvent({ userId, kind: `errand:${result.kind}`, outcome: result.status, reason: result.reason, resumeMs,
      actionMs: readyAt ? end - readyAt : 0, totalMs: end - t0, readyMs: readyAt ? end - readyAt : 0 });
  }
}
