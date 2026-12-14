/**
 * The rest timer, and what keeps the phone usable during a workout: the countdown after each
 * ticked set, a beep when it ends, and the Screen Wake Lock. No vibration: iOS has none.
 *
 * The countdown is arithmetic over timestamps: a rest ends `seconds` after the tick that started
 * it, moved by Boyd's ±15 s, so a backgrounded or reloaded app shows the right time. What Boyd did
 * to the current rest is the module's one piece of state, so leaving the workout screen and coming
 * back keeps it. Sound and wake lock touch the browser only when called: the module loads in Node.
 */

// A rest that ended longer ago than this (the app was in the background) ends without beep or flash.
const CUE_LATE_MS = 3_000;
const BEEP_HZ = 880;

// The rest after the last tick: when it ends, and what this app session saw of it.
let current = null; // { key, endsAt, seen, cued, skipped }
let audio = null;

const pad2 = (n) => String(n).padStart(2, "0");

/**
 * A duration as a clock, rounded down to the second.
 * @param {number} ms
 * @returns {string} "0:45", "12:34", "1:02:03"; a negative duration reads "0:00"
 */
export function formatClock(ms) {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const clock = `${pad2(minutes)}:${pad2(total % 60)}`;
  return hours ? `${hours}:${clock}` : clock.replace(/^0/, "");
}

/**
 * The rest after the last ticked set, at `now`.
 * @param {{key: string, atMs: number, seconds: number}|null} last the last tick: a key unique to
 *   it, when it happened (epoch ms) and how long the rest after it is
 * @param {number} [now] epoch ms
 * @returns {{running: boolean, remainingMs: number, cue: boolean}|null} null when there is no rest
 *   to show: nothing ticked, skipped, or ended before this app session saw it run (a reload long
 *   after the tick). `running` false is "Rust klaar", until skipRest(). `cue` is true on one call:
 *   the first after the end, unless the end is more than 3 s back, so a late return shows the bar
 *   without a beep.
 */
export function rest(last, now = Date.now()) {
  if (last === null) return null;
  if (current?.key !== last.key) {
    const endsAt = last.atMs + last.seconds * 1000;
    current = { key: last.key, endsAt, seen: false, cued: false, skipped: false };
  }
  if (current.skipped) return null;
  const remainingMs = current.endsAt - now;
  if (remainingMs > 0) {
    current.seen = true;
    return { running: true, remainingMs, cue: false };
  }
  if (!current.seen) return null;
  const cue = !current.cued && now - current.endsAt <= CUE_LATE_MS;
  current.cued = true;
  return { running: false, remainingMs: 0, cue };
}

/**
 * Moves the end of the running rest by `seconds` (−15 or +15); it never ends before `now`.
 * @param {number} seconds
 * @param {number} [now] epoch ms
 */
export function adjustRest(seconds, now = Date.now()) {
  if (current && !current.skipped && current.endsAt > now) {
    current.endsAt = Math.max(now, current.endsAt + seconds * 1000);
  }
}

/** Ends the rest without a cue ("Overslaan"), or closes "Rust klaar". */
export function skipRest() {
  if (current) current.skipped = true;
}

/**
 * Creates or resumes the AudioContext. Browsers allow sound only from a tap, so the workout screen
 * calls this on every tap; once the context runs it does nothing. The default audio session is
 * kept, so the silent switch mutes the beep.
 */
export function unlockSound() {
  if (!("AudioContext" in globalThis)) return;
  audio ??= new AudioContext();
  if (audio.state !== "running") {
    audio.resume().catch(() => {
      // Still locked: the bar and the flash carry the message, and the next tap tries again.
    });
  }
}

/** Two short tones, once a tap has unlocked sound; silent before that. */
export function beep() {
  if (audio?.state !== "running") return;
  const start = audio.currentTime;
  for (const offset of [0, 0.25]) {
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.value = BEEP_HZ;
    volume.gain.setValueAtTime(0.0001, start + offset);
    volume.gain.exponentialRampToValueAtTime(0.4, start + offset + 0.01);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.18);
    tone.connect(volume).connect(audio.destination);
    tone.start(start + offset);
    tone.stop(start + offset + 0.2);
  }
}

/**
 * Keeps the screen on until the returned function is called. The browser drops the lock whenever
 * the page is hidden, so it is asked for again each time the page becomes visible. Without the
 * Screen Wake Lock API, or when the lock is refused (Low Power Mode), the screen dims as usual.
 * @returns {() => void} releases the lock
 */
export function keepScreenOn() {
  if (!("wakeLock" in navigator)) return () => {};
  let wanted = true;
  let asking = false;
  let lock = null;

  async function ask() {
    if (!wanted || asking || document.visibilityState !== "visible" || lock?.released === false) {
      return;
    }
    asking = true;
    try {
      lock = await navigator.wakeLock.request("screen");
      if (!wanted) lock.release();
    } catch {
      // Refused (Low Power Mode, or hidden meanwhile): asked again when the page is visible.
    } finally {
      asking = false;
    }
  }

  document.addEventListener("visibilitychange", ask);
  ask();
  return () => {
    wanted = false;
    document.removeEventListener("visibilitychange", ask);
    lock?.release();
  };
}
