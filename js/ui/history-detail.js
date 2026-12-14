/**
 * One workout, read-only, with "Bewerken" (the workout screen edits finished workouts too) and
 * "Verwijderen": a finished workout becomes a tombstone that syncs, while one still in progress was
 * never synced and is removed from this phone only.
 */
import { confirmSheet, el, formatKg, toast } from "./common.js";

/** A timestamp's Amsterdam clock time: "07:45". */
function clock(iso, time) {
  const hhmm = time.localHHmm(iso);
  return `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
}

/** The date, the clock times and the duration; an open workout says since when. */
function detailMeta(workout, time) {
  const date = time.formatDateNl(workout.date);
  const from = clock(workout.startedAt, time);
  if (workout.endedAt === null) return `${date} · vanaf ${from} · bezig`;
  const took = time.formatDuration(time.instant(workout.endedAt) - time.instant(workout.startedAt));
  return `${date} · ${from}–${clock(workout.endedAt, time)} · ${took}`;
}

/** One set as text, shaped by its exercise's track (C2); a value not filled in shows as "–". */
function setText(track, set) {
  const num = (n, unit = "") => (n == null ? "–" : `${formatKg(n)}${unit}`);
  if (track === "reps") {
    const reps = set.reps === 1 ? "1 herhaling" : `${num(set.reps)} herhalingen`;
    return set.weightKg == null ? reps : `${reps} · +${num(set.weightKg, " kg")}`;
  }
  if (track === "time") return num(set.seconds, " s");
  if (track === "distance") {
    const meters = num(set.meters, " m");
    return set.seconds == null ? meters : `${meters} in ${num(set.seconds, " s")}`;
  }
  return `${num(set.weightKg, " kg")} × ${num(set.reps)}`;
}

export function mount(root, ctx, params) {
  const { nav } = ctx;
  let live = true;
  const body = el("div");
  const screen = el(
    "section",
    { class: "screen" },
    el(
      "button",
      { class: "btn btn-ghost history-back", type: "button", on: { click: () => nav.back() } },
      el("span", { "aria-hidden": "true", text: "‹" }),
      "Terug",
    ),
    body,
  );
  root.replaceChildren(screen);

  async function remove(shown) {
    const sure = await confirmSheet(
      shown.endedAt === null
        ? "Deze open workout verwijderen? De sets erin gaan dan weg."
        : "Deze workout verwijderen? Hij telt dan niet meer mee.",
      { yes: "Verwijderen" },
    );
    if (!sure) return;
    try {
      // The stored copy, not the one on screen: the 3-hour auto-finish may have closed it since.
      const workout = await ctx.db.getWorkout(shown.id);
      if (workout?.endedAt === null) {
        await ctx.db.discardWorkout(workout.id);
      } else if (workout && !workout.deleted) {
        await ctx.db.putWorkout({ ...workout, deleted: true });
        ctx.sync.request("workout-deleted"); // never rejects: the shell shows a failed run itself
      }
      toast("Workout verwijderd");
      nav.go("history");
    } catch (err) {
      toast("Verwijderen lukte niet. Probeer het nog eens.");
      reportError(err);
    }
  }

  function setRow(track, set, index) {
    return el(
      "li",
      { class: set.done ? "history-set" : "history-set is-open" },
      el("span", { class: "history-set-nr", text: String(index + 1) }),
      el("span", { class: "history-set-value", text: setText(track, set) }),
      el("span", { class: "history-set-tag", text: set.warmup ? "opwarmset" : "" }),
      set.done
        ? el("span", { class: "history-set-check", role: "img", "aria-label": "gedaan", text: "✓" })
        : el("span", { class: "history-set-check" }),
    );
  }

  function exerciseCard(exercise) {
    return el(
      "section",
      { class: "card history-exercise" },
      el(
        "h2",
        { class: "history-exercise-title" },
        el(
          "button",
          {
            class: "history-exercise-link",
            type: "button",
            "aria-label": `Voortgang van ${exercise.name}`,
            on: { click: () => nav.go("progress", { exerciseId: exercise.exerciseId }) },
          },
          el("span", { class: "history-exercise-name", text: exercise.name }),
          el(
            "span",
            { class: "history-exercise-more" },
            "Voortgang",
            el("span", { "aria-hidden": "true", text: " ›" }),
          ),
        ),
      ),
      el(
        "ol",
        { class: "history-sets" },
        ...exercise.sets.map((set, index) => setRow(exercise.track, set, index)),
      ),
      ...(exercise.notes ? [el("p", { class: "history-notes", text: exercise.notes })] : []),
    );
  }

  function render(workout) {
    if (!workout || workout.deleted) {
      body.replaceChildren(
        el("h1", { class: "screen-title", text: "Workout" }),
        el("p", { class: "empty", text: "Deze workout is er niet meer." }),
      );
      return;
    }
    body.replaceChildren(
      el("h1", { class: "screen-title", text: workout.title || "Workout" }),
      el("p", { class: "history-detail-meta", text: detailMeta(workout, ctx.time) }),
      ...(workout.notes ? [el("p", { class: "history-notes", text: workout.notes })] : []),
      ...(workout.exercises.length
        ? workout.exercises.map((exercise) => exerciseCard(exercise))
        : [el("p", { class: "empty", text: "Geen oefeningen in deze workout." })]),
      el(
        "div",
        { class: "history-actions" },
        el("button", {
          class: "btn btn-secondary btn-block",
          type: "button",
          text: workout.endedAt === null ? "Verder met je workout" : "Bewerken",
          on: { click: () => nav.go("workout", { id: workout.id }) },
        }),
        el("button", {
          class: "btn btn-ghost btn-block",
          type: "button",
          text: "Verwijderen",
          on: { click: () => remove(workout) },
        }),
      ),
    );
  }

  ctx.db
    .getWorkout(params.id)
    .then((workout) => {
      if (live) render(workout);
    })
    .catch((err) => {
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
