// Calls the AgentRun backend. The token is a pilot invite token, kept in localStorage for this test console only.

const TOKEN_KEY = "agentrun.token";

export const auth = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = auth.get();
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) auth.clear();
    throw new ApiError(res.status, data?.error?.code ?? `http_${res.status}`, data?.error?.message ?? res.statusText);
  }
  return data as T;
}

export const newId = () => crypto.randomUUID();

export type ErrandKind = "price_compare" | "track_order" | "medicine_prices" | "ticket_options";

export interface ErrandResult {
  requestId: string;
  kind: ErrandKind;
  /** Only on the start response: the city used and whether it was typed or worked out from this device's location. */
  city?: string | null;
  citySource?: "typed" | "device_location" | null;
  status: "running" | "completed" | "failed" | "timed_out";
  summary?: string;
  output?: { summary?: string; results?: Record<string, unknown>[]; orders?: Record<string, unknown>[] } | null;
  reason?: string | null;
  steps?: number;
}

export interface Device { id: string; name: string; state: string; region?: string }
export interface Contact { name: string; phone: string }
