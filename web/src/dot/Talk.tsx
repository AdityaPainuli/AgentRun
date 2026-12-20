import { useCallback, useEffect, useRef, useState } from "react";
import { cancelTurn, createTurn, getTurn, listTurns, rememberTurn } from "./api";
import { MicIcon, PinIcon, SendIcon } from "./icons";
import { currentLocation, locationGranted, locationTurnedOff, setLocationPref } from "./location";
import { speak, stopSpeaking, useListener } from "./speech";
import { ConfirmCard, DoneCard, QuestionCard, type SentRecord } from "./TurnCards";
import type { Turn } from "./types";
import { errText, isActive, PhonePill, StatusPill, StepIcon, timeAgo, type PhoneState } from "./ui";

const SUGGESTIONS = [
  "Message Kabir I'll be there in 5 minutes",
  "Comedy shows in Delhi tonight",
  "Compare iPhone 17 prices",
  "Track my Amazon order",
];

interface Props {
  phone: PhoneState;
  openTurnId: string | null;
  setOpenTurnId: (id: string | null) => void;
  onDeviceChange: () => void;
}

export function Talk({ phone, openTurnId, setOpenTurnId, onDeviceChange }: Props) {
  const [turn, setTurn] = useState<Turn | null>(null);
  const [error, setError] = useState("");
  const [recent, setRecent] = useState<Turn[]>([]);
  const rememberChoice = useRef(new Set<string>());
  const autoSaved = useRef(new Set<string>());
  const sent = useRef(new Map<string, SentRecord>());
  const spoken = useRef("");
  const resumed = useRef(false);

  // Ignore poll responses that arrive after a newer state (e.g. right after the user answered).
  const accept = useCallback((t: Turn) => {
    setTurn((cur) => (cur && cur.id === t.id && cur.updatedAt > t.updatedAt ? cur : t));
  }, []);

  const loadRecent = useCallback(() => {
    listTurns().then((ts) => setRecent(ts.slice(0, 5)), () => {});
  }, []);

  useEffect(() => {
    if (turn) return;
    loadRecent();
    // Pick up a turn that is still in flight (e.g. started from the lock screen).
    if (!openTurnId && !resumed.current) {
      resumed.current = true;
      listTurns(true).then((ts) => { if (ts[0]) setOpenTurnId(ts[0].id); }, () => {});
    }
  }, [turn, openTurnId, loadRecent, setOpenTurnId]);

  useEffect(() => {
    if (!openTurnId || turn?.id === openTurnId) return;
    getTurn(openTurnId).then(accept, (e) => setError(errText(e)));
  }, [openTurnId, turn?.id, accept]);

  useEffect(() => {
    if (!turn) return;
    const fast = turn.status === "planning" || turn.status === "running";
    const waiting = turn.status === "needs_input" || turn.status === "needs_confirm";
    if (!fast && !waiting) return;
    const t = setTimeout(() => {
      getTurn(turn.id).then(accept, (e) => setError(errText(e)));
      if (fast) onDeviceChange();
    }, fast ? 1500 : 5000);
    return () => clearTimeout(t);
  }, [turn, accept, onDeviceChange]);

  useEffect(() => {
    if (!turn) return;
    if (turn.confirm) {
      const prev = sent.current.get(turn.id);
      sent.current.set(turn.id, { name: turn.confirm.to.name, message: prev?.edited ? prev.message : turn.confirm.message, edited: prev?.edited });
    }
    const line = turn.status === "needs_confirm" && turn.confirm ? turn.confirm.summary : turn.say;
    const key = `${turn.id}:${turn.status}:${line}`;
    if (line && spoken.current !== key) {
      spoken.current = key;
      speak(line);
    }
    if (turn.status === "done" && turn.remember && rememberChoice.current.has(turn.id)) {
      rememberChoice.current.delete(turn.id);
      rememberTurn(turn.id, turn.remember.id, true).then((t) => { autoSaved.current.add(t.id); accept(t); }, (e) => setError(errText(e)));
    }
  }, [turn, accept]);

  const start = async (text: string) => {
    setError("");
    try {
      const t = await createTurn(text, await currentLocation());
      setOpenTurnId(t.id);
      accept(t);
      onDeviceChange();
    } catch (e) {
      setError(errText(e));
    }
  };

  const close = () => {
    stopSpeaking();
    setTurn(null);
    setOpenTurnId(null);
  };

  if (!turn) return <Home phone={phone} recent={recent} error={error} onSubmit={start} onOpen={setOpenTurnId} />;
  return (
    <TurnView
      turn={turn}
      phone={phone}
      error={error}
      setError={setError}
      onUpdate={accept}
      onClose={close}
      onRememberChoice={(on) => (on ? rememberChoice.current.add(turn.id) : rememberChoice.current.delete(turn.id))}
      onEdited={(message) => {
        const prev = sent.current.get(turn.id);
        if (prev) sent.current.set(turn.id, { ...prev, message, edited: true });
      }}
      sentRecord={sent.current.get(turn.id)}
      autoSaved={autoSaved.current.has(turn.id)}
    />
  );
}

