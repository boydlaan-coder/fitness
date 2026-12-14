/**
 * The workout screen (route `workout` { id }): one card per exercise, each set ticked off with one
 * tap, the rest timer after every tick, and "Workout afronden" with a summary of the volume.
 * A finished workout opens here too (Geschiedenis → Bewerken): then there is no clock, no rest
 * timer and no "Workout afronden"; edits save themselves, and "Klaar" syncs them and goes back.
 * Every change is saved at once (C6), and every time shown is computed from timestamps, so a
 * reload or a backgrounded app shows the right elapsed and rest time.
 */
import { el, formatKg, parseDecimal, sheet, toast } from "./common.js";

const TICK_MS = 250;
const FALLBACK_REST_SEC = 90; // when meta.defaultRestSec holds no usable number
const UNDO_MS = 5_000;

// A set row's fields per track (C2), left to right, each with the step of its − and + buttons.
const KG = { key: "weightKg", label: "kg", name: "Kilo", step: 2.5, stepName: "2,5 kg", inputmode: "decimal" };
const EXTRA_KG = { ...KG, label: "+kg", name: "Extra kilo" };
const REPS = { key: "reps", label: "herh.", name: "Herhalingen", step: 1, stepName: "1 herhaling", inputmode: "numeric", whole: true };
const SECONDS = { key: "seconds", label: "sec", name: "Seconden", step: 5, stepName: "5 seconden", inputmode: "numeric" };
const METERS = { key: "meters", label: "meter", name: "Meter", step: 10, stepName: "10 meter", inputmode: "decimal" };
const FIELDS = { weight_reps: [KG, REPS], reps: [EXTRA_KG, REPS], time: [SECONDS], distance: [METERS, SECONDS] };

// Every workout write goes through one queue, across mounts: writes land in order, and a mount
// that follows another (back from "Oefening toevoegen") reads only after the last one has landed.
let writes = Promise.resolve();

function write(db, workout) {
  const written = writes.then(() => db.putWorkout(workout));
  writes = written.catch(() => {}); // the caller reports a failure; the queue goes on
  return written;
}

const isDoneWorkSet = (set) => set.done && !set.warmup;
const countSets = (n) => `${n} ${n === 1 ? "set" : "sets"}`;

const blurOnEnter = (event) => {
  if (event.key === "Enter") event.target.blur();
};

/** A set as "Vorige keer" writes it: [load, value], the load "" where the track has none. */
function describeSet(track, set) {
  const num = (n, unit = "") => (n == null ? "–" : `${formatKg(n)}${unit}`);
  if (track === "reps") return [set.weightKg ? `+${formatKg(set.weightKg)}` : "", num(set.reps)];
  if (track === "time") return ["", num(set.seconds, " s")];
  if (track === "distance") {
    const meters = num(set.meters, " m");
    return ["", set.seconds == null ? meters : `${meters} in ${num(set.seconds, " s")}`];
  }
  return [set.weightKg == null ? "" : formatKg(set.weightKg), num(set.reps)];
}

/** Sets in one line, a run of equal loads written once: "80 × 8, 8, 7", "80 × 8 · 85 × 6". */
function formatSets(track, sets) {
  const runs = [];
  for (const set of sets) {
    const [load, value] = describeSet(track, set);
    if (runs.at(-1)?.load === load) runs.at(-1).values.push(value);
    else runs.push({ load, values: [value] });
  }
  return runs.map(({ load, values }) => (load ? `${load} × ${values.join(", ")}` : values.join(", "))).join(" · ");
}

/**
 * Typed text as a field's value: "82,5", "82.5" and "82," all read. Empty, negative or unreadable
 * text is null, and so is a fraction in a whole-number field.
 */
function readAmount(text, whole) {
  const value = parseDecimal(text);
  return value === null || value < 0 || (whole && !Number.isInteger(value)) ? null : value;
}

/** One tap on a − or + button: from empty, + gives one step and − nothing; never below zero. */
function stepped(value, delta) {
  if (value == null) return delta > 0 ? delta : null;
  return Math.max(0, Math.round((value + delta) * 100) / 100);
}

/** Each set's label: "W" and "Opwarmset" for a warm-up, else its number among the work sets. */
function setLabels(sets) {
  let n = 0;
  return sets.map((set) => {
    if (set.warmup) return { short: "W", name: "Opwarmset" };
    n += 1;
    return { short: String(n), name: `Set ${n}` };
  });
}

