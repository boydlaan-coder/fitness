/**
 * Record factories: the only place the app creates workouts, sets, custom exercises and device
 * records (C2, C4 and C4b in docs/data-format.md). Pure: the time comes in as `now` (a Date) and
 * randomness as `rand` (a function returning [0, 1)), so tests can pin both.
 * Every record leaves here with the local sync bookkeeping `_sync` (state "dirty"); toRemote()
 * strips it before upload, because the schemas reject any field they do not name.
 * Pure ES module: runs in the browser and in Node.
 */
import { localDate, localHHmm, nowIso } from "./time.js";

/** `digits` lowercase hex characters, one rand() call each. */
function hex(digits, rand) {
  let out = "";
  for (let i = 0; i < digits; i += 1) out += Math.floor(rand() * 16).toString(16);
  return out;
}

/**
 * The name's lowercase ASCII words (diacritics stripped) joined by single hyphens, cut to 40
 * characters; "oefening" when no word is left.
 */
function slug(name) {
  const words = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[a-z0-9]+/g);
  return (words ?? []).join("-").slice(0, 40).replace(/-$/, "") || "oefening";
}

/** The record with fresh sync bookkeeping: not yet uploaded. */
function withSync(kind, record) {
  const path = pathFor(kind, record);
  return { ...record, _sync: { path, state: "dirty", remoteSha: null, lastError: null, tries: 0 } };
}

/**
 * A new, empty workout (C2) that starts now. Its id and file carry the Amsterdam start time and
 * the same 6 random hex digits:
 * `w-20261215-0745-3f9a2c` in `workouts/2026/2026-12-15T0745-3f9a2c.json`.
 * @param {object} options
 * @param {string} [options.title] may be empty
 * @param {string|null} [options.planId] the plan this workout follows
 * @param {Date} [options.now] the start; defaults to now
 * @param {string} options.deviceId "d-7c1e"
 * @param {string} options.appVersion
 * @param {() => number} [options.rand] defaults to Math.random
 */
export function newWorkout({
  title = "",
  planId = null,
  now = new Date(),
  deviceId,
  appVersion,
  rand = Math.random,
}) {
  const startedAt = nowIso(now);
  const date = localDate(startedAt);
  const hhmm = localHHmm(startedAt);
  const suffix = hex(6, rand);
  return withSync("workout", {
    schemaVersion: 1,
    id: `w-${date.replaceAll("-", "")}-${hhmm}-${suffix}`,
    file: `workouts/${date.slice(0, 4)}/${date}T${hhmm}-${suffix}.json`,
    source: "app",
    title,
    planId,
    date,
    startedAt,
    endedAt: null,
    updatedAt: startedAt,
    deleted: false,
    notes: "",
    exercises: [],
    app: { version: appVersion, device: deviceId },
  });
}

/**
 * A new workout that follows a plan (C3): the plan's title and id, and its exercises with their
 * targets as sets that are not done yet. The plan itself is left untouched.
 * @param {object} plan a C3 plan
 * @param {object} options as for newWorkout: now, deviceId, appVersion, rand
 */
export function workoutFromPlan(plan, { now, deviceId, appVersion, rand }) {
  return {
    ...newWorkout({ title: plan.title, planId: plan.id, now, deviceId, appVersion, rand }),
    exercises: plan.exercises.map((exercise) => ({
      exerciseId: exercise.exerciseId,
      name: exercise.name,
      track: exercise.track,
      restSec: exercise.restSec,
      notes: exercise.notes,
      sets: exercise.sets.map((set) => ({ ...newSet(set), warmup: set.warmup })),
    })),
  };
}

/**
 * A new set that is not done, prefilled with the weight, reps, seconds and meters of
 * `previousSet` (each null when absent). It is never a warm-up and has no time yet, so the
 * `{ now }` that C8 lets callers pass is not needed.
 * @param {object|null} [previousSet] a workout or plan set
 */
export function newSet(previousSet) {
  return {
    weightKg: previousSet?.weightKg ?? null,
    reps: previousSet?.reps ?? null,
    seconds: previousSet?.seconds ?? null,
    meters: previousSet?.meters ?? null,
    warmup: false,
    done: false,
    at: null,
  };
}

/**
 * A new custom exercise (C4) with id `c-<slug of the name>-<4 random hex>`. With at least one
 * primary muscle it is "classified" (by `classifiedBy`, which defaults to "boyd": in the app he
 * is the one who picks muscles); without one it is "unclassified", with empty muscle lists and
 * `classifiedBy` null, waiting for Claude.
 * @param {object} options
 * @param {string} options.name as typed; surrounding spaces are dropped
 * @param {"weight_reps"|"reps"|"time"|"distance"} [options.track]
 * @param {string[]} [options.primary] muscle keys
 * @param {string[]} [options.secondary] muscle keys
 * @param {"app-suggestion"|"boyd"|"claude"|null} [options.classifiedBy]
 * @param {Date} [options.now] defaults to now
 * @param {() => number} [options.rand] defaults to Math.random
 */
export function newCustomExercise({
  name,
  track = "weight_reps",
  primary = [],
  secondary = [],
  classifiedBy = null,
  now = new Date(),
  rand = Math.random,
}) {
  const classified = primary.length > 0;
  const createdAt = nowIso(now);
  return withSync("customExercise", {
    schemaVersion: 1,
    id: `c-${slug(name)}-${hex(4, rand)}`,
    name: name.trim(),
    aliases: [],
    track,
    primary: [...new Set(primary)],
    secondary: classified ? [...new Set(secondary)] : [],
    status: classified ? "classified" : "unclassified",
    classifiedBy: classified ? (classifiedBy ?? "boyd") : null,
    createdAt,
    updatedAt: createdAt,
  });
}

/**
 * The record of this installed copy of the app (C4b).
 * @param {object} options
 * @param {string} options.deviceId "d-7c1e"
 * @param {string} options.appVersion
 * @param {string} options.userAgent
 * @param {*} options.standalone navigator.standalone: only `true` counts as installed (a desktop
 *   browser leaves it undefined)
 * @param {Date} [options.now] defaults to now
 */
export function newDevice({ deviceId, appVersion, userAgent, standalone, now = new Date() }) {
  return withSync("device", {
    schemaVersion: 1,
    id: deviceId,
    appVersion,
    userAgent,
    standalone: standalone === true,
    lastSeen: nowIso(now),
  });
}

/**
 * A record's path in the data repo (C1).
 * @param {"workout"|"plan"|"customExercise"|"device"} kind
 * @param {object} record
 * @returns {string} e.g. "plans/2026-12-15-full-body-a.json"
 */
export function pathFor(kind, record) {
  switch (kind) {
    case "workout":
      return record.file;
    case "plan":
      return `plans/${record.id.replace(/^p-/, "")}.json`;
    case "customExercise":
      return `exercises/custom/${record.id}.json`;
    case "device":
      return `devices/${record.id}.json`;
    default:
      throw new Error(`pathFor: unknown record kind "${kind}"`);
  }
}

/**
 * The record as it goes to the data repo: a shallow copy without `_sync`. The record itself is
 * left untouched.
 * @param {object} record
 * @returns {object}
 */
export function toRemote(record) {
  const { _sync, ...remote } = record;
  return remote;
}