function Home({ phone, recent, error, onSubmit, onOpen }: {
  phone: PhoneState; recent: Turn[]; error: string; onSubmit: (text: string) => Promise<void>; onOpen: (id: string) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const mic = useListener();

  const submit = async (t: string) => {
    if (!t.trim() || busy) return;
    setBusy(true);
    await onSubmit(t.trim());
    setBusy(false);
  };

  const onMic = () => {
    if (mic.listening) return mic.stop();
    mic.listen((final) => {
      setText(final);
      void submit(final);
    });
  };

  return (
    <div className="home">
      <h1 className="d-h1">What should I do?</h1>
      {phone === "none" && <p className="muted">No cloud phone yet. Set one up in the test console first.</p>}

      <div className="chips" role="list">
        {SUGGESTIONS.map((s) => (
          <button key={s} className="chip" role="listitem" onClick={() => setText(s)}>{s}</button>
        ))}
      </div>

      <div className="mic-wrap">
        <p className={`live-transcript${mic.interim ? "" : " placeholder"}`} aria-live="polite">
          {mic.listening ? (mic.interim || "Listening…") : busy ? "Starting…" : "Tap and speak"}
        </p>
        <button className={`mic-btn${mic.listening ? " listening" : ""}`} onClick={onMic} disabled={busy}
          aria-label={mic.listening ? "Stop listening" : "Speak a request"} aria-pressed={mic.listening}>
          <MicIcon size={34} />
        </button>
        {!mic.supported && <p className="muted small">Voice isn't supported in this browser. Type instead.</p>}
        {mic.error && <p className="d-error small">{mic.error}</p>}
      </div>

      <form className="compose" onSubmit={(e) => { e.preventDefault(); void submit(text); }}>
        <label className="sr-only" htmlFor="dot-input">Type a request</label>
        <input id="dot-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="Or type it here" autoComplete="off" />
        <button className="send-btn" type="submit" disabled={!text.trim() || busy} aria-label="Send request"><SendIcon /></button>
      </form>
      {error && <p className="d-error">{error}</p>}

      {recent.length > 0 && (
        <section className="recent">
          <h2 className="d-h2">Recent</h2>
          <ul className="turn-list">
            {recent.map((t) => <TurnRow key={t.id} turn={t} onOpen={onOpen} />)}
          </ul>
        </section>
      )}
    </div>
  );
}

export function TurnRow({ turn, onOpen }: { turn: Turn; onOpen: (id: string) => void }) {
  return (
    <li>
      <button className="turn-row" onClick={() => onOpen(turn.id)}>
        <span className="turn-row-main">
          <span className="turn-row-text">{turn.text}</span>
          <span className="muted small">{turn.result?.summary ?? turn.say} · {timeAgo(turn.createdAt)}</span>
        </span>
        <StatusPill status={turn.status} />
      </button>
    </li>
  );
}

function TurnView({ turn, phone, error, setError, onUpdate, onClose, onRememberChoice, onEdited, sentRecord, autoSaved }: {
  turn: Turn; phone: PhoneState; error: string; setError: (e: string) => void; onUpdate: (t: Turn) => void; onClose: () => void;
  onRememberChoice: (on: boolean) => void; onEdited: (message: string) => void; sentRecord?: SentRecord; autoSaved: boolean;
}) {
  const [cancelling, setCancelling] = useState(false);
  const active = isActive(turn.status);

  const cancel = async () => {
    setCancelling(true);
    try {
      onUpdate(await cancelTurn(turn.id));
    } catch (e) {
      setError(errText(e));
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div className="turn-view">
      <div className="turn-top">
        <button className="btn ghost small" onClick={onClose}>{active ? "Back" : "New request"}</button>
        {phone !== "ready" && <PhonePill state={phone} />}
      </div>

      <div className="you-said">
        <span className="muted small">You said</span>
        <p>{turn.text}</p>
      </div>

      {turn.say && turn.status !== "needs_confirm" && turn.say !== turn.question?.prompt && <p className="dot-says" aria-live="polite">{turn.say}</p>}

      {turn.steps.length > 0 && (
        <section className="card plan">
          <div className="card-head">
            <h2 className="d-h2">Plan</h2>
            <StatusPill status={turn.status} />
          </div>
          <ol className="steps">
            {turn.steps.map((s) => (
              <li key={s.id} className={`step ${s.status}`}>
                <StepIcon status={s.status} />
                <span>
                  <span className="step-title">{s.title}</span>
                  {s.detail && <span className="muted small step-detail">{s.detail}</span>}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}

      {turn.status === "planning" && turn.steps.length === 0 && (
        <section className="card plan"><p className="thinking"><span className="spinner" /> Working out the steps…</p></section>
      )}

      {active && turn.steps.some((s) => s.skill === "lookup") && <LocationNudge />}

      {turn.status === "needs_input" && turn.question && (
        <QuestionCard key={turn.question.id} turn={turn} question={turn.question} onUpdate={onUpdate} setError={setError} onRememberChoice={onRememberChoice} />
      )}
      {turn.status === "needs_confirm" && turn.confirm && (
        <ConfirmCard key={turn.confirm.actionId} turn={turn} confirm={turn.confirm} onUpdate={onUpdate} setError={setError} onEdited={onEdited} />
      )}
      {turn.status === "done" && <DoneCard turn={turn} sent={sentRecord} autoSaved={autoSaved} onUpdate={onUpdate} setError={setError} />}
      {turn.status === "failed" && (
        <section className="card outcome failed">
          <h2 className="d-h2">That didn't work</h2>
          <p>{turn.error?.message ?? "Something went wrong."} Nothing was sent.</p>
        </section>
      )}
      {turn.status === "cancelled" && (
        <section className="card outcome">
          <h2 className="d-h2">Cancelled</h2>
          <p>Nothing was sent.</p>
        </section>
      )}

      {error && <p className="d-error">{error}</p>}

      {active && (
        <button className="btn ghost full" onClick={() => void cancel()} disabled={cancelling}>
          {cancelling ? "Cancelling…" : "Stop this request"}
        </button>
      )}
    </div>
  );
}

/** Asks for location once, the first time a lookup runs without it. */
function LocationNudge() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (localStorage.getItem("dot.locationAsked") || locationTurnedOff()) return;
    void locationGranted().then((g) => setShow(!g));
  }, []);
  if (!show) return null;
  const answer = async (yes: boolean) => {
    localStorage.setItem("dot.locationAsked", "1");
    setShow(false);
    setLocationPref(yes);
    if (yes) await currentLocation(true);
  };
  return (
    <section className="card nudge">
      <PinIcon />
      <span>
        <strong>Use your location next time?</strong>
        <span className="muted small">Nearby results need your city. It's sent only with a request.</span>
      </span>
      <span className="nudge-actions">
        <button className="btn primary small" onClick={() => void answer(true)}>Use my location</button>
        <button className="btn ghost small" onClick={() => void answer(false)}>Not now</button>
      </span>
    </section>
  );
}
