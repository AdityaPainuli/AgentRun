import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, auth, type Device } from "../api";
import { getDevice } from "./api";
import { Activity } from "./Activity";
import { BrainIcon, ChatIcon, GearIcon, ListIcon, MutedIcon, SpeakerIcon, XIcon } from "./icons";
import { currentLocation, locationGranted, locationTurnedOff, setLocationPref } from "./location";
import { Memory } from "./Memory";
import { useMuted } from "./speech";
import { Talk } from "./Talk";
import { errText, phoneState, PhonePill } from "./ui";

type Tab = "talk" | "activity" | "memory";

export function DotApp() {
  const [signedIn, setSignedIn] = useState(!!auth.get());
  const signOut = useCallback(() => { auth.clear(); setSignedIn(false); }, []);
  if (!signedIn) return <SignIn onDone={() => setSignedIn(true)} />;
  return <Shell onSignOut={signOut} />;
}

function Shell({ onSignOut }: { onSignOut: () => void }) {
  const [tab, setTab] = useState<Tab>("talk");
  const [openTurnId, setOpenTurnId] = useState<string | null>(null);
  const [device, setDevice] = useState<Device | null | undefined>(undefined);
  const [muted, setMuted] = useMuted();
  const [settings, setSettings] = useState(false);

  const refreshDevice = useCallback(() => {
    getDevice().then(setDevice, () => {
      setDevice(undefined);
      if (!auth.get()) onSignOut();
    });
  }, [onSignOut]);

  useEffect(() => {
    refreshDevice();
    const t = setInterval(refreshDevice, 10_000);
    return () => clearInterval(t);
  }, [refreshDevice]);

  const openTurn = (id: string) => {
    setOpenTurnId(id);
    setTab("talk");
  };

  return (
    <div className="dot">
      <div className="d-frame">
        <header className="d-header">
          <span className="wordmark" aria-label="dot">dot<span className="wm-dot" /></span>
          <div className="d-header-right">
            <PhonePill state={phoneState(device)} />
            <button className="icon-btn" onClick={() => setMuted(!muted)} aria-label={muted ? "Turn voice replies on" : "Mute voice replies"} aria-pressed={muted}>
              {muted ? <MutedIcon /> : <SpeakerIcon />}
            </button>
            <button className="icon-btn" onClick={() => setSettings(true)} aria-label="Settings"><GearIcon /></button>
          </div>
        </header>

        <main className="d-main">
          {tab === "talk" && <Talk phone={phoneState(device)} openTurnId={openTurnId} setOpenTurnId={setOpenTurnId} onDeviceChange={refreshDevice} />}
          {tab === "activity" && <Activity onOpen={openTurn} />}
          {tab === "memory" && <Memory />}
        </main>

        <nav className="d-nav" aria-label="Main">
          <NavButton active={tab === "talk"} onClick={() => setTab("talk")} icon={<ChatIcon />} label="Talk" />
          <NavButton active={tab === "activity"} onClick={() => setTab("activity")} icon={<ListIcon />} label="Activity" />
          <NavButton active={tab === "memory"} onClick={() => setTab("memory")} icon={<BrainIcon />} label="Memory" />
        </nav>
      </div>
      {settings && <Settings muted={muted} setMuted={setMuted} onClose={() => setSettings(false)} onSignOut={onSignOut} />}
    </div>
  );
}

function NavButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: ReactNode; label: string }) {
  return (
    <button className={`d-nav-btn${active ? " active" : ""}`} onClick={onClick} aria-current={active ? "page" : undefined}>
      {icon}<span>{label}</span>
    </button>
  );
}

function Settings({ muted, setMuted, onClose, onSignOut }: { muted: boolean; setMuted: (m: boolean) => void; onClose: () => void; onSignOut: () => void }) {
  const [loc, setLoc] = useState(false);
  const [locNote, setLocNote] = useState("");

  useEffect(() => {
    void locationGranted().then((g) => setLoc(g && !locationTurnedOff()));
  }, []);

  const toggleLocation = async (on: boolean) => {
    setLocNote("");
    setLocationPref(on);
    if (!on) return setLoc(false);
    const p = await currentLocation(true);
    setLoc(!!p);
    if (!p) setLocNote("Location is blocked. Allow it for this site in your browser settings.");
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close settings"><XIcon /></button>
        </div>
        <label className="toggle-row">
          <span>
            <strong>Use my location</strong>
            <span className="muted">For nearby shows, shops and prices. Sent only with a request.</span>
          </span>
          <input type="checkbox" className="switch" checked={loc} onChange={(e) => void toggleLocation(e.target.checked)} />
        </label>
        {locNote && <p className="d-error">{locNote}</p>}
        <label className="toggle-row">
          <span>
            <strong>Speak replies</strong>
            <span className="muted">Dot reads short replies out loud.</span>
          </span>
          <input type="checkbox" className="switch" checked={!muted} onChange={(e) => setMuted(!e.target.checked)} />
        </label>
        <div className="sheet-links">
          <a className="btn ghost" href="#/console">Open test console</a>
          <button className="btn ghost danger" onClick={onSignOut}>Sign out</button>
        </div>
      </div>
    </div>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const { token } = await api<{ token: string }>("POST", "/v1/auth", { inviteCode: code.trim() });
      auth.set(token);
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="dot">
      <div className="d-frame signin">
        <span className="wordmark big">dot<span className="wm-dot" /></span>
        <h1 className="d-h1">Say it. Dot does it.</h1>
        <p className="muted">Enter your pilot invite code to start.</p>
        <form onSubmit={(e) => { e.preventDefault(); if (code.trim()) void submit(); }}>
          <label className="field">
            <span>Invite code</span>
            <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
          </label>
          <button className="btn primary full" type="submit" disabled={!code.trim() || busy}>{busy ? "Signing in…" : "Sign in"}</button>
        </form>
        {error && <p className="d-error">{error}</p>}
        <a className="console-link" href="#/console">Test console</a>
      </div>
    </div>
  );
}
