/**
 * The app shell (C8): it starts the app, routes between the screens and owns what is app-wide.
 *
 * Start: open the database, load the exercise library (with Boyd's custom exercises) and the volume
 * rules, register the service worker, ask for persistent storage, record this device when it is new
 * or runs a new build (C4b), finish or remove a workout left open (C6), read the sync status as
 * stored, show the screen, start the sync.
 * The route lives in the URL hash, "#workout?id=w-…". A screen module exports
 * mount(root, ctx, params) → { unmount() }; the shell unmounts the screen on view before it mounts
 * the next one into a fresh element. Only the shell raises banners: a sync problem, the install
 * hint and a new version.
 */

import { openDb } from "./db.js";
import { loadLibrary } from "./library.js";
import * as records from "./records.js";
import { createSync } from "./sync.js";
import * as time from "./time.js";
import * as timer from "./timer.js";
import * as addExerciseScreen from "./ui/add-exercise.js";
import { banner, el, toast } from "./ui/common.js";
import * as historyDetailScreen from "./ui/history-detail.js";
import * as historyScreen from "./ui/history.js";
import * as progressScreen from "./ui/progress.js";
import * as settingsScreen from "./ui/settings.js";
import * as todayScreen from "./ui/today.js";
import * as volumeScreen from "./ui/volume-view.js";
import * as workoutScreen from "./ui/workout.js";
import { VERSION } from "./version.js";
import * as volume from "./volume.js";

// Each route: its screen, the tab it sits under, and whether new data from GitHub mounts it again
// while it is on view. Only screens that just show data do; never one Boyd may be typing in.
const ROUTES = {
  today: { screen: todayScreen, tab: "today", remount: true },
  workout: { screen: workoutScreen, tab: "today", remount: false },
  "add-exercise": { screen: addExerciseScreen, tab: "today", remount: false },
  volume: { screen: volumeScreen, tab: "volume", remount: true },
  history: { screen: historyScreen, tab: "history", remount: true },
  "history-detail": { screen: historyDetailScreen, tab: "history", remount: false },
  progress: { screen: progressScreen, tab: "history", remount: true },
  settings: { screen: settingsScreen, tab: "settings", remount: false },
};

const STALE_MS = 3 * 60 * 60 * 1000; // C6: a workout in progress, untouched this long, was left behind
const INSTALL_HINT = "Zet deze app op je beginscherm: tik op Deel, dan Zet op beginscherm";
const UPDATE_READY = "Nieuwe versie klaar — tik om te verversen (je workout blijft bewaard)";
const SYNC_STUCK = "Synchroniseren liep vast — je gegevens staan nog op je telefoon";
// Sync problems Boyd fixes in Instellingen: the key or the repo. The others pass by themselves.
const FIXED_IN_SETTINGS = new Set(["auth", "forbidden", "not-found"]);

const main = document.getElementById("app");
const tabs = [...document.querySelectorAll(".tabbar a[data-route]")];
const statusListeners = new Set();
let ctx; // built at the start, handed to every screen (C8)
let current = null; // the screen on view: { route, params, hash, unmount }
let syncProblem = null; // the sync problem on view: { message, banner }

start().catch((error) => {
  console.error(error);
  main.replaceChildren(
    el(
      "div",
      { class: "screen" },
      el("p", { class: "empty", text: "De app kon niet starten." }),
      el("button", {
        class: "btn btn-primary btn-block",
        type: "button",
        text: "Opnieuw proberen",
        on: { click: () => location.reload() },
      }),
    ),
  );
});

async function start() {
  const db = await openDb();
  const [library, rules] = await Promise.all([
    db.getCustomExercises().then((customExercises) => loadLibrary({ fetchJson, customExercises })),
    fetchJson("data/volume-rules.json"),
  ]);
  registerServiceWorker().catch((error) => console.warn("The service worker did not register:", error));
  persistStorage().catch((error) => console.warn("Persistent storage was not granted:", error));
  await recordDevice(db);
  ctx = { db, library, rules, volume, time, records, timer, sync: startSync(db, library), nav: { go, back } };
  await finishStaleWorkouts().catch(reportError); // a workout it could not end never keeps the app from starting
  // Before anything can mount: the first screen shows the stored key and count, not the engine's
  // starting values ("Sleutel ontbreekt").
  await ctx.sync.refresh();

  for (const tab of tabs) {
    tab.addEventListener("click", (event) => {
      event.preventDefault();
      go(tab.dataset.route);
    });
  }
  window.addEventListener("popstate", () => show());
  window.addEventListener("hashchange", () => show());
  window.addEventListener("online", () => ctx.sync.request("online"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    finishStaleWorkouts()
      .catch(reportError)
      .then(() => ctx.sync.request("visible"));
  });
  // iOS shows :active, the tap feedback in base.css, only on a page that listens for touches.
  document.addEventListener("touchstart", () => {}, { passive: true });
  statusListeners.add(showSyncProblem);
  if ("standalone" in navigator && !navigator.standalone) banner(INSTALL_HINT);

  show();
  ctx.sync.request("start");
}

