import { api, newId, type Device } from "../api";
import type { GeoPoint, MemoryItem, MemoryKind, Turn } from "./types";

export const createTurn = (text: string, location?: GeoPoint) =>
  api<Turn>("POST", "/v1/turns", { requestId: newId(), text, source: "app", ...(location ? { location } : {}) });

export const listTurns = (activeOnly = false) =>
  api<{ turns: Turn[] }>("GET", activeOnly ? "/v1/turns?active=1" : "/v1/turns").then((r) => r.turns);

export const getTurn = (id: string) => api<Turn>("GET", `/v1/turns/${encodeURIComponent(id)}`);

export const answerTurn = (id: string, body: { questionId: string; optionId?: string; text?: string }) =>
  api<Turn>("POST", `/v1/turns/${encodeURIComponent(id)}/answer`, body);

export const confirmTurn = (id: string, body: { actionId: string; decision: "send" | "cancel"; editedMessage?: string }) =>
  api<Turn>("POST", `/v1/turns/${encodeURIComponent(id)}/confirm`, body);

export const cancelTurn = (id: string) => api<Turn>("POST", `/v1/turns/${encodeURIComponent(id)}/cancel`);

export const rememberTurn = (id: string, proposalId: string, accept: boolean) =>
  api<Turn>("POST", `/v1/turns/${encodeURIComponent(id)}/remember`, { proposalId, accept });

export const listMemory = () => api<{ items: MemoryItem[] }>("GET", "/v1/memory").then((r) => r.items);

export const addMemory = (item: { kind: MemoryKind; title: string; detail?: string; data?: Record<string, unknown> }) =>
  api<MemoryItem>("POST", "/v1/memory", item);

export const updateMemory = (id: string, patch: { title?: string; detail?: string; data?: Record<string, unknown> }) =>
  api<MemoryItem>("PATCH", `/v1/memory/${encodeURIComponent(id)}`, patch);

export const removeMemory = (id: string) => api<{ ok: true }>("DELETE", `/v1/memory/${encodeURIComponent(id)}`);

export const getDevice = () => api<{ device: Device | null }>("GET", "/v1/device").then((r) => r.device);
