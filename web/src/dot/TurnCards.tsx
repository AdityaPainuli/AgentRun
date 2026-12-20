import { useState } from "react";
import { answerTurn, confirmTurn, rememberTurn } from "./api";
import { BrainIcon, CheckIcon, DoubleCheckIcon, EditIcon, MicIcon } from "./icons";
import { useListener } from "./speech";
import type { ConfirmRequest, Question, QuestionOption, Turn } from "./types";
import { Avatar, errText, maskPhone } from "./ui";

export interface SentRecord { name: string; message: string; edited?: boolean }

interface CardProps { turn: Turn; onUpdate: (t: Turn) => void; setError: (e: string) => void }

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const ORDINALS = [["first", "one", "1st"], ["second", "two", "2nd"], ["third", "three", "3rd"], ["fourth", "four", "4th"]];

/** Best option for a spoken answer, or undefined if it isn't clearly one of them. */
export function matchOption(spoken: string, options: QuestionOption[]): QuestionOption | undefined {
  const said = norm(spoken);
  if (!said) return undefined;
  const words = new Set(said.split(" "));
  const exact = options.filter((o) => said.includes(norm(o.label)) || norm(o.label).includes(said));
  if (exact.length === 1) return exact[0];
  const byOrdinal = ORDINALS.findIndex((ws) => ws.some((w) => words.has(w)));
  if (byOrdinal >= 0 && byOrdinal < options.length && exact.length === 0) return options[byOrdinal];
  const scored = options
    .map((o) => ({ o, n: norm(`${o.label} ${o.detail ?? ""}`).split(" ").filter((w) => w.length > 2 && words.has(w)).length }))
    .sort((a, b) => b.n - a.n);
  if (scored[0] && scored[0].n > 0 && (scored.length === 1 || scored[0].n > scored[1].n)) return scored[0].o;
  return undefined;
}

