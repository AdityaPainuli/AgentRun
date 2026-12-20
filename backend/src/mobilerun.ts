// Thin REST client for the Mobilerun Cloud API (https://docs.mobilerun.ai/api-reference).
// Only the calls the walk MVP needs. The API key never leaves this module.

export type DeviceState =
  | "creating" | "assigned" | "ready" | "rebooting" | "resetting" | "stopping" | "stopped"
  | "migrating" | "maintenance" | "disconnected" | "terminated" | "unknown";

export interface Device {
  id: string;
  name: string;
  state: DeviceState;
  region?: string;
  idleTimeoutMinutes?: number;
}

export interface UiNode {
  className?: string;
  packageName?: string;
  resourceId?: string;
  text?: string;
  contentDescription?: string;
  hint?: string;
  boundsInScreen?: { left: number; top: number; right: number; bottom: number };
  isClickable?: boolean;
  isEditable?: boolean;
  isVisibleToUser?: boolean;
  children?: UiNode[];
}

export interface UiState {
  phone_state?: { packageName?: string; currentApp?: string; keyboardVisible?: boolean; isEditable?: boolean };
  device_context?: { screen_bounds?: { width: number; height: number } };
  a11y_tree?: UiNode;
}

export type TaskStatus = "queued" | "created" | "running" | "paused" | "cancelling" | "completed" | "failed" | "cancelled";

export interface TaskRequest {
  deviceId: string;
  task: string;
  systemPrompt?: string;
  outputSchema?: Record<string, unknown>;
  maxSteps?: number;
  executionTimeout?: number;
  llmModel?: string;
  vpnCountry?: string;
}

export interface TaskStatusInfo {
  status: TaskStatus;
  succeeded?: boolean | null;
  message?: string | null;
  output?: unknown;
  steps?: number;
}

export const TERMINAL: TaskStatus[] = ["completed", "failed", "cancelled"];

export class MobilerunError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The subset of the client the rest of the backend uses, so tests can swap in a fake phone. */
export interface PhoneApi {
  getDevice(id: string): Promise<Device>;
  createDevice(name: string, idempotencyKey: string): Promise<Device>;
  stop(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  deleteDevice(id: string): Promise<void>;
  setIdleTimeout(id: string, minutes: number): Promise<void>;
  packages(id: string): Promise<string[]>;
  uiState(id: string): Promise<UiState>;
  openDeepLink(id: string, deepLink: string, packageName?: string): Promise<void>;
  tap(id: string, x: number, y: number): Promise<void>;
  globalAction(id: string, action: 1 | 2 | 3): Promise<void>;
  createStreamToken(id: string, origin: string, ttlSeconds: number): Promise<{ key: string; keyId: string; expiresAt: string }>;
  setLocation(id: string, latitude: number, longitude: number): Promise<void>;
  runTask(req: TaskRequest, idempotencyKey: string): Promise<{ id: string; status: TaskStatus }>;
  taskStatus(taskId: string): Promise<TaskStatusInfo>;
  cancelTask(taskId: string): Promise<void>;
  /** Types into the focused field (POST /devices/{id}/keyboard). */
  typeText(id: string, text: string, clear?: boolean): Promise<void>;
  /** Launches an app's main activity (PUT /devices/{id}/apps/{packageName}). */
  startApp(id: string, packageName: string): Promise<void>;
}

export class Mobilerun implements PhoneApi {
  private apiKey: string;
  private baseUrl: string;
  constructor(apiKey: string, baseUrl = "https://api.mobilerun.ai/v1") {
    if (!apiKey) throw new Error("MOBILERUN_API_KEY is not set in backend/.env");
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
  }

  private async call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let code = `http_${res.status}`;
      let msg = res.statusText;
      try {
        const j = JSON.parse(text);
        code = j.code ?? code;
        msg = j.detail ?? j.message ?? j.title ?? msg;
      } catch { /* non-JSON error body */ }
      throw new MobilerunError(res.status, code, msg);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  getDevice(id: string) { return this.call<Device>("GET", `/devices/${id}`); }

  createDevice(name: string, idempotencyKey: string) {
    return this.call<Device>("POST", "/devices?deviceType=android_cloud_phone&billing=minute",
      { name, timezone: "Asia/Kolkata" }, { "Idempotency-Key": idempotencyKey });
  }

  async stop(id: string) { await this.call("POST", `/devices/${id}/stop`); }
  async resume(id: string) { await this.call("POST", `/devices/${id}/resume`); }
  async deleteDevice(id: string) { await this.call("DELETE", `/devices/${id}`, {}); }
  async setIdleTimeout(id: string, minutes: number) { await this.call("PUT", `/devices/${id}/idle-timeout`, { minutes }); }
  packages(id: string) { return this.call<string[]>("GET", `/devices/${id}/packages`); }
  uiState(id: string) { return this.call<UiState>("GET", `/devices/${id}/ui-state?filter=false`); }

  async openDeepLink(id: string, deepLink: string, packageName?: string) {
    await this.call("POST", `/devices/${id}/apps/open-deep-link`, { deepLink, ...(packageName ? { packageName } : {}) });
  }

  async tap(id: string, x: number, y: number) { await this.call("POST", `/devices/${id}/tap`, { x, y }); }
  async globalAction(id: string, action: 1 | 2 | 3) { await this.call("POST", `/devices/${id}/global`, { action }); }

  createStreamToken(id: string, origin: string, ttlSeconds: number) {
    return this.call<{ key: string; keyId: string; expiresAt: string }>("POST", "/identity/stream-keys",
      { deviceId: id, ttlSeconds, allowedOrigins: [origin] });
  }

  async setLocation(id: string, latitude: number, longitude: number) {
    await this.call("POST", `/devices/${id}/location`, { latitude, longitude });
  }

  runTask(req: TaskRequest, idempotencyKey: string) {
    return this.call<{ id: string; status: TaskStatus }>("POST", "/tasks", req, { "Idempotency-Key": idempotencyKey });
  }

  taskStatus(taskId: string) { return this.call<TaskStatusInfo>("GET", `/tasks/${taskId}/status`); }
  async cancelTask(taskId: string) { await this.call("POST", `/tasks/${taskId}/cancel`); }

  async typeText(id: string, text: string, clear = false) { await this.call("POST", `/devices/${id}/keyboard`, { text, clear }); }
  async startApp(id: string, packageName: string) { await this.call("PUT", `/devices/${id}/apps/${encodeURIComponent(packageName)}`, {}); }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until the device reaches `want`. Reading state does not count as activity, so this never keeps a phone awake. */
export async function waitForState(api: PhoneApi, id: string, want: DeviceState, timeoutMs: number, everyMs = 1000): Promise<void> {
  const end = Date.now() + timeoutMs;
  let last: DeviceState | undefined;
  while (Date.now() < end) {
    last = (await api.getDevice(id)).state;
    if (last === want) return;
    if (last === "terminated") throw new MobilerunError(410, "DEVICE_TERMINATED", "The cloud phone was removed.");
    await sleep(everyMs);
  }
  throw new MobilerunError(504, "DEVICE_WAIT_TIMEOUT", `Phone did not reach ${want} in time (last state: ${last}).`);
}
