import type { Device } from "../api";
import { ApiError } from "../api";
import { CheckIcon, DashIcon, XIcon } from "./icons";
import type { TurnStatus, TurnStep } from "./types";

export const errText = (e: unknown) =>
  e instanceof ApiError ? e.message || "Something went wrong." : e instanceof Error ? e.message : "Something went wrong.";

export type PhoneState = "none" | "asleep" | "waking" | "ready" | "unknown";

export function phoneState(device: Device | null | undefined): PhoneState {
  if (device === undefined) return "unknown";
  if (device === null) return "none";
  if (device.state === "ready") return "ready";
  if (device.state === "stopped" || device.state === "stopping") return "asleep";
  return "waking";
}

const PHONE_LABEL: Record<PhoneState, string> = {
  none: "No cloud phone", asleep: "Phone asleep", waking: "Phone waking", ready: "Phone ready", unknown: "Phone…",
};

export function PhonePill({ state }: { state: PhoneState }) {
  return <span className={`d-pill phone-${state}`}><span className="d-pill-dot" />{PHONE_LABEL[state]}</span>;
}

const STATUS_LABEL: Record<TurnStatus, string> = {
  planning: "Planning", needs_input: "Needs you", needs_confirm: "Waiting for OK", running: "Working",
  done: "Done", failed: "Failed", cancelled: "Cancelled",
};

export function StatusPill({ status }: { status: TurnStatus }) {
  return <span className={`d-pill status-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function StepIcon({ status }: { status: TurnStep["status"] }) {
  if (status === "done") return <span className="step-icon done"><CheckIcon size={14} /></span>;
  if (status === "active") return <span className="step-icon active" aria-label="In progress"><span className="spinner" /></span>;
  if (status === "failed") return <span className="step-icon failed"><XIcon size={14} /></span>;
  if (status === "skipped") return <span className="step-icon skipped"><DashIcon size={14} /></span>;
  return <span className="step-icon pending" aria-label="Pending" />;
}

export const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

export function Avatar({ name }: { name: string }) {
  return <span className="avatar" aria-hidden="true">{initials(name)}</span>;
}

export function maskPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return digits.length < 2 ? "••••" : `•••• •••• ${digits.slice(-2)}`;
}

export function timeAgo(ms: number) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

export const isActive = (s: TurnStatus) => s === "planning" || s === "running" || s === "needs_input" || s === "needs_confirm";
