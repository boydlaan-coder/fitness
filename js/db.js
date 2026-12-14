/**
 * The app's database on IndexedDB: every workout, plan, custom exercise and setting is kept here
 * first and goes to GitHub from here (C6). It is the C7 store the sync engine works on, held to the
 * same behaviour as tests/support/memory-store.mjs, plus the app methods of C8.
 *
 * Database "fitness": the stores "workouts", "plans" and "customExercises" (key `id`) and "meta"
 * (key `key`, entries `{ key, value }`), which holds the settings and, under "device", this
 * device's own record. Every record carries `_sync` (C6); unsynced means `_sync.state !== "synced"`.
 * A method that reads a record and writes it back does both in one readwrite transaction, so the
 * screens and the sync engine never undo each other's change. Every read returns a fresh copy.
 */

import { toRemote } from "./records.js";
import { instant, nowIso } from "./time.js";

const NAME = "fitness";

// One step per database version, in order: step i takes the database from version i to i + 1, so
// a device that skipped versions runs every step it missed. A shipped step never changes; a new
// version adds one. The first step also gives this device its id (C4b).
const UPGRADES = [
  (idb) => {
    for (const name of ["workouts", "plans", "customExercises"]) idb.createObjectStore(name, { keyPath: "id" });
    idb.createObjectStore("meta", { keyPath: "key" }).put({ key: "deviceId", value: newDeviceId() });
  },
];

// The object store of each record kind (C7); the device record is the meta entry "device".
const STORE = { workout: "workouts", plan: "plans", customExercise: "customExercises", device: "meta" };
const ALL = ["workouts", "plans", "customExercises", "meta"];

// Settings that have a value before anyone sets one (C8).
const META_DEFAULTS = { dataRepo: "boydlaan-coder/fitness-data", defaultRestSec: 90 };

/**
 * Opens the database; the first run creates it, with this device's id in meta "deviceId".
 * Meta keys: githubToken · dataRepo · defaultRestSec · deviceId · device · activeWorkoutId ·
 * treeEtag · lastSyncAt.
 * @returns {Promise<object>} the store: the C7 methods the sync engine uses, then the app's
 */
