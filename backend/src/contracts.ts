// Shared shapes for Dot's assistant layer: turns (one spoken or typed request), memory, contact lookup
// and the language model. Every module and client codes against these; change them here first.
//
// HTTP API (all need `Authorization: Bearer <token>`):
//   POST   /v1/turns                 { requestId, text, source, location? }  -> Turn (202 while working)
//   GET    /v1/turns?active=1                                               -> { turns: Turn[] } newest first (active only with active=1)
//   GET    /v1/turns/:id                                                    -> Turn
//   POST   /v1/turns/:id/answer      { questionId, optionId? , text? }      -> Turn
//   POST   /v1/turns/:id/confirm     { actionId, decision: "send"|"cancel", editedMessage? } -> Turn
//   POST   /v1/turns/:id/cancel                                             -> Turn
//   POST   /v1/turns/:id/remember    { proposalId, accept }                 -> Turn
//   GET    /v1/memory                                                       -> { items: MemoryItem[] }
//   POST   /v1/memory                { kind, title, detail?, data? }        -> MemoryItem
//   PATCH  /v1/memory/:id            { title?, detail?, data? }             -> MemoryItem
//   DELETE /v1/memory/:id                                                   -> { ok: true }
//
// Clients poll GET /v1/turns/:id every 1.5 s while status is "planning" or "running".

export type TurnSource = "app" | "lock_screen" | "earbud";

export type TurnStatus =
  | "planning"       // brain is working out the steps
  | "needs_input"    // a question is waiting (see `question`)
  | "needs_confirm"  // a send/spend/book action is waiting for the user's yes (see `confirm`)
  | "running"        // executing on the cloud phone
  | "done"
  | "failed"
  | "cancelled";

export type SkillName =
  | "send_message"     // WhatsApp send (deterministic script, exactly once)
  | "find_contact"     // resolve a spoken name to a WhatsApp chat
  | "lookup"           // read-only errand: price_compare, medicine_prices, ticket_options, track_order
  | "remember"         // save something to memory
  | "answer";          // reply in words only, no phone needed

/** Read-only skills run without asking. Anything else that acts goes through `confirm`. */
export type Risk = "read_only" | "sends" | "spends";

export interface TurnStep {
  id: string;
  skill: SkillName;
  title: string;            // "Send a WhatsApp message"
  detail?: string;          // "“I'll be there in 5 minutes”"
  risk: Risk;
  status: "pending" | "active" | "done" | "failed" | "skipped";
}

export interface QuestionOption { id: string; label: string; detail?: string }

export interface Question {
  id: string;
  prompt: string;           // "Which Kabir?"
  options: QuestionOption[];
  allowFreeText: boolean;
  expiresAt: number;        // ms epoch; after this the turn is cancelled and nothing is sent
}

export interface ConfirmRequest {
  actionId: string;
  skill: "send_message";
  app: "whatsapp";
  to: { name: string; phone: string };   // phone shown masked by clients
  message: string;
  summary: string;          // spoken read-back: "WhatsApp to Kabir Singh: I'll be there in 5 minutes. Send it?"
  expiresAt: number;
}

export interface MemoryProposal { id: string; kind: MemoryKind; title: string; detail?: string; data?: Record<string, unknown> }

export interface Turn {
  id: string;
  requestId: string;
  source: TurnSource;
  text: string;
  status: TurnStatus;
  say: string;              // what the client shows and speaks right now
  steps: TurnStep[];
  question?: Question;
  confirm?: ConfirmRequest;
  remember?: MemoryProposal; // "Remember Kabir means Kabir Singh?" offered after success
  result?: { summary: string; output?: unknown };
  error?: { code: string; message: string };
  createdAt: number;
  updatedAt: number;
}

// ---------- Memory ----------

export type MemoryKind = "person" | "preference" | "place" | "rule";

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  title: string;            // "Kabir → Kabir Singh" | "Vegetarian" | "Home" | "Ask before spending over ₹500"
  detail?: string;          // "WhatsApp · friend"
  /** person: { alias, name, phone, app:"whatsapp" }; place: { label, city?, latitude?, longitude? }; rule: { maxSpendInr? } */
  data?: Record<string, unknown>;
  source: "user" | "learned";
  createdAt: number;
  updatedAt: number;
}

export interface MemoryStore {
  list(userId: string): MemoryItem[];
  get(userId: string, id: string): MemoryItem | undefined;
  add(userId: string, item: Omit<MemoryItem, "id" | "createdAt" | "updatedAt">): MemoryItem;
  update(userId: string, id: string, patch: Partial<Pick<MemoryItem, "title" | "detail" | "data">>): MemoryItem | undefined;
  remove(userId: string, id: string): boolean;
  /** People whose alias or name matches a spoken name (case-insensitive, whole-word). */
  findPeople(userId: string, spokenName: string): MemoryItem[];
  /** Items relevant to a request, for the model's context. At most `limit`, people first. */
  relevant(userId: string, text: string, limit?: number): MemoryItem[];
}

// ---------- Contact lookup on the cloud phone ----------

export interface ContactMatch { name: string; phone?: string; lastChat?: string }

export interface ContactFinder {
  /** Searches WhatsApp on the (already awake) cloud phone for chats matching `name`. Never sends anything. */
  find(deviceId: string, name: string): Promise<{ status: "ok"; matches: ContactMatch[] } | { status: "error"; reason: string }>;
}

// ---------- Language model ----------

export interface LlmTool { name: string; description: string; input_schema: Record<string, unknown> }

export interface LlmMessage { role: "user" | "assistant"; content: unknown }

export interface Llm {
  /** One model call. Returns the content blocks (text and tool_use) and stop reason. */
  call(req: { system: string; messages: LlmMessage[]; tools: LlmTool[]; maxTokens?: number }): Promise<{ content: Array<Record<string, unknown>>; stopReason: string }>;
}
