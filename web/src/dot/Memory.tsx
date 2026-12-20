import { useEffect, useState } from "react";
import { addMemory, listMemory, removeMemory } from "./api";
import { TrashIcon } from "./icons";
import type { MemoryItem, MemoryKind } from "./types";
import { Avatar, errText } from "./ui";

type Tab = "people" | "likes";

const KIND_LABEL: Record<Exclude<MemoryKind, "person">, string> = { preference: "Like", place: "Place", rule: "Rule" };

export function Memory() {
  const [tab, setTab] = useState<Tab>("people");
  const [items, setItems] = useState<MemoryItem[] | null>(null);
  const [error, setError] = useState("");

  const load = () => listMemory().then(setItems, (e) => setError(errText(e)));
  useEffect(() => { void load(); }, []);

  const remove = async (id: string) => {
    setError("");
    try {
      await removeMemory(id);
      setItems((cur) => cur?.filter((i) => i.id !== id) ?? null);
    } catch (e) {
      setError(errText(e));
    }
  };

  const shown = (items ?? []).filter((i) => (tab === "people" ? i.kind === "person" : i.kind !== "person"));

  return (
    <div className="page">
      <h1 className="d-h1">Memory</h1>
      <p className="muted">What Dot knows about you. Say "remember that…" anytime.</p>

      <div className="seg" role="tablist" aria-label="Memory type">
        <button role="tab" aria-selected={tab === "people"} className={tab === "people" ? "active" : ""} onClick={() => setTab("people")}>People</button>
        <button role="tab" aria-selected={tab === "likes"} className={tab === "likes" ? "active" : ""} onClick={() => setTab("likes")}>Likes &amp; rules</button>
      </div>

      {error && <p className="d-error">{error}</p>}
      {items === null ? <p className="muted">Loading…</p> : shown.length === 0 ? (
        <p className="empty">{tab === "people" ? "No people yet. When Dot asks \"which Kabir?\", it can remember your answer." : "No likes or rules yet."}</p>
      ) : (
        <ul className="mem-list">
          {shown.map((i) => (
            <li key={i.id} className="mem-row">
              {i.kind === "person" ? <Avatar name={String(i.data?.name ?? i.title)} /> : <span className="kind-tag">{KIND_LABEL[i.kind]}</span>}
              <span className="mem-main">
                <span className="mem-title">{i.title}</span>
                <span className="muted small">{[i.detail, i.source === "learned" ? "Learned" : ""].filter(Boolean).join(" · ")}</span>
              </span>
              <button className="icon-btn" onClick={() => void remove(i.id)} aria-label={`Forget ${i.title}`}><TrashIcon size={18} /></button>
            </li>
          ))}
        </ul>
      )}

      {tab === "people" ? <AddPerson onAdded={(m) => setItems((c) => [m, ...(c ?? [])])} /> : <AddLike onAdded={(m) => setItems((c) => [m, ...(c ?? [])])} />}
    </div>
  );
}

function AddPerson({ onAdded }: { onAdded: (m: MemoryItem) => void }) {
  const [alias, setAlias] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const ok = alias.trim() && name.trim();

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const a = alias.trim();
      const n = name.trim();
      onAdded(await addMemory({
        kind: "person",
        title: a.toLowerCase() === n.toLowerCase() ? n : `${a} → ${n}`,
        detail: "WhatsApp",
        data: { alias: a, name: n, app: "whatsapp", ...(phone.trim() ? { phone: phone.trim() } : {}) },
      }));
      setAlias(""); setName(""); setPhone("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card add-form" onSubmit={(e) => { e.preventDefault(); if (ok) void submit(); }}>
      <h2 className="d-h2">Add a person</h2>
      <label className="field"><span>What you call them</span><input value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="e.g. Kabir" /></label>
      <label className="field"><span>Name on WhatsApp</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Kabir Singh" /></label>
      <label className="field"><span>Phone (optional)</span><input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="+91" /></label>
      <button className="btn primary full" type="submit" disabled={!ok || busy}>Remember</button>
      {error && <p className="d-error">{error}</p>}
    </form>
  );
}

function AddLike({ onAdded }: { onAdded: (m: MemoryItem) => void }) {
  const [kind, setKind] = useState<Exclude<MemoryKind, "person">>("preference");
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const t = title.trim();
      onAdded(await addMemory({ kind, title: t, ...(detail.trim() ? { detail: detail.trim() } : {}), ...(kind === "place" ? { data: { label: t } } : {}) }));
      setTitle(""); setDetail("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card add-form" onSubmit={(e) => { e.preventDefault(); if (title.trim()) void submit(); }}>
      <h2 className="d-h2">Add something</h2>
      <label className="field">
        <span>Type</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as Exclude<MemoryKind, "person">)}>
          <option value="preference">Something I like</option>
          <option value="place">A place</option>
          <option value="rule">A rule for Dot</option>
        </select>
      </label>
      <label className="field">
        <span>{kind === "rule" ? "Rule" : kind === "place" ? "Place" : "What"}</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)}
          placeholder={kind === "rule" ? "Ask before spending over ₹500" : kind === "place" ? "Home" : "Vegetarian"} />
      </label>
      <label className="field"><span>Details (optional)</span><input value={detail} onChange={(e) => setDetail(e.target.value)} /></label>
      <button className="btn primary full" type="submit" disabled={!title.trim() || busy}>Remember</button>
      {error && <p className="d-error">{error}</p>}
    </form>
  );
}
