// Sends one WhatsApp text from the cloud phone with a fixed script, no AI agent:
// open wa.me with the number and text, check the chat and the text, tap Send once, then check
// the message appears. Every check before the tap fails safe ("not_sent"). After the tap we
// never tap again: if we can't confirm, the answer is "submitted_unconfirmed" or "uncertain".

import { sleep, type PhoneApi, type UiNode, type UiState } from "./mobilerun.ts";
import { toWaNumber } from "./intent.ts";
import type { RequestStatus } from "./db.ts";

export const WHATSAPP = "com.whatsapp";

export interface SendResult {
  status: Exclude<RequestStatus, "in_progress">;
  reason: string | null;
  /** What to say through the earbuds. Never claims more than we know. */
  say: string;
  deliveryState?: "pending" | "sent" | "delivered" | "read";
}

export function flatten(root: UiNode | undefined): UiNode[] {
  const out: UiNode[] = [];
  const walk = (n?: UiNode) => {
    if (!n) return;
    out.push(n);
    n.children?.forEach(walk);
  };
  walk(root);
  return out;
}

const label = (n: UiNode) => (n.text || n.contentDescription || "").trim();
const center = (n: UiNode) => {
  const b = n.boundsInScreen!;
  return { x: Math.round((b.left + b.right) / 2), y: Math.round((b.top + b.bottom) / 2) };
};

const SIGNED_OUT_MARKERS = [/agree and continue/i, /link (a|as companion) device/i, /enter your phone number/i, /verify your phone number/i, /restore backup/i];

export function isSignedOut(state: UiState): boolean {
  if (state.phone_state?.packageName !== WHATSAPP) return false;
  return flatten(state.a11y_tree).some((n) => SIGNED_OUT_MARKERS.some((re) => re.test(label(n))));
}

/** The chat header must name the contact or show their number. Looks only at the top fifth of the screen. */
export function headerMatches(state: UiState, name: string, waNumber: string): boolean {
  const h = state.device_context?.screen_bounds?.height ?? 2400;
  const top = flatten(state.a11y_tree).filter((n) => n.boundsInScreen && n.boundsInScreen.bottom <= h * 0.2);
  const want = name.toLowerCase().trim();
  return top.some((n) => {
    const t = label(n).toLowerCase();
    if (!t) return false;
    if (want && t.includes(want)) return true;
    const digits = t.replace(/\D/g, "");
    return digits.length >= 10 && waNumber.endsWith(digits.slice(-10));
  });
}

export function composer(state: UiState): UiNode | undefined {
  const editable = flatten(state.a11y_tree).filter((n) => n.isEditable && n.boundsInScreen);
  // The message box is the lowest editable field on the screen.
  return editable.sort((a, b) => b.boundsInScreen!.bottom - a.boundsInScreen!.bottom)[0];
}

export function sendButton(state: UiState): UiNode | undefined {
  return flatten(state.a11y_tree).find((n) =>
    n.boundsInScreen && n.isClickable !== false &&
    (/^send$/i.test((n.contentDescription || "").trim()) || /:id\/send$/.test(n.resourceId || "")));
}

/** After sending: the composer is empty and the newest bubble with our text carries a status icon. */
export function deliveryState(state: UiState, text: string): SendResult["deliveryState"] | "missing" {
  const nodes = flatten(state.a11y_tree);
  const box = composer(state);
  const boxBottom = box?.boundsInScreen?.top ?? Infinity;
  const bubbles = nodes.filter((n) => n.text?.trim() === text.trim() && !n.isEditable && n.boundsInScreen && n.boundsInScreen.bottom <= boxBottom);
  if (!bubbles.length) return "missing";
  const last = bubbles.sort((a, b) => b.boundsInScreen!.bottom - a.boundsInScreen!.bottom)[0].boundsInScreen!;
  // WhatsApp labels the tick icon "Pending" / "Sent" / "Delivered" / "Read" on the bubble's row.
  const status = nodes.find((n) => {
    const b = n.boundsInScreen;
    return b && b.top >= last.top - 4 && b.bottom <= last.bottom + 40 && /^(pending|sent|delivered|read)$/i.test((n.contentDescription || "").trim());
  });
  return (status?.contentDescription?.trim().toLowerCase() as SendResult["deliveryState"]) ?? "pending";
}

export interface SendOptions { settleMs?: number; confirmMs?: number; pollMs?: number }

export async function sendWhatsApp(api: PhoneApi, deviceId: string, to: { name: string; phone: string }, text: string, opts: SendOptions = {}): Promise<SendResult> {
  const { settleMs = 2500, confirmMs = 15_000, pollMs = 1500 } = opts;
  const notSent = (reason: string, say: string): SendResult => ({ status: "not_sent", reason, say: `${say} Nothing was sent.` });

  const number = toWaNumber(to.phone);
  if (!number) return notSent("bad_number", `I don't have a valid number for ${to.name}.`);
  if (!text.trim()) return notSent("empty_text", "The message was empty.");

  const pkgs = await api.packages(deviceId);
  if (!pkgs.includes(WHATSAPP)) return notSent("whatsapp_not_installed", "WhatsApp isn't set up on your cloud phone yet.");

  await api.openDeepLink(deviceId, `https://wa.me/${number}?text=${encodeURIComponent(text)}`, WHATSAPP);
  await sleep(settleMs);

  let state = await api.uiState(deviceId);
  if (state.phone_state?.packageName !== WHATSAPP) return notSent("whatsapp_not_open", "WhatsApp didn't open on your cloud phone.");
  if (isSignedOut(state)) return notSent("whatsapp_signed_out", "WhatsApp on your cloud phone is signed out. Please reconnect it later.");
  if (!headerMatches(state, to.name, number)) return notSent("recipient_unverified", `I couldn't confirm the chat is with ${to.name}.`);

  const box = composer(state);
  if (!box || (box.text ?? "").trim() !== text.trim()) return notSent("text_mismatch", "The message text didn't match what you said.");
  const btn = sendButton(state);
  if (!btn) return notSent("send_button_missing", "I couldn't find WhatsApp's send button.");

  // Point of no return: exactly one tap, never repeated.
  const { x, y } = center(btn);
  try {
    await api.tap(deviceId, x, y);
  } catch {
    return { status: "uncertain", reason: "tap_error", say: `I'm not sure the message to ${to.name} went. Please check WhatsApp before trying again.` };
  }

  const end = Date.now() + confirmMs;
  let seen: ReturnType<typeof deliveryState> = "missing";
  while (Date.now() < end) {
    await sleep(pollMs);
    try {
      state = await api.uiState(deviceId);
    } catch {
      continue;
    }
    seen = deliveryState(state, text);
    if (seen === "sent" || seen === "delivered" || seen === "read") {
      return { status: "sent", reason: null, deliveryState: seen, say: `Sent to ${to.name}.` };
    }
  }
  if (seen === "pending") {
    return { status: "submitted_unconfirmed", reason: "still_pending", deliveryState: "pending", say: `Your message to ${to.name} is waiting to send. I won't send it again.` };
  }
  return { status: "uncertain", reason: "not_visible_after_send", say: `I'm not sure the message to ${to.name} went. Please check WhatsApp before trying again.` };
}