export async function openDb() {
  const idb = await connect();
  const run = (names, mode, work) => transaction(idb, names, mode, work);

  // put*: the record under the sync bookkeeping as stored, since the sync engine may have moved
  // its remote sha, tries or last error after the caller read it. Marked dirty, it goes up on the
  // next sync run, with updatedAt set to now when the record has one (a device record has not).
  function save(kind, record, markDirty) {
    return run([STORE[kind]], "readwrite", async (stores) => {
      const stored = await read(stores, kind, record.id);
      const sync = stored?._sync ?? record._sync;
      const next = markDirty ? { ...record, _sync: { ...sync, state: "dirty" } } : { ...record, _sync: sync };
      if (markDirty && kind !== "device") next.updatedAt = nowIso();
      write(stores, kind, next);
      return next;
    });
  }

  const db = {
    // ----- C7: the sync engine's view -----

    /** Every unsynced record as `{ kind, record }`, the device record included; a workout only once it has ended. */
    listDirty: () =>
      run(ALL, "readonly", async (stores) =>
        (await everything(stores)).filter(
          ({ kind, record }) => record._sync.state !== "synced" && !(kind === "workout" && record.endedAt === null),
        ),
      ),

    /**
     * Compare-and-set after an upload. Always stores `remoteSha` (null included); marks the record
     * synced (tries 0, lastError null) only while `toRemote(record)` still equals `expected`, the
     * JSON that went up, whatever its key order. A record that is not there: false, nothing written.
     * @returns {Promise<boolean>} whether the record is now synced
     */
    markSynced: (kind, id, remoteSha, expected) =>
      run([STORE[kind]], "readwrite", async (stores) => {
        const record = await read(stores, kind, id);
        if (record === undefined) return false;
        const unchanged = sameJson(toRemote(record), expected);
        const sync = unchanged
          ? { ...record._sync, state: "synced", remoteSha, lastError: null, tries: 0 }
          : { ...record._sync, remoteSha };
        write(stores, kind, { ...record, _sync: sync });
        return unchanged;
      }),

    /** State "error" with `message`, one more try counted. A record that is not there: nothing. */
    markError: (kind, id, message) =>
      run([STORE[kind]], "readwrite", async (stores) => {
        const record = await read(stores, kind, id);
        if (record === undefined) return;
        const sync = { ...record._sync, state: "error", lastError: message, tries: record._sync.tries + 1 };
        write(stores, kind, { ...record, _sync: sync });
      }),

    /** The record, or undefined. */
    getLocal: (kind, id) => run([STORE[kind]], "readonly", (stores) => read(stores, kind, id)),

    /**
     * Stores a pulled record as synced, only when there is no local copy or the local copy is
     * synced: an unsynced one goes up next, through the merge, so this answers false and writes nothing.
     * @returns {Promise<boolean>} whether it was stored
     */
    putRemote: (kind, record, path, remoteSha) =>
      run([STORE[kind]], "readwrite", async (stores) => {
        const local = await read(stores, kind, record.id);
        if (local !== undefined && local._sync.state !== "synced") return false;
        write(stores, kind, { ...record, _sync: { path, state: "synced", remoteSha, lastError: null, tries: 0 } });
        return true;
      }),

    /** @returns {Promise<Map<string, string|null>>} repo path → remote sha, over every local record; null when never uploaded */
    knownShas: async () =>
      new Map((await run(ALL, "readonly", everything)).map(({ record }) => [record._sync.path, record._sync.remoteSha])),

    /** Removes the plan stored at that repo path (Claude withdrew it). */
    removePlanByPath: (path) =>
      run(["plans"], "readwrite", async ({ plans }) => {
        for (const plan of await request(plans.getAll())) {
          if (plan._sync.path === path) plans.delete(plan.id);
        }
      }),

    /** The setting, or its default (dataRepo "boydlaan-coder/fitness-data", defaultRestSec 90), else undefined. */
    getMeta: async (key) =>
      (await run(["meta"], "readonly", async ({ meta }) => request(meta.get(key))))?.value ?? META_DEFAULTS[key],

    setMeta: (key, value) =>
      run(["meta"], "readwrite", async ({ meta }) => {
        meta.put({ key, value });
      }),

    // ----- C8: the app's view -----

    /** The workout, or undefined. */
    getWorkout: (id) => db.getLocal("workout", id),

    /**
     * Stores a workout (autosave). With markDirty (the default) its updatedAt becomes now and its
     * sync state "dirty"; without, its sync state stays as stored and nothing goes up for it.
     * Either way the stored path, remote sha, tries and last error stay.
     * @returns {Promise<object>} the workout as stored
     */
    putWorkout: (workout, { markDirty = true } = {}) => save("workout", workout, markDirty),

    /** Workouts newest first (by startedAt as an instant), in progress included; deleted ones only on request. */
    listWorkouts: async ({ includeDeleted = false, limit } = {}) =>
      (await run(["workouts"], "readonly", async ({ workouts }) => request(workouts.getAll())))
        .filter((workout) => includeDeleted || !workout.deleted)
        .sort(newestFirst)
        .slice(0, limit),

    /**
     * The last sessions of one exercise, newest first, from non-deleted workouts: "Vorige keer",
     * the first set of a newly added exercise, Voortgang.
     * @returns {Promise<{workout: object, exercise: object}[]>} `exercise` is that workout's entry for the exerciseId
     */
    sessionsOf: async (exerciseId, { limit = 12, excludeWorkoutId } = {}) =>
      (await db.listWorkouts())
        .filter((workout) => workout.id !== excludeWorkoutId)
        .map((workout) => ({ workout, exercise: workout.exercises.find((entry) => entry.exerciseId === exerciseId) }))
        .filter(({ exercise }) => exercise !== undefined)
        .slice(0, limit),

    /**
     * Removes a workout that is still in progress (endedAt null) from this phone, never to be
     * uploaded, and clears activeWorkoutId when it points there. A finished workout is refused
     * (the promise rejects): delete it as a tombstone, putWorkout({ ...workout, deleted: true }).
     */
    discardWorkout: (id) =>
      run(["workouts", "meta"], "readwrite", async ({ workouts, meta }) => {
        const [workout, active] = await Promise.all([request(workouts.get(id)), request(meta.get("activeWorkoutId"))]);
        if (workout && workout.endedAt !== null) {
          throw new Error(`discardWorkout: workout ${id} has ended; delete it as a tombstone instead`);
        }
        if (workout) workouts.delete(id);
        if (active?.value === id) meta.put({ key: "activeWorkoutId", value: null });
      }),

    /** The id of the workout in progress, or null. */
    getActiveWorkoutId: async () => (await db.getMeta("activeWorkoutId")) ?? null,

    setActiveWorkoutId: (idOrNull) => db.setMeta("activeWorkoutId", idOrNull),

    /** Every plan Claude put ready, by date, then id. Plans only arrive through the sync. */
    listPlans: async () =>
      (await run(["plans"], "readonly", async ({ plans }) => request(plans.getAll()))).sort(
        (a, b) => compare(a.date, b.date) || compare(a.id, b.id),
      ),

    /** Every custom exercise (C4). */
    getCustomExercises: () =>
      run(["customExercises"], "readonly", async ({ customExercises }) => request(customExercises.getAll())),

    /** Stores a custom exercise, as putWorkout does a workout. @returns {Promise<object>} the exercise as stored */
    putCustomExercise: (exercise, { markDirty = true } = {}) => save("customExercise", exercise, markDirty),

    /** Stores this device's record (C4b) in meta "device", marked unsynced. @returns {Promise<object>} the record as stored */
    putDevice: (record) => save("device", record, true),
  };
  return db;
}

