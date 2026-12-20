import { useCallback, useEffect, useRef, useState } from "react";

// Minimal Web Speech API types: TypeScript's DOM lib doesn't ship SpeechRecognition.
interface RecognitionAlternative { transcript: string }
interface RecognitionResult { isFinal: boolean; length: number; [i: number]: RecognitionAlternative }
interface RecognitionEvent { resultIndex: number; results: { length: number; [i: number]: RecognitionResult } }
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

const Ctor: RecognitionCtor | undefined = typeof window === "undefined" ? undefined
  : ((window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }).SpeechRecognition
    ?? (window as unknown as { webkitSpeechRecognition?: RecognitionCtor }).webkitSpeechRecognition);

export const speechSupported = !!Ctor;

/** One utterance at a time. Audio stays in the browser; only the final text is handed back. */
export function useListener() {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState("");
  const rec = useRef<Recognition | null>(null);

  const stop = useCallback(() => rec.current?.stop(), []);
  useEffect(() => () => rec.current?.abort(), []);

  const listen = useCallback((onFinal: (text: string) => void) => {
    if (!Ctor) return setError("Voice isn't supported in this browser. Type instead.");
    rec.current?.abort();
    stopSpeaking();
    const r = new Ctor();
    r.lang = "en-IN";
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;
    let latest = "";
    let delivered = false;
    const deliver = (t: string) => {
      if (delivered || !t.trim()) return;
      delivered = true;
      onFinal(t.trim());
    };
    r.onresult = (e) => {
      let text = "";
      let final = false;
      for (let i = 0; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
        if (e.results[i].isFinal) final = true;
      }
      latest = text;
      setInterim(text);
      if (final) deliver(text);
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") setError("Microphone access is blocked. Allow it in your browser settings, or type instead.");
      else if (e.error !== "no-speech" && e.error !== "aborted") setError("Didn't catch that. Try again or type.");
    };
    r.onend = () => {
      setListening(false);
      setInterim("");
      deliver(latest);
      if (rec.current === r) rec.current = null;
    };
    rec.current = r;
    setError("");
    setInterim("");
    setListening(true);
    try {
      r.start();
    } catch {
      setListening(false);
      setError("Couldn't start the microphone.");
    }
  }, []);

  return { supported: speechSupported, listening, interim, error, listen, stop, clearError: () => setError("") };
}

const MUTE_KEY = "dot.muted";

export function useMuted() {
  const [muted, setMutedState] = useState(() => localStorage.getItem(MUTE_KEY) === "1");
  const setMuted = (m: boolean) => {
    localStorage.setItem(MUTE_KEY, m ? "1" : "0");
    if (m) stopSpeaking();
    setMutedState(m);
  };
  return [muted, setMuted] as const;
}

export function speak(text: string) {
  if (!text || typeof speechSynthesis === "undefined" || localStorage.getItem(MUTE_KEY) === "1") return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-IN";
  u.rate = 1.05;
  speechSynthesis.speak(u);
}

export function stopSpeaking() {
  if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
}
