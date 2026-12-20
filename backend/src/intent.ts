// Turns a spoken request into a WhatsApp send, limited to the user's saved priority contacts.
// Deliberately rule-based for the MVP: a wrong recipient is the worst failure, so anything
// unclear is refused rather than guessed. An LLM parser can sit in front of this later.

export interface Contact { name: string; phone: string }

export type Intent =
  | { ok: true; action: "whatsapp_send"; contact: Contact; text: string; readback: string }
  | { ok: false; reason: "unparsed" | "no_match" | "ambiguous" | "empty_text" | "no_contacts"; say: string };

const PATTERNS: RegExp[] = [
  /^(?:send\s+(?:a\s+)?)?whats\s?app\s+(?:to\s+)?(?<who>.+?)\s+(?:that|saying|to say)\s+(?<text>.+)$/i,
  /^(?:send\s+(?:a\s+)?)?(?:message|text)\s+(?:to\s+)?(?<who>.+?)\s+(?:that|saying|to say)\s+(?<text>.+)$/i,
  /^tell\s+(?<who>.+?)\s+(?:that\s+)?(?<text>.+)$/i,
];

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();

/**
 * Every contact the words could mean: full-name or first-name matches. More than one is ambiguous,
 * even if one is exact ("Kabir" vs "Kabir Singh"). Never partial matches like "Ann" for "Joanna".
 */
export function matchContact(who: string, contacts: Contact[]): Contact[] {
  const q = norm(who);
  if (!q) return [];
  return contacts.filter((c) => norm(c.name) === q || norm(c.name).split(" ")[0] === q);
}

export function parseIntent(utterance: string, contacts: Contact[]): Intent {
  if (!contacts.length) return { ok: false, reason: "no_contacts", say: "You haven't picked any contacts yet." };
  const u = utterance.trim().replace(/[.!]+$/, "");
  for (const p of PATTERNS) {
    const m = u.match(p);
    if (!m?.groups) continue;
    const text = m.groups.text.trim();
    if (!text) return { ok: false, reason: "empty_text", say: "I didn't catch the message. Nothing was sent." };
    const found = matchContact(m.groups.who, contacts);
    if (found.length === 0) {
      return { ok: false, reason: "no_match", say: `${m.groups.who.trim()} isn't one of your contacts for this walk. Nothing was sent.` };
    }
    if (found.length > 1) {
      return { ok: false, reason: "ambiguous", say: `More than one contact matches ${m.groups.who.trim()}. Nothing was sent.` };
    }
    const contact = found[0];
    const message = text.charAt(0).toUpperCase() + text.slice(1);
    return {
      ok: true, action: "whatsapp_send", contact, text: message,
      readback: `WhatsApp to ${contact.name}: "${message}". Say Send to send it.`,
    };
  }
  return { ok: false, reason: "unparsed", say: "I can only send WhatsApp messages on walks, like: WhatsApp Aditya that I'm leaving now." };
}

/** Digits only, with country code, as wa.me expects. Returns null for anything that isn't a plausible number. */
export function toWaNumber(phone: string): string | null {
  const digits = phone.replace(/\D/g, "").replace(/^00/, "");
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}
