import type { GeoPoint } from "./types";

const KEY = "dot.useLocation";

/** "off" only after the user turned it off here; otherwise we follow the browser's permission. */
export const locationTurnedOff = () => localStorage.getItem(KEY) === "0";
export const setLocationPref = (on: boolean) => localStorage.setItem(KEY, on ? "1" : "0");

export async function locationGranted(): Promise<boolean> {
  try {
    return (await navigator.permissions.query({ name: "geolocation" })).state === "granted";
  } catch {
    return false;
  }
}

/** Coords for a new turn. Never prompts unless `prompt` (the user tapped "Use my location"). */
export async function currentLocation(prompt = false): Promise<GeoPoint | undefined> {
  if (!navigator.geolocation || locationTurnedOff()) return undefined;
  if (!prompt && !(await locationGranted())) return undefined;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude }),
      () => resolve(undefined),
      { timeout: 6000, maximumAge: 5 * 60_000 },
    );
  });
}