/** A JSON file of the app by its path under src/, such as "data/volume-rules.json". */
async function fetchJson(path) {
  const response = await fetch(new URL(`../${path}`, import.meta.url));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

// The service worker keeps the app working offline (sw.js). A new build waits until Boyd taps the
// banner; then it takes over and the page reloads, with every set already stored. The app looks for
// a new build again whenever it comes back into view.
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.register("sw.js", { scope: "./" });
  let offered = null; // { worker, banner }
  let updating = false;
  const offer = (worker) => {
    // Without a controller this is the first install, not an update.
    if (!navigator.serviceWorker.controller || worker === offered?.worker) return;
    offered?.banner.close();
    const onAction = () => {
      updating = true;
      worker.postMessage({ type: "SKIP_WAITING" });
    };
    offered = { worker, banner: banner(UPDATE_READY, { action: "Verversen", onAction }) };
  };
  const watch = (worker) =>
    worker?.addEventListener("statechange", () => worker.state === "installed" && offer(worker));

  if (registration.waiting) offer(registration.waiting);
  watch(registration.installing);
  registration.addEventListener("updatefound", () => watch(registration.installing));
  // sw.js also takes control on its first install: only an update Boyd asked for reloads the page.
  navigator.serviceWorker.addEventListener("controllerchange", () => updating && location.reload());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    registration.update().catch((error) => console.warn("No check for a new build:", error));
  });
}

// Asks the browser never to evict the app's data; iOS grants it to a Home Screen app.
async function persistStorage() {
  if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
}

// C4b: the device record goes up on the first run and with every new build.
async function recordDevice(db) {
  if ((await db.getMeta("device"))?.appVersion === VERSION) return;
  const device = records.newDevice({
    deviceId: await db.getMeta("deviceId"),
    appVersion: VERSION,
    userAgent: navigator.userAgent,
    standalone: navigator.standalone,
  });
  await db.putDevice(device);
}

// Wires the sync engine (C6) into ctx.sync. The engine reaches the database through a door that
// notes when a pull or a merge changed local data; after such a pass the custom exercises go back
// into the library (Claude may have classified one) and a screen that only shows data mounts again.
// A failing run (storage, a bug) shows a calm toast, so ctx.sync.request never rejects; a GitHub
// problem is in status().error, and on a banner while it lasts. ctx.sync.refresh never rejects
// either: a failure goes to the console only, and the run that follows says what it finds.
function startSync(db, library) {
  let changed = false;
  const store = {
    ...db,
    async putRemote(...args) {
      const stored = await db.putRemote(...args);
      changed ||= stored;
      return stored;
    },
    async removePlanByPath(path) {
      await db.removePlanByPath(path);
      changed = true;
    },
  };
  const engine = createSync({
    store,
    onStatus(status) {
      for (const listener of statusListeners) {
        try {
          listener(status);
        } catch (error) {
          reportError(error);
        }
      }
      if (!changed) return;
      changed = false;
      takeInRemoteData(db, library).catch(reportError);
    },
  });
  return {
    request: (reason) =>
      engine.run(reason).catch((error) => {
        console.error(error);
        toast(SYNC_STUCK);
      }),
    refresh: () => engine.refresh().catch(reportError),
    status: engine.status,
    /** Calls `listener(status)` at the start and the end of every sync pass. @returns {() => void} stops it */
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  };
}

async function takeInRemoteData(db, library) {
  for (const exercise of await db.getCustomExercises()) library.addCustom(exercise);
  if (current && ROUTES[current.route].remount) mount(current);
}

// The sync's problem as a banner while it lasts (C6 push step 4); a key or repo problem leads to
// Instellingen.
function showSyncProblem({ error }) {
  if (syncProblem?.message === error?.message) return;
  syncProblem?.banner.close();
  syncProblem = null;
  if (!error) return;
  const options = FIXED_IN_SETTINGS.has(error.code)
    ? { tone: "warn", action: "Instellingen", onAction: () => go("settings") }
    : { tone: error.code === "record" ? "warn" : "info" };
  syncProblem = { message: error.message, banner: banner(error.message, options) };
}

