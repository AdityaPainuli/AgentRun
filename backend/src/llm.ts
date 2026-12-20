// Calls the Anthropic Messages API over plain fetch (no SDK: the backend has no runtime dependencies).
// The key is held privately and never logged; errors carry only the HTTP status and error type.

import type { Llm, LlmMessage, LlmTool } from "./contracts.ts";

export const DEFAULT_MODEL = "claude-haiku-5-5";
const API_VERSION = "2026-10-21";

export interface AnthropicLlmOptions {
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Wait before the single retry, when the API sends no retry-after. */
  retryDelayMs?: number;
  fetch?: typeof fetch;
}

export class LlmError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`LLM call failed (${status} ${code})`);
    this.status = status;
    this.code = code;
  }
}

const retryable = (status: number) => status === 429 || status >= 500;

export class AnthropicLlm implements Llm {
  #key: string;
  private model: string;
  private baseUrl: string;
  private timeoutMs: number;
  private retryDelayMs: number;
  private fetchImpl: typeof fetch;

  constructor(apiKey: string, opts: AnthropicLlmOptions = {}) {
    if (!apiKey) throw new Error("AnthropicLlm needs an API key.");
    this.#key = apiKey;
    this.model = opts.model ?? DEFAULT_MODEL;
    this.baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.retryDelayMs = opts.retryDelayMs ?? 1000;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async call(req: { system: string; messages: LlmMessage[]; tools: LlmTool[]; maxTokens?: number }) {
    const body = JSON.stringify({
      model: this.model,
      max_tokens: req.maxTokens ?? 2048,
      system: req.system,
      messages: req.messages,
      tools: req.tools,
      tool_choice: { type: "auto" },
      // Planning is short and latency-sensitive: keep thinking light.
      output_config: { effort: "low" },
    });
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": this.#key, "anthropic-version": API_VERSION },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (attempt === 0) { await wait(this.retryDelayMs); continue; }
        throw new LlmError(0, e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network_error");
      }
      if (res.ok) {
        const data = await res.json() as { content?: unknown; stop_reason?: unknown };
        const content = Array.isArray(data.content) ? data.content.filter((b): b is Record<string, unknown> => !!b && typeof b === "object") : [];
        return { content, stopReason: typeof data.stop_reason === "string" ? data.stop_reason : "unknown" };
      }
      if (attempt === 0 && retryable(res.status)) {
        const after = Number(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => {});
        await wait(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 10_000) : this.retryDelayMs);
        continue;
      }
      let code = "api_error";
      try {
        const err = await res.json() as { error?: { type?: unknown } };
        if (typeof err.error?.type === "string") code = err.error.type;
      } catch { /* keep the generic code */ }
      throw new LlmError(res.status, code);
    }
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
