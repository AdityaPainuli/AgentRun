// Copied from backend/src/contracts.ts (the web build can't import from backend). Keep in sync.

export type TurnSource = "app" | "lock_screen" | "earbud";

export type TurnStatus = "planning" | "needs_input" | "needs_confirm" | "running" | "done" | "failed" | "cancelled";

export type SkillName = "send_message" | "find_contact" | "lookup" | "remember" | "answer";

export type Risk = "read_only" | "sends" | "spends";

export interface TurnStep {
  id: string;
  skill: SkillName;
  title: string;
  detail?: string;
  risk: Risk;
  status: "pending" | "active" | "done" | "failed" | "skipped";
}

export interface QuestionOption { id: string; label: string; detail?: string }

export interface Question {
  id: string;
  prompt: string;
  options: QuestionOption[];
  allowFreeText: boolean;
  expiresAt: number;
}

export interface ConfirmRequest {
  actionId: string;
  skill: "send_message";
  app: "whatsapp";
  to: { name: string; phone: string };
  message: string;
  summary: string;
  expiresAt: number;
}

export interface MemoryProposal { id: string; kind: MemoryKind; title: string; detail?: string; data?: Record<string, unknown> }

export interface Turn {
  id: string;
  requestId: string;
  source: TurnSource;
  text: string;
  status: TurnStatus;
  say: string;
  steps: TurnStep[];
  question?: Question;
  confirm?: ConfirmRequest;
  remember?: MemoryProposal;
  result?: { summary: string; output?: unknown };
  error?: { code: string; message: string };
  createdAt: number;
  updatedAt: number;
}

export type MemoryKind = "person" | "preference" | "place" | "rule";

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  title: string;
  detail?: string;
  data?: Record<string, unknown>;
  source: "user" | "learned";
  createdAt: number;
  updatedAt: number;
}

export interface GeoPoint { latitude: number; longitude: number }