/** A timestamp's Amsterdam clock time: "07:45". */
function clockTime(time, iso) {
  const hhmm = time.localHHmm(iso);
  return `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
}

/** A small label above a value, as the bar shows its clocks. */
function stack(label, value) {
  return el("span", { class: "workout-stack" }, el("span", { class: "workout-bar-label", "aria-hidden": "true", text: label }), value);
}

/**
 * Per exercise of the workout, the done work sets of its most recent earlier session that has
 * any, so a session where the exercise was skipped is passed over: what "Vorige keer" shows.
 * @returns {Promise<Map<string, {track: string, sets: object[]}>>} by exerciseId
 */
async function loadLastTimes(ctx, workout) {
  const startedMs = ctx.time.instant(workout.startedAt);
  const ids = [...new Set(workout.exercises.map((exercise) => exercise.exerciseId))];
  const found = await Promise.all(
    ids.map(async (exerciseId) => {
      const sessions = await ctx.db.sessionsOf(exerciseId, { excludeWorkoutId: workout.id });
      const last = sessions.find(
        (session) =>
          ctx.time.instant(session.workout.startedAt) < startedMs && session.exercise.sets.some(isDoneWorkSet),
      );
      return last && [exerciseId, { track: last.exercise.track, sets: last.exercise.sets.filter(isDoneWorkSet) }];
    }),
  );
  return new Map(found.filter(Boolean));
}

export function mount(root, ctx, { id }) {
  const screen = el("section", { class: "screen workout-screen" });
  root.replaceChildren(screen);
  const life = { alive: true, cleanups: [], sheet: null, undo: null };
  load(screen, ctx, id, life);
  return {
    unmount() {
      life.alive = false;
      life.sheet?.close();
      life.undo?.close();
      for (const cleanup of life.cleanups) cleanup();
      screen.remove();
    },
  };
}

async function load(screen, ctx, id, life) {
  try {
    await writes;
    const workout = await ctx.db.getWorkout(id);
    if (!life.alive) return;
    if (!workout || workout.deleted) {
      showMessage(screen, ctx, "Deze workout is er niet meer.");
      return;
    }
    const [lastTimes, restSec] = await Promise.all([loadLastTimes(ctx, workout), ctx.db.getMeta("defaultRestSec")]);
    if (!life.alive) return;
    show(screen, ctx, workout, { lastTimes, restSec: Number(restSec) > 0 ? Number(restSec) : FALLBACK_REST_SEC }, life);
  } catch (error) {
    if (life.alive) showMessage(screen, ctx, "Laden lukte niet. Probeer het zo nog eens.");
    reportError(error);
  }
}

function showMessage(screen, ctx, message) {
  screen.replaceChildren(
    el("p", { class: "empty", text: message }),
    el("button", { class: "btn btn-primary btn-block", type: "button", text: "Naar Vandaag", on: { click: () => ctx.nav.go("today") } }),
  );
}

function show(screen, ctx, workout, { lastTimes, restSec }, life) {
  const inProgress = workout.endedAt === null;
  const startedMs = ctx.time.instant(workout.startedAt);
  const list = el("div", { class: "workout-list" });
  const bar = inProgress ? restBar() : null;
  let finishing = false;

  const title = el("input", {
    class: "workout-title",
    type: "text",
    value: workout.title,
    placeholder: "Workout",
    autocomplete: "off",
    enterkeyhint: "done",
    "aria-label": "Titel",
    on: {
      input: () => {
        workout.title = title.value.trim();
        save();
      },
      // A blur only tidies the field and never saves: the shell moves focus away when it leaves.
      change: () => {
        title.value = workout.title;
      },
      keydown: blurOnEnter,
    },
  });

  screen.replaceChildren(
    ...(bar ? bar.nodes : []),
    el(
      "div",
      { class: "workout-head" },
      el("h1", { class: "screen-title" }, title),
      inProgress
        ? null
        : el("p", { class: "workout-when", text: `${ctx.time.formatDateNl(workout.date)} · ${clockTime(ctx.time, workout.startedAt)}` }),
    ),
    list,
    el(
      "div",
      { class: "workout-actions" },
      el("button", {
        class: "btn btn-secondary btn-block",
        type: "button",
        text: "Oefening toevoegen",
        on: { click: () => leave(() => ctx.nav.go("add-exercise", { workoutId: workout.id })) },
      }),
      inProgress
        ? el("button", { class: "btn btn-primary btn-block", type: "button", text: "Workout afronden", on: { click: openFinish } })
        : el("button", { class: "btn btn-primary btn-block", type: "button", text: "Klaar", on: { click: closeEdit } }),
    ),
  );
  render();

  if (inProgress) {
    const interval = setInterval(() => bar.update(), TICK_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") bar.update();
    };
    document.addEventListener("visibilitychange", onVisible);
    screen.addEventListener("click", ctx.timer.unlockSound, { capture: true });
    life.cleanups.push(
      () => clearInterval(interval),
      () => document.removeEventListener("visibilitychange", onVisible),
      ctx.timer.keepScreenOn(),
    );
  }

  /**
   * Saves at once, on every change. A change after unmount (a field's blur as it is removed) is
   * dropped: the shell may have finished this workout meanwhile, and this copy would undo that.
   */
  function save() {
    if (!life.alive) return;
    write(ctx.db, workout).catch((error) => {
      toast("Opslaan lukte niet — wat je invulde staat nog op het scherm");
      reportError(error);
    });
  }

  /** A change to the sets: saved, then the cards and the bar drawn again. */
  function commit() {
    save();
    render();
  }

  /** Goes to another screen once every change has landed, so that screen reads them. */
  async function leave(navigate) {
    await writes;
    if (life.alive) navigate();
  }

  /** "Klaar" in a finished workout: the correction goes up to GitHub now, not at the next start. */
  function closeEdit() {
    leave(() => {
      ctx.sync.request("edited");
      ctx.nav.back();
    });
  }

  function render() {
    // A redraw replaces the controls; the one that had focus gets it back (keyboard, VoiceOver).
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
    list.replaceChildren(
      ...(workout.exercises.length
        ? workout.exercises.map(exerciseCard)
        : [el("p", { class: "empty", text: "Nog geen oefeningen. Voeg je eerste oefening toe." })]),
    );
    if (focused) [...list.querySelectorAll("[data-key]")].find((node) => node.dataset.key === focused)?.focus();
    bar?.update();
  }

  function exerciseCard(exercise, index) {
    const fields = FIELDS[exercise.track] ?? FIELDS.weight_reps;
    const last = lastTimes.get(exercise.exerciseId);
    const labels = setLabels(exercise.sets);
    const next = exercise.sets.findIndex((set) => !set.done);
    const rows = exercise.sets.flatMap((set, i) => {
      const key = `${index}.${i}`;
      const row = setRow(exercise, set, labels[i], fields, key);
      return i === next ? [row, stepRow(set, fields, key)] : [row];
    });
    return el(
      "section",
      { class: "card workout-exercise" },
      el("h2", { class: "workout-exercise-name", text: ctx.library.get(exercise.exerciseId)?.name ?? exercise.name }),
      exercise.notes ? el("p", { class: "workout-note", text: exercise.notes }) : null,
      last
        ? el(
            "button",
            {
              class: "workout-last",
              type: "button",
              text: `Vorige keer: ${formatSets(last.track, last.sets)}`,
              on: { click: () => leave(() => ctx.nav.go("progress", { exerciseId: exercise.exerciseId })) },
            },
            el("span", { "aria-hidden": "true", text: " ›" }),
          )
        : null,
      el(
        "div",
        { class: ["workout-sets", fields.length === 1 && "is-single"] },
        rows.length
          ? el(
              "div",
              { class: "workout-set-head", "aria-hidden": "true" },
              el("span", { text: "set" }),
              fields.map((field) => el("span", { text: field.label })),
              el("span"),
            )
          : null,
        rows,
      ),
      el("button", {
        class: "btn btn-secondary btn-block",
        type: "button",
        text: "+ Set",
        dataset: { key: `${index}.add` },
        on: { click: () => addSet(exercise) },
      }),
    );
  }

  function setRow(exercise, set, { short, name }, fields, key) {
    return el(
      "div",
      { class: ["workout-set", set.done && "is-done", set.warmup && "is-warmup"] },
      el("button", {
        class: "icon-btn workout-set-nr",
        type: "button",
        text: short,
        "aria-label": `${name}: opties`,
        dataset: { key: `${key}.menu` },
        on: { click: () => openSetMenu(exercise, set, name) },
      }),
      fields.map((field) => amountInput(set, field, `${field.name}, ${name.toLowerCase()}`, `${key}.${field.key}`)),
      el("button", {
        class: "icon-btn workout-done",
        type: "button",
        text: "✓",
        "aria-label": `${name} afvinken`,
        "aria-pressed": set.done,
        dataset: { key: `${key}.done` },
        on: { click: () => toggleDone(set) },
      }),
    );
  }

  function amountInput(set, field, label, key) {
    return el("input", {
      class: "input num workout-input",
      type: "text",
      inputmode: field.inputmode,
      autocomplete: "off",
      enterkeyhint: "done",
      value: formatKg(set[field.key]),
      "aria-label": label,
      dataset: { key },
      on: {
        focus: (event) => event.target.select(),
        input: (event) => {
          set[field.key] = readAmount(event.target.value, field.whole);
          save();
        },
        change: (event) => {
          event.target.value = formatKg(set[field.key]);
        },
        keydown: blurOnEnter,
      },
    });
  }

  /** The − and + buttons under the first set still to do. */
  function stepRow(set, fields, key) {
    return el(
      "div",
      { class: "workout-steps" },
      fields.map((field) =>
        el("div", { class: "workout-step-pair" }, stepButton(set, field, -1, key), stepButton(set, field, 1, key)),
      ),
    );
  }

  function stepButton(set, field, sign, key) {
    const up = sign > 0;
    return el("button", {
      class: "btn btn-secondary workout-step",
      type: "button",
      text: `${up ? "+" : "−"}${formatKg(field.step)}`,
      "aria-label": `${field.stepName} ${up ? "meer" : "minder"}`,
      dataset: { key: `${key}.${field.key}.${up ? "up" : "down"}` },
      on: {
        click: () => {
          set[field.key] = stepped(set[field.key], sign * field.step);
          commit();
        },
      },
    });
  }

  function toggleDone(set) {
    set.done = !set.done;
    // A tick after the fact, in a finished workout, has no known time.
    set.at = set.done && inProgress ? ctx.time.nowIso() : null;
    commit();
  }

  function addSet(exercise) {
    exercise.sets.push(ctx.records.newSet(exercise.sets.at(-1)));
    commit();
  }

  function openSetMenu(exercise, set, name) {
    const choose = (action) => () => {
      life.sheet.close();
      action();
    };
    life.sheet = sheet(
      el(
        "div",
        { class: "workout-menu" },
        el("button", {
          class: "btn btn-secondary btn-block",
          type: "button",
          text: set.warmup ? "Markeer als werkset" : "Markeer als opwarmset",
          on: {
            click: choose(() => {
              set.warmup = !set.warmup;
              commit();
            }),
          },
        }),
        el("button", {
          class: "btn btn-danger btn-block",
          type: "button",
          // An exercise never stays without sets: its last set takes the exercise with it.
          text: exercise.sets.length === 1 ? "Oefening verwijderen" : "Set verwijderen",
          on: { click: choose(() => removeSet(exercise, set)) },
        }),
      ),
      { title: name },
    );
  }

  function removeSet(exercise, set) {
    const setIndex = exercise.sets.indexOf(set);
    exercise.sets.splice(setIndex, 1);
    const exerciseIndex = exercise.sets.length ? -1 : workout.exercises.indexOf(exercise);
    if (exerciseIndex >= 0) workout.exercises.splice(exerciseIndex, 1);
    commit();
    life.undo = toast(exerciseIndex >= 0 ? "Oefening verwijderd" : "Set verwijderd", {
      ms: UNDO_MS,
      action: "Ongedaan maken",
      onAction: () => {
        if (exerciseIndex >= 0) workout.exercises.splice(exerciseIndex, 0, exercise);
        exercise.sets.splice(setIndex, 0, set);
        commit();
      },
    });
  }

  function openFinish() {
    const week = Object.values(ctx.volume.compute([workout], { getExercise: ctx.library.get, rules: ctx.rules }))[0];
    const label = (muscle) => ctx.library.muscles.muscles[muscle] ?? muscle;
    const muscles = Object.entries(week?.muscles ?? {}).sort(
      ([a, x], [b, y]) => y - x || label(a).localeCompare(label(b), "nl"),
    );
    const unknown = week?.[ctx.rules.unknownBucket] ?? 0;
    const done = workout.exercises.reduce((n, exercise) => n + exercise.sets.filter((set) => set.done).length, 0);
    life.sheet = sheet(
      el(
        "div",
        { class: "workout-summary" },
        el("p", { class: "workout-summary-total", text: `${ctx.time.formatDuration(Date.now() - startedMs)} · ${countSets(done)}` }),
        done ? null : el("p", { class: "workout-note", text: "Nog geen sets afgevinkt." }),
        muscles.length
          ? el(
              "ul",
              { class: "list" },
              muscles.map(([muscle, value]) =>
                el(
                  "li",
                  { class: "list-item workout-summary-row" },
                  el("span", { text: label(muscle) }),
                  el("span", { class: "num", text: formatKg(value) }),
                ),
              ),
            )
          : null,
        unknown ? el("p", { class: "workout-note", text: `Nog in te delen: ${countSets(unknown)}` }) : null,
        el(
          "div",
          { class: "sheet-actions workout-summary-actions" },
          el("button", { class: "btn btn-primary btn-block", type: "button", text: "Afronden", on: { click: finish } }),
          el("button", { class: "btn btn-ghost btn-block", type: "button", text: "Nog niet", on: { click: () => life.sheet.close() } }),
        ),
      ),
      { title: "Workout afronden" },
    );
  }

  async function finish() {
    if (finishing) return;
    finishing = true;
    workout.endedAt = ctx.time.nowIso();
    try {
      await write(ctx.db, workout);
      await ctx.db.setActiveWorkoutId(null);
    } catch (error) {
      workout.endedAt = null;
      finishing = false;
      toast("Afronden lukte niet. Probeer het nog eens.");
      reportError(error);
      return;
    }
    ctx.sync.request("finished");
    if (life.alive) ctx.nav.go("today");
  }

  /**
   * The last ticked set: the rest timer counts from it. `at` has whole seconds, so ticks in one
   * second go to the later set in the list, and the key names the exercise, so its own rest applies.
   */
  function lastTick() {
    let last = null;
    for (const exercise of workout.exercises) {
      for (const set of exercise.sets) {
        if (!set.done || !set.at) continue;
        const atMs = ctx.time.instant(set.at);
        if (last === null || atMs >= last.atMs) last = { atMs, exercise };
      }
    }
    if (last === null) return null;
    const seconds = last.exercise.restSec > 0 ? last.exercise.restSec : restSec;
    return { key: `${workout.id}@${last.atMs}:${last.exercise.exerciseId}`, atMs: last.atMs, seconds };
  }

  /** The bar at the top: the elapsed time, and after a tick the rest countdown, then "Rust klaar". */
  function restBar() {
    const elapsed = el("span", { class: "workout-clock", role: "timer", "aria-label": "Duur" });
    const slot = el("div", { class: "workout-rest" });
    const node = el("div", { class: "workout-bar" }, stack("Duur", elapsed), slot);
    const flash = el("div", {
      class: "workout-flash",
      "aria-hidden": "true",
      on: { animationend: () => flash.classList.remove("is-on") },
    });
    let shown = null; // "idle", "running" or "ended": what the slot holds
    let countdown = null;

    function update(now = Date.now()) {
      elapsed.textContent = ctx.timer.formatClock(now - startedMs);
      const rest = ctx.timer.rest(lastTick(), now);
      const state = rest === null ? "idle" : rest.running ? "running" : "ended";
      if (state !== shown) {
        shown = state;
        node.classList.toggle("is-ended", state === "ended");
        slot.replaceChildren(...controls(state));
      }
      if (rest?.running) countdown.textContent = ctx.timer.formatClock(Math.ceil(rest.remainingMs / 1000) * 1000);
      if (rest?.cue) {
        flash.classList.add("is-on");
        ctx.timer.beep();
      }
    }

    function controls(state) {
      if (state === "running") {
        countdown = el("span", { class: "workout-countdown", role: "timer", "aria-label": "Rust" });
        return [
          stack("Rust", countdown),
          restButton("−15", "15 seconden korter", () => ctx.timer.adjustRest(-15)),
          restButton("+15", "15 seconden langer", () => ctx.timer.adjustRest(15)),
          restButton("Overslaan", null, () => ctx.timer.skipRest()),
        ];
      }
      if (state === "ended") return [restButton("Rust klaar", null, () => ctx.timer.skipRest(), "workout-rest-done")];
      return [];
    }

    function restButton(text, label, action, className = "btn btn-secondary workout-rest-btn") {
      return el("button", {
        class: className,
        type: "button",
        text,
        "aria-label": label,
        on: {
          click: () => {
            action();
            update();
          },
        },
      });
    }

    return { nodes: [node, flash], update };
  }
}