export function QuestionCard({ turn, question, onUpdate, setError, onRememberChoice }: CardProps & { question: Question; onRememberChoice: (on: boolean) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState(false);
  const [note, setNote] = useState("");
  const mic = useListener();

  const send = async (body: { optionId?: string; text?: string }) => {
    setBusy(true);
    setError("");
    try {
      onUpdate(await answerTurn(turn.id, { questionId: question.id, ...body }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const byVoice = () => {
    setNote("");
    mic.listen((spoken) => {
      const opt = matchOption(spoken, question.options);
      if (opt) return void send({ optionId: opt.id });
      if (question.allowFreeText) return void send({ text: spoken });
      setNote(`Heard "${spoken}". Tap one of the options.`);
    });
  };

  return (
    <section className="card question">
      <h2 className="q-prompt">{question.prompt}</h2>
      <div className="options">
        {question.options.map((o, i) => (
          <button key={o.id} className="option" disabled={busy} onClick={() => void send({ optionId: o.id })}>
            <span className="option-main">
              <span className="option-label">{o.label}</span>
              {o.detail && <span className="muted small">{o.detail}</span>}
            </span>
            {i === 0 && question.options.length > 1 && <span className="likely">Most likely</span>}
          </button>
        ))}
      </div>

      {question.allowFreeText && (
        <form className="compose small" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void send({ text: text.trim() }); }}>
          <label className="sr-only" htmlFor="q-text">Something else</label>
          <input id="q-text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Someone else? Type it" disabled={busy} autoComplete="off" />
          <button className="btn primary small" type="submit" disabled={!text.trim() || busy}>Answer</button>
        </form>
      )}

      <label className="check-row">
        <input type="checkbox" checked={remember} onChange={(e) => { setRemember(e.target.checked); onRememberChoice(e.target.checked); }} />
        <span>Remember my choice</span>
      </label>

      {mic.supported && (
        <button className={`btn ghost full voice${mic.listening ? " listening" : ""}`} onClick={mic.listening ? mic.stop : byVoice} disabled={busy}>
          <MicIcon size={18} /> {mic.listening ? (mic.interim || "Listening…") : "Answer by voice"}
        </button>
      )}
      {(note || mic.error) && <p className="muted small">{note || mic.error}</p>}
      <p className="muted small">If you don't answer, nothing is sent.</p>
    </section>
  );
}

const SEND_PHRASES = new Set(["send", "send it", "yes", "yes send", "yes send it", "send the message", "send message", "go ahead", "go ahead and send", "ok send", "okay send", "ok send it", "okay send it"]);

/** Only a short, plain "send it" sends. "don't send" / "cancel" cancels. Anything else (or silence) does nothing,
 *  so a longer sentence that merely contains "send" ("edit it before you send") never sends. */
export function voiceDecision(spoken: string): "send" | "cancel" | undefined {
  const said = norm(spoken).trim().replace(/\s+/g, " ");
  if (/(^| )(cancel|stop|don t|dont|do not|no|nope|wait|edit|change)( |$)/.test(said)) return "cancel";
  if (SEND_PHRASES.has(said.replace(/ please$/, "").replace(/^please /, ""))) return "send";
  return undefined;
}

export function ConfirmCard({ turn, confirm, onUpdate, setError, onEdited }: CardProps & { confirm: ConfirmRequest; onEdited: (message: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(confirm.message);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const mic = useListener();

  const decide = async (decision: "send" | "cancel", editedMessage?: string) => {
    setBusy(true);
    setError("");
    try {
      if (editedMessage !== undefined) onEdited(editedMessage);
      onUpdate(await confirmTurn(turn.id, { actionId: confirm.actionId, decision, ...(editedMessage !== undefined ? { editedMessage } : {}) }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const byVoice = () => {
    setNote("");
    mic.listen((spoken) => {
      const d = voiceDecision(spoken);
      if (d) return void decide(d);
      setNote(`Heard "${spoken}". Say "send" or "cancel", or tap a button.`);
    });
  };

  const edited = draft.trim() !== confirm.message;

  return (
    <section className="card confirm">
      <div className="card-head">
        <h2 className="d-h2">Ready to send</h2>
        <span className="app-chip">WhatsApp</span>
      </div>
      <div className="recipient">
        <Avatar name={confirm.to.name} />
        <span>
          <span className="recipient-name">{confirm.to.name}</span>
          <span className="muted small">{maskPhone(confirm.to.phone)}</span>
        </span>
      </div>

      {editing ? (
        <div className="edit-box">
          <label className="sr-only" htmlFor="edit-msg">Message</label>
          <textarea id="edit-msg" value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} disabled={busy} />
        </div>
      ) : (
        <div className="bubble out">{confirm.message}</div>
      )}

      <p className="muted small">Nothing is sent until you say so.</p>

      {editing ? (
        <>
          <button className="btn primary full" disabled={busy || !draft.trim()} onClick={() => void decide("send", edited ? draft.trim() : undefined)}>
            {edited ? "Send edited message" : "Send"}
          </button>
          <button className="btn ghost full" disabled={busy} onClick={() => { setEditing(false); setDraft(confirm.message); }}>Discard edit</button>
        </>
      ) : (
        <>
          <button className="btn primary full" disabled={busy} onClick={() => void decide("send")}>{busy ? "Sending…" : "Send"}</button>
          <div className="btn-row">
            <button className="btn ghost" disabled={busy} onClick={() => setEditing(true)}><EditIcon size={16} /> Edit message</button>
            <button className="btn ghost" disabled={busy} onClick={() => void decide("cancel")}>Cancel</button>
          </div>
          {mic.supported && (
            <button className={`btn ghost full voice${mic.listening ? " listening" : ""}`} onClick={mic.listening ? mic.stop : byVoice} disabled={busy}>
              <MicIcon size={18} /> {mic.listening ? (mic.interim || "Listening… say send or cancel") : "Answer by voice"}
            </button>
          )}
        </>
      )}
      {(note || mic.error) && <p className="muted small">{note || mic.error}</p>}
    </section>
  );
}

function rowsOf(output: unknown): Record<string, unknown>[] {
  if (!output || typeof output !== "object") return [];
  const o = output as { results?: unknown; orders?: unknown };
  const rows = Array.isArray(o.results) ? o.results : Array.isArray(o.orders) ? o.orders : Array.isArray(output) ? output : [];
  return rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object").slice(0, 8);
}

const fmt = (v: unknown) =>
  v === null || v === undefined ? "" : typeof v === "number" ? v.toLocaleString("en-IN") : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "yes" : "no") : typeof v === "object" ? "" : String(v);

function ResultRow({ row }: { row: Record<string, unknown> }) {
  const entries = Object.entries(row).filter(([, v]) => fmt(v) !== "");
  const [first, ...rest] = entries;
  if (!first) return null;
  return (
    <li className="result-row">
      <span className="result-title">{fmt(first[1])}</span>
      <span className="muted small">{rest.slice(0, 4).map(([, v]) => fmt(v)).join(" · ")}</span>
    </li>
  );
}

export function DoneCard({ turn, sent, autoSaved, onUpdate, setError }: CardProps & { sent?: SentRecord; autoSaved?: boolean }) {
  const [saved, setSaved] = useState<"" | "yes" | "no">("");
  const [busy, setBusy] = useState(false);
  const didSend = turn.steps.some((s) => s.skill === "send_message" && s.status === "done");
  const rows = rowsOf(turn.result?.output);

  const remember = async (accept: boolean) => {
    if (!turn.remember) return;
    setBusy(true);
    try {
      onUpdate(await rememberTurn(turn.id, turn.remember.id, accept));
      setSaved(accept ? "yes" : "no");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {didSend && sent ? (
        <section className="card outcome sent">
          <div className="sent-head">
            <span className="big-check"><CheckIcon size={22} /></span>
            <span>
              <h2 className="d-h2">Sent to {sent.name}</h2>
              <span className="muted small">on WhatsApp</span>
            </span>
          </div>
          <div className="bubble out">
            {sent.message}
            <span className="ticks" aria-label="Sent"><DoubleCheckIcon size={16} /></span>
          </div>
        </section>
      ) : (
        <section className="card outcome">
          <h2 className="d-h2">{turn.result?.summary ?? turn.say ?? "Done"}</h2>
          {rows.length > 0 && <ul className="results">{rows.map((r, i) => <ResultRow key={i} row={r} />)}</ul>}
        </section>
      )}

      {turn.remember && !saved && (
        <section className="card remember">
          <BrainIcon />
          <span className="remember-text">
            <strong>Remember {turn.remember.title}?</strong>
            {turn.remember.detail && <span className="muted small">{turn.remember.detail}</span>}
          </span>
          <span className="btn-row">
            <button className="btn primary small" disabled={busy} onClick={() => void remember(true)}>Remember</button>
            <button className="btn ghost small" disabled={busy} onClick={() => void remember(false)}>Not now</button>
          </span>
        </section>
      )}
      {(saved === "yes" || (autoSaved && !turn.remember)) && <p className="muted small saved-note"><CheckIcon size={14} /> Saved to memory.</p>}
    </>
  );
}
