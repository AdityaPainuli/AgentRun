import { useEffect, useState } from "react";
import { listTurns } from "./api";
import { TurnRow } from "./Talk";
import type { Turn } from "./types";
import { errText } from "./ui";

export function Activity({ onOpen }: { onOpen: (id: string) => void }) {
  const [turns, setTurns] = useState<Turn[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const load = () => listTurns().then(setTurns, (e) => setError(errText(e)));
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);

  return (
    <div className="page">
      <h1 className="d-h1">Activity</h1>
      <p className="muted">Everything you asked Dot to do.</p>
      {error && <p className="d-error">{error}</p>}
      {turns === null ? <p className="muted">Loading…</p> : turns.length === 0 ? (
        <p className="empty">Nothing yet. Ask Dot something on the Talk tab.</p>
      ) : (
        <ul className="turn-list">{turns.map((t) => <TurnRow key={t.id} turn={t} onOpen={onOpen} />)}</ul>
      )}
    </div>
  );
}