/** "d-" and 4 random hex digits (C4b). */
function newDeviceId() {
  const [n] = crypto.getRandomValues(new Uint16Array(1));
  return `d-${n.toString(16).padStart(4, "0")}`;
}

function connect() {
  const opening = indexedDB.open(NAME, UPGRADES.length);
  opening.onupgradeneeded = ({ oldVersion }) => {
    for (const step of UPGRADES.slice(oldVersion)) step(opening.result);
  };
  return request(opening);
}

/** A request's result, as a promise. */
function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Runs `work(stores)` in one transaction over the named stores, and resolves with its result once
 * the transaction has committed. `work` may await only requests on those stores: any other await
 * would let the transaction commit midway, and a read and the write that depends on it would no
 * longer be one step.
 */
async function transaction(idb, names, mode, work) {
  const tx = idb.transaction(names, mode);
  const committed = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
  const stores = Object.fromEntries(names.map((name) => [name, tx.objectStore(name)]));
  const [result] = await Promise.all([work(stores), committed]);
  return result;
}

// Within a transaction on the kind's store: the record with that id, or undefined.
async function read(stores, kind, id) {
  if (kind !== "device") return request(stores[STORE[kind]].get(id));
  const device = (await request(stores.meta.get("device")))?.value;
  return device?.id === id ? device : undefined;
}

function write(stores, kind, record) {
  if (kind === "device") stores.meta.put({ key: "device", value: record });
  else stores[STORE[kind]].put(record);
}

// Every record as { kind, record }: the C7 view the sync engine works on.
async function everything(stores) {
  const [workouts, plans, customExercises, device] = await Promise.all([
    request(stores.workouts.getAll()),
    request(stores.plans.getAll()),
    request(stores.customExercises.getAll()),
    request(stores.meta.get("device")),
  ]);
  return [
    ...workouts.map((record) => ({ kind: "workout", record })),
    ...plans.map((record) => ({ kind: "plan", record })),
    ...customExercises.map((record) => ({ kind: "customExercise", record })),
    ...(device ? [{ kind: "device", record: device.value }] : []),
  ];
}

function newestFirst(a, b) {
  return instant(b.startedAt) - instant(a.startedAt) || compare(b.id, a.id);
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Two JSON values are the same whatever their key order (C7).
function sameJson(a, b) {
  return canonical(a) === canonical(b);
}

function canonical(value) {
  return JSON.stringify(value, (_key, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  );
}