// C6: a workout still in progress whose last change is more than 3 hours old was left behind. One
// with a done set is finished and kept, ending at its last done set; one without is removed, so the
// plan it followed is back on Vandaag and no empty workout reaches GitHub. A screen that holds such
// a workout gives way to Vandaag, so it cannot save its stale copy over the result; at the start
// the URL alone moves to Vandaag, and the first show() mounts it.
async function finishStaleWorkouts() {
  const { db } = ctx;
  const activeId = await db.getActiveWorkoutId();
  const ended = new Set();
  for (const workout of await db.listWorkouts()) {
    if (workout.endedAt !== null || Date.now() - time.instant(workout.updatedAt) <= STALE_MS) continue;
    const day = time.formatDateNl(workout.date);
    if (hasDoneSet(workout)) {
      await db.putWorkout({ ...workout, endedAt: endOf(workout) });
      if (workout.id === activeId) await db.setActiveWorkoutId(null);
      toast(`Je workout van ${day} is afgerond en bewaard`);
    } else {
      await db.discardWorkout(workout.id); // also clears the active workout id when it points here
      toast(`Je workout van ${day} had geen afgevinkte sets en is verwijderd`);
    }
    ended.add(workout.id);
  }
  if (ended.size === 0) return;
  const { params } = locate(location.hash);
  if (ended.has(params.id ?? params.workoutId)) {
    history.replaceState(history.state, "", "#today");
    if (current) show();
  } else if (current && ROUTES[current.route].remount) {
    mount(current);
  }
}

function hasDoneSet(workout) {
  return workout.exercises.some((exercise) => exercise.sets.some((set) => set.done));
}

function endOf(workout) {
  const done = workout.exercises.flatMap((exercise) => exercise.sets).filter((set) => set.done && set.at);
  if (done.length === 0) return workout.updatedAt;
  return done.map((set) => set.at).reduce((last, at) => (time.instant(at) > time.instant(last) ? at : last));
}

// ----- Routing -----

/** ctx.nav.go: shows a route, as a new step back can return from. */
function go(route, params = {}) {
  if (!Object.hasOwn(ROUTES, route)) throw new Error(`nav.go: unknown route "${route}"`);
  const hash = hashFor(route, params);
  if (hash === current?.hash) {
    mount(current);
    return;
  }
  history.pushState({ depth: depth() + 1 }, "", hash);
  show();
}

/** ctx.nav.back: one step back; Vandaag when the app has no step to go back to. */
function back() {
  if (depth() > 0) {
    history.back();
    return;
  }
  history.replaceState(null, "", "#today");
  show();
}

// How many of the app's own steps lie behind this one (kept in each history entry by go()).
function depth() {
  return history.state?.depth ?? 0;
}

// Shows the screen the URL names, unless it is on view already.
function show() {
  const target = locate(location.hash);
  if (target.hash === current?.hash) return;
  if (current) main.focus({ preventScroll: true });
  mount(target);
  window.scrollTo(0, 0);
}

// Mounts a route's screen into a fresh element, once the screen on view has unmounted. The screen's
// ctx.sync.onStatus listeners stop when it unmounts, whether or not it stops them itself.
function mount({ route, params, hash }) {
  current?.unmount();
  const root = el("div", { dataset: { route } });
  const stops = [];
  const onStatus = (listener) => {
    const stop = ctx.sync.onStatus(listener);
    stops.push(stop);
    return stop;
  };
  let handle = null;
  current = {
    route,
    params,
    hash,
    unmount() {
      for (const stop of stops) stop();
      try {
        handle?.unmount();
      } catch (error) {
        reportError(error);
      }
    },
  };
  main.replaceChildren(root);
  for (const tab of tabs) {
    if (tab.dataset.route === ROUTES[route].tab) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  try {
    handle = ROUTES[route].screen.mount(root, { ...ctx, sync: { ...ctx.sync, onStatus } }, params);
  } catch (error) {
    console.error(error);
    root.replaceChildren(
      el("div", { class: "screen" }, el("p", { class: "empty", text: "Dit scherm lukt nu niet. Kies hieronder een ander scherm." })),
    );
  }
}

// "#workout?id=w-1" → { route: "workout", params: { id: "w-1" }, hash: "#workout?id=w-1" }; an empty
// or unknown route is Vandaag.
function locate(hash) {
  const [, name, query] = /^#?([^?]*)\??(.*)$/.exec(hash);
  const route = Object.hasOwn(ROUTES, name) ? name : "today";
  const params = route === name ? Object.fromEntries(new URLSearchParams(query)) : {};
  return { route, params, hash: hashFor(route, params) };
}

function hashFor(route, params) {
  const query = String(new URLSearchParams(Object.entries(params).filter(([, value]) => value != null)));
  return query ? `#${route}?${query}` : `#${route}`;
}
