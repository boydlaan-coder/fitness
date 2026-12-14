/**
 * Vandaag: the open workout first, then the plans Claude put ready (C3), then an empty start, then
 * one line on how the sync stands, kept live through ctx.sync.onStatus.
 */
import { VERSION } from "../version.js";
import { confirmSheet, el, toast } from "./common.js";

/**
 * The plans still to do, soonest first: dated `from` (yesterday) or later and followed by no
 * non-deleted workout yet. A plan is done once a workout carries its id, an open one included.
 */
function openPlans(plans, workouts, from) {
  const followed = new Set(workouts.filter((w) => !w.deleted).map((w) => w.planId));
  return plans
    .filter((plan) => plan.date >= from && !followed.has(plan.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, "nl"));
}

/** The sync line for a ctx.sync.status(): a missing key first, then a problem, then the queue. */
function syncText({ hasToken, error, pending }) {
  if (!hasToken) return "Sleutel ontbreekt — Instellingen";
  if (error) return error.message;
  if (pending === 0) return "Alles bijgewerkt";
  return pending === 1 ? "Nog 1 wacht op verbinding" : `Nog ${pending} wachten op verbinding`;
}

/** "Gisteren", "Vandaag" or "Morgen" around `today`, else the short Dutch date. */
function dayLabel(date, today, time) {
  if (date === today) return "Vandaag";
  if (date === time.addDays(today, 1)) return "Morgen";
  if (date === time.addDays(today, -1)) return "Gisteren";
  return time.formatDateNl(date);
}

function setsLabel(n) {
  return `${n} ${n === 1 ? "set" : "sets"}`;
}

/** Work sets ticked off as done. */
function doneWorkSets(workout) {
  return workout.exercises.reduce((n, ex) => n + ex.sets.filter((s) => s.done && !s.warmup).length, 0);
}

/** A timestamp's Amsterdam clock time: "07:45". */
function clock(iso, time) {
  const hhmm = time.localHHmm(iso);
  return `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
}

/** The workout in progress that meta.activeWorkoutId points at, or null. */
async function openWorkout(db) {
  const id = await db.getActiveWorkoutId();
  const workout = id ? await db.getWorkout(id) : undefined;
  return workout && workout.endedAt === null && !workout.deleted ? workout : null;
}

export function mount(root, ctx) {
  const { db, nav, time } = ctx;
  let live = true;
  let starting = false; // one start at a time: a double tap never opens two workouts
  const body = el("div", { class: "today-stack" });
  const syncLine = el("p", { class: "today-sync", role: "status" });
  const screen = el(
    "section",
    { class: "screen" },
    el("h1", { class: "screen-title", text: "Vandaag" }),
    body,
    syncLine,
  );
  root.replaceChildren(screen);

  function renderSync() {
    const status = ctx.sync.status();
    const text = syncText(status);
    syncLine.replaceChildren(
      status.hasToken
        ? text
        : el("button", {
            class: "today-sync-link",
            type: "button",
            text,
            on: { click: () => nav.go("settings") },
          }),
    );
  }

  async function start(plan) {
    if (starting) return;
    starting = true;
    try {
      const open = await openWorkout(db);
      if (open) {
        const resume = await confirmSheet(
          `Je workout van ${clock(open.startedAt, time)} staat nog open. Ga je daarmee verder?`,
          { yes: "Verder met je workout" },
        );
        if (resume) nav.go("workout", { id: open.id });
        return;
      }
      const options = { now: new Date(), deviceId: await db.getMeta("deviceId"), appVersion: VERSION };
      const workout = plan
        ? ctx.records.workoutFromPlan(plan, options)
        : ctx.records.newWorkout(options);
      await db.putWorkout(workout);
      await db.setActiveWorkoutId(workout.id);
      nav.go("workout", { id: workout.id });
    } catch (err) {
      toast("Starten lukte niet. Probeer het nog eens.");
      reportError(err);
    } finally {
      starting = false;
    }
  }

  function activeCard(workout) {
    return el(
      "article",
      { class: "card" },
      el("p", {
        class: "today-card-meta",
        text: `Gestart om ${clock(workout.startedAt, time)} · ${setsLabel(doneWorkSets(workout))} gedaan`,
      }),
      el("h2", { class: "today-card-title", text: workout.title || "Workout" }),
      el("button", {
        class: "btn btn-primary btn-block",
        type: "button",
        text: "Verder met je workout",
        on: { click: () => nav.go("workout", { id: workout.id }) },
      }),
    );
  }

  // With a workout open, continuing it is the one primary action on the screen.
  function planCard(plan, today, primary) {
    return el(
      "article",
      { class: "card" },
      el("p", { class: "today-card-meta", text: dayLabel(plan.date, today, time) }),
      el("h3", { class: "today-card-title", text: plan.title }),
      ...(plan.notes ? [el("p", { class: "today-card-notes", text: plan.notes })] : []),
      el(
        "ul",
        { class: "today-plan-exercises" },
        ...plan.exercises.map((exercise) =>
          el(
            "li",
            { class: "today-plan-exercise" },
            el("span", { class: "today-plan-name", text: exercise.name }),
            el("span", { class: "today-plan-sets", text: setsLabel(exercise.sets.length) }),
          ),
        ),
      ),
      el("button", {
        class: `btn ${primary ? "btn-primary" : "btn-secondary"} btn-block`,
        type: "button",
        text: "Start",
        "aria-label": `Start ${plan.title}`,
        on: { click: () => start(plan) },
      }),
    );
  }

  async function load() {
    const [active, plans, workouts] = await Promise.all([
      openWorkout(db),
      db.listPlans(),
      db.listWorkouts(),
    ]);
    if (!live) return;
    const today = time.localDate(time.nowIso());
    const open = openPlans(plans, workouts, time.addDays(today, -1));
    body.replaceChildren(
      ...(active ? [activeCard(active)] : []),
      ...(open.length
        ? [
            el("h2", { class: "section-title", text: "Gepland" }),
            ...open.map((plan) => planCard(plan, today, !active)),
          ]
        : []),
      ...(active || open.length
        ? []
        : [
            el("p", {
              class: "empty",
              text: "Er staat niets klaar. Start een lege workout, of vraag Claude er een klaar te zetten.",
            }),
          ]),
      el("button", {
        class: "btn btn-secondary btn-block",
        type: "button",
        text: "Lege workout starten",
        on: { click: () => start(null) },
      }),
    );
  }

  renderSync();
  const stopSync = ctx.sync.onStatus(renderSync);
  load().catch((err) => {
    if (live) body.replaceChildren(el("p", { class: "empty", text: "Laden lukte niet. Probeer het zo nog eens." }));
    reportError(err);
  });

  return {
    unmount() {
      live = false;
      stopSync();
      screen.remove();
    },
  };
}
