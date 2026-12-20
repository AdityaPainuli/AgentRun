import { useCallback, useEffect, useRef, useState } from "react";
import { DeviceStream } from "@mobilerun/react";
import { api, ApiError, auth, newId, type Contact, type Device, type ErrandKind, type ErrandResult } from "../api";

const errMsg = (e: unknown) => (e instanceof ApiError ? `${e.message} (${e.code})` : e instanceof Error ? e.message : String(e));

export function ConsoleApp() {
  const [signedIn, setSignedIn] = useState(!!auth.get());
  if (!signedIn) return <SignIn onDone={() => setSignedIn(true)} />;
  return (
    <main>
      <header>
        <h1>AgentRun test console</h1>
        <div>
          <a className="link" href="#/">Back to Dot</a>
          <button className="link" onClick={() => { auth.clear(); setSignedIn(false); }}>Sign out</button>
        </div>
      </header>
      <DevicePanel />
      <Errands />
      <WhatsApp />
      <Metrics />
    </main>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const submit = async () => {
    try {
      const { token } = await api<{ token: string }>("POST", "/v1/auth", { inviteCode: code.trim() });
      auth.set(token);
      onDone();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <main className="narrow">
      <h1>AgentRun test console</h1>
      <p>Enter a pilot invite code from <code>INVITE_CODES</code> in the backend's .env.</p>
      <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Invite code" onKeyDown={(e) => e.key === "Enter" && submit()} />
      <button onClick={submit} disabled={!code.trim()}>Sign in</button>
      {error && <p className="error">{error}</p>}
    </main>
  );
}

function DevicePanel() {
  const [device, setDevice] = useState<Device | null | undefined>(undefined);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [showPhone, setShowPhone] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setDevice((await api<{ device: Device | null }>("GET", "/v1/device")).device);
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<unknown>, confirmText?: string) => {
    if (confirmText && !confirm(confirmText)) return;
    setBusy(label);
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <section>
      <h2>Cloud phone</h2>
      {device === undefined ? <p>Loading…</p> : device === null ? (
        <>
          <p>No cloud phone yet.</p>
          <button disabled={!!busy} onClick={() => run("create", () => api("POST", "/v1/device", { confirm: true }),
            "Create a cloud phone? It uses phone minutes while it runs.")}>Create cloud phone</button>
        </>
      ) : (
        <>
          <p>
            <span className={`pill ${device.state}`}>{device.state}</span> {device.name}
            {device.region && <span className="muted"> · {device.region}</span>}
          </p>
          <div className="row">
            <button disabled={!!busy} onClick={() => run("wake", () => api("POST", "/v1/device/prewarm"))}>Wake</button>
            <button disabled={!!busy} onClick={() => run("stop", () => api("POST", "/v1/device/stop"))}>Stop</button>
            <button disabled={!!busy} onClick={() => setShowPhone((s) => !s)}>{showPhone ? "Hide phone" : "Show live phone"}</button>
            <button className="danger" disabled={!!busy} onClick={() => run("delete", () => api("DELETE", "/v1/device", { confirm: true }),
              "Delete the cloud phone? This erases its apps and logins and can't be undone.")}>Delete</button>
          </div>
          {showPhone && <LivePhone />}
        </>
      )}
      {busy && <p className="muted">Working: {busy}…</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/** Live view of the cloud phone, for sign-ins (e.g. linking an app) and for watching errands run. */
function LivePhone() {
  const [streamUrl, setStreamUrl] = useState<string>();
  const [error, setError] = useState("");
  const first = useRef<string | undefined>(undefined);

  const fetchStream = useCallback(async () => {
    const r = await api<{ streamUrl: string; token: string }>("POST", "/v1/device/link-session", { origin: window.location.origin });
    return r;
  }, []);

  useEffect(() => {
    fetchStream().then((r) => { first.current = r.token; setStreamUrl(r.streamUrl); }, (e) => setError(errMsg(e)));
  }, [fetchStream]);

  // Stream tokens are single-use: hand out the first one, then mint a fresh one per reconnect.
  const tokenProvider = useCallback(async () => {
    const t = first.current ?? (await fetchStream()).token;
    first.current = undefined;
    return t;
  }, [fetchStream]);

  if (error) return <p className="error">{error}</p>;
  if (!streamUrl) return <p className="muted">Waking the phone (about 30 s)…</p>;
  return (
    <div className="phone">
      <DeviceStream streamUrl={streamUrl} tokenProvider={tokenProvider} hasControl muted />
    </div>
  );
}

const KINDS: { kind: ErrandKind; label: string; placeholder: string; city?: boolean }[] = [
  { kind: "price_compare", label: "Compare prices", placeholder: "iPhone 17 128GB" },
  { kind: "medicine_prices", label: "Medicine prices", placeholder: "Dolo 650 15 tablets", city: true },
  { kind: "ticket_options", label: "Ticket options", placeholder: "Stand-up comedy tonight", city: true },
  { kind: "track_order", label: "Track an order", placeholder: "my latest Amazon order" },
];

function Errands() {
  const [kind, setKind] = useState<ErrandKind>("price_compare");
  const [query, setQuery] = useState("");
  const [city, setCity] = useState("");
  const [useLocation, setUseLocation] = useState(true);
  const [usedCity, setUsedCity] = useState("");
  const [current, setCurrent] = useState<ErrandResult | null>(null);
  const [error, setError] = useState("");
  const meta = KINDS.find((k) => k.kind === kind)!;

  useEffect(() => {
    if (current?.status !== "running") return;
    const t = setInterval(async () => {
      try {
        setCurrent(await api<ErrandResult>("GET", `/v1/errands/${current.requestId}`));
      } catch (e) {
        setError(errMsg(e));
      }
    }, 4000);
    return () => clearInterval(t);
  }, [current]);

  const position = () => new Promise<{ latitude: number; longitude: number } | undefined>((resolve) => {
    if (!useLocation || !navigator.geolocation) return resolve(undefined);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude }),
      () => resolve(undefined),
      { timeout: 8000 },
    );
  });

  const start = async () => {
    setError("");
    try {
      const location = await position();
      if (meta.city && !city.trim() && !location) {
        return setError("Allow location access in your browser, or type a city.");
      }
      const r = await api<ErrandResult>("POST", "/v1/errands", {
        requestId: newId(), kind, query: query.trim(), ...(meta.city && city.trim() ? { city: city.trim() } : {}), ...(location ? { location } : {}),
      });
      setUsedCity(r.city ? `${r.city} (${r.citySource === "typed" ? "typed" : "from this device's location"})` : "");
      setCurrent(r);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const running = current?.status === "running";
  return (
    <section>
      <h2>Errands</h2>
      <p className="muted">Read-only. The cloud phone looks things up through an Indian connection and never buys, books or signs in.</p>
      <div className="row">
        {KINDS.map((k) => (
          <button key={k.kind} className={k.kind === kind ? "selected" : ""} onClick={() => setKind(k.kind)} disabled={running}>{k.label}</button>
        ))}
      </div>
      <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={meta.placeholder} disabled={running} />
      {meta.city && <input value={city} onChange={(e) => setCity(e.target.value)} placeholder="City (optional, otherwise from your location)" disabled={running} />}
      <label className="check">
        <input type="checkbox" checked={useLocation} onChange={(e) => setUseLocation(e.target.checked)} /> Use this device's location (city and GPS for the cloud phone)
      </label>
      <button onClick={start} disabled={running || !query.trim() || (!!meta.city && !city.trim() && !useLocation)}>{running ? "Running…" : "Run errand"}</button>
      {error && <p className="error">{error}</p>}
      {usedCity && <p className="muted">City: {usedCity}</p>}
      {current && <ErrandView r={current} />}
    </section>
  );
}

function ErrandView({ r }: { r: ErrandResult }) {
  const rows = r.output?.results ?? r.output?.orders ?? [];
  const cols = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return (
    <div className="result">
      <p>
        <span className={`pill ${r.status}`}>{r.status}</span>
        {r.status === "running" && <span className="muted"> step {r.steps ?? 0}… usually 2 to 6 minutes</span>}
        {r.reason && <span className="muted"> · {r.reason}</span>}
      </p>
      {r.summary && <p>{r.summary}</p>}
      {rows.length > 0 && (
        <table>
          <thead><tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>{cols.map((c) => <td key={c}>{fmt(row[c])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const fmt = (v: unknown) => v === null || v === undefined ? "–" : typeof v === "number" ? v.toLocaleString("en-IN") : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "yes" : "no") : String(v);

function WhatsApp() {
  const [contacts, setContacts] = useState<Contact[]>(() => JSON.parse(localStorage.getItem("agentrun.contacts") ?? "[]"));
  const [utterance, setUtterance] = useState("");
  const [draft, setDraft] = useState<{ contact: Contact; text: string; readback: string; requestId: string } | null>(null);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");

  useEffect(() => localStorage.setItem("agentrun.contacts", JSON.stringify(contacts)), [contacts]);

  const parse = async () => {
    setError("");
    setResult("");
    setDraft(null);
    try {
      const r = await api<{ ok: boolean; contact?: Contact; text?: string; readback?: string; say?: string }>("POST", "/v1/intents/parse", { utterance, contacts });
      if (r.ok && r.contact && r.text) setDraft({ contact: r.contact, text: r.text, readback: r.readback!, requestId: newId() });
      else setError(r.say ?? "Couldn't understand that.");
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const send = async () => {
    if (!draft) return;
    setResult("Sending…");
    try {
      const r = await api<{ status: string; say: string }>("POST", "/v1/actions/whatsapp-send",
        { requestId: draft.requestId, contact: draft.contact, text: draft.text, confirmed: true });
      setResult(`${r.status}: ${r.say}`);
    } catch (e) {
      setResult("");
      setError(errMsg(e));
    }
    setDraft(null);
  };

  return (
    <section>
      <h2>WhatsApp (test accounts only)</h2>
      <p className="muted">Needs WhatsApp linked on the cloud phone. Up to 3 contacts, stored in this browser only.</p>
      {contacts.map((c, i) => (
        <div className="row" key={i}>
          <input value={c.name} placeholder="Name" onChange={(e) => setContacts(contacts.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
          <input value={c.phone} placeholder="+91 …" onChange={(e) => setContacts(contacts.map((x, j) => j === i ? { ...x, phone: e.target.value } : x))} />
          <button className="link" onClick={() => setContacts(contacts.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      {contacts.length < 3 && <button className="link" onClick={() => setContacts([...contacts, { name: "", phone: "" }])}>+ Add contact</button>}
      <input value={utterance} onChange={(e) => setUtterance(e.target.value)} placeholder="WhatsApp Kabir that I'm leaving now" />
      <button onClick={parse} disabled={!utterance.trim()}>Prepare</button>
      {draft && (
        <div className="result">
          <p>{draft.readback}</p>
          <div className="row">
            <button onClick={send}>Send</button>
            <button className="link" onClick={() => setDraft(null)}>Cancel</button>
          </div>
        </div>
      )}
      {result && <p>{result}</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function Metrics() {
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const load = async () => setRows((await api<{ metrics: Record<string, unknown>[] }>("GET", "/v1/metrics")).metrics);
  useEffect(() => { void load().catch(() => {}); }, []);
  const cols = rows.length ? Object.keys(rows[0]) : [];
  return (
    <section>
      <h2>Metrics <button className="link" onClick={() => void load()}>Refresh</button></h2>
      {rows.length === 0 ? <p className="muted">Nothing yet.</p> : (
        <table>
          <thead><tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}>{cols.map((c) => <td key={c}>{fmt(r[c])}</td>)}</tr>)}</tbody>
        </table>
      )}
    </section>
  );
}
