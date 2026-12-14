/**
 * Geschiedenis: every workout on this phone, newest first; a tap opens it (history-detail).
 */
import { el } from "./common.js";

function setsLabel(n) {
  return `${n} ${n === 1 ? "set" : "sets"}`;
}

/** Work sets ticked off as done. */
function doneWorkSets(workout) {
  return workout.exercises.reduce((n, ex) => n + ex.sets.filter((s) => s.done && !s.warmup).length, 0);
}

/** A row's second line: the date, the done work sets, and how long it took or that it is open. */
function rowMeta(workout, time) {
  const took = workout.endedAt
    ? time.formatDuration(time.instant(workout.endedAt) - time.instant(workout.startedAt))
    : "bezig";
  return `${time.formatDateNl(workout.date)} · ${setsLabel(doneWorkSets(workout))} · ${took}`;
}

export function mount(root, ctx) {
  let live = true;
  const body = el("div");
  const screen = el(
    "section",
    { class: "screen" },
    el("h1", { class: "screen-title", text: "Geschiedenis" }),
    body,
  );
  root.replaceChildren(screen);

  function row(workout) {
    return el(
      "li",
      { class: "list-item" },
      el(
        "button",
        {
          class: "history-row",
          type: "button",
          on: { click: () => ctx.nav.go("history-detail", { id: workout.id }) },
        },
        el("span", { class: "history-row-title", text: workout.title || "Workout" }),
        el("span", { class: "history-row-meta", text: rowMeta(workout, ctx.time) }),
      ),
    );
  }

  async function load() {
    const workouts = await ctx.db.listWorkouts();
    if (!live) return;
    body.replaceChildren(
      workouts.length
        ? el("ul", { class: "list" }, ...workouts.map(row))
        : el("p", {
            class: "empty",
            text: "Nog geen workouts. Elke workout die je start, komt hier te staan.",
          }),
    );
  }

  load().catch((err) => {
    if (live) body.replaceChildren(el("p", { class: "empty", text: "Laden lukte niet. Probeer het zo nog eens." }));
    reportError(err);
  });

  return {
    unmount() {
      live = false;
      screen.remove();
    },
  };
}
