/**
 * Add exercise (route `add-exercise`, params `{ workoutId }`): find an exercise, recent ones
 * first, and add it to the workout. A name the library does not know becomes a custom exercise
 * (C4) through one sheet whose muscle chips start from the library's suggestion, so a new machine
 * costs at most one tap.
 */
import { clear, el, sheet, toast } from "./common.js";
import { normalize } from "../library.js";

const NEXT_STATE = { off: "primary", primary: "secondary", secondary: "off" };
const SPOKEN_STATE = { off: "uit", primary: "primair", secondary: "secundair" };
const TRACKS = { weight_reps: "Kg × reps", reps: "Reps", time: "Tijd", distance: "Afstand" };
const UNCLASSIFIED = { primary: [], secondary: [], classifiedBy: null }; // never mutated

/** A name as typed, without spaces around it or doubled inside it. */
function tidy(text) {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * The muscle chips: the quick-pick groups, then the 17 muscles in Dutch alphabetical order. A
 * `preset` chip shows the suggestion: every group does, a muscle chip only when no group covers
 * its muscle.
 */
function muscleChips({ muscles, groups }) {
  const grouped = new Set(groups.flatMap((group) => group.primary));
  const byLabel = Object.entries(muscles).sort(([, a], [, b]) => a.localeCompare(b, "nl"));
  return [
    ...groups.map((group) => ({
      id: `group-${group.id}`,
      label: group.label,
      muscles: group.primary,
      group: true,
      preset: true,
    })),
    ...byLabel.map(([muscle, label]) => ({
      id: muscle,
      label,
      muscles: [muscle],
      group: false,
      preset: !grouped.has(muscle),
    })),
  ];
}

/**
 * The chip states that show a suggestion: a preset chip is primary when one of its muscles is a
 * suggested primary, else secondary when one is a suggested secondary; every other chip is off.
 */
function suggestedStates(chips, { primary, secondary }) {
  const stateOf = ({ preset, muscles }) => {
    if (!preset) return "off";
    if (muscles.some((muscle) => primary.includes(muscle))) return "primary";
    if (muscles.some((muscle) => secondary.includes(muscle))) return "secondary";
    return "off";
  };
  return new Map(chips.map((chip) => [chip.id, stateOf(chip)]));
}

function sameStates(a, b) {
  return [...a].every(([id, state]) => b.get(id) === state);
}

/**
 * What a save records (C4). Chips that still show the suggestion keep it exactly
 * ("app-suggestion"); changed chips are Boyd's own pick ("boyd"): each chip adds all its muscles,
 * and a muscle in both lists stays primary. Without a primary muscle the exercise is unclassified.
 */
function classification(chips, states, suggested, suggestion) {
  if (sameStates(states, suggested)) {
    if (suggestion.primary.length === 0) return UNCLASSIFIED;
    return { primary: suggestion.primary, secondary: suggestion.secondary, classifiedBy: "app-suggestion" };
  }
  const musclesIn = (state) =>
    new Set(chips.filter((chip) => states.get(chip.id) === state).flatMap((chip) => chip.muscles));
  const primary = musclesIn("primary");
  if (primary.size === 0) return UNCLASSIFIED;
  const secondary = [...musclesIn("secondary")].filter((muscle) => !primary.has(muscle));
  return { primary: [...primary], secondary, classifiedBy: "boyd" };
}

/**
 * The new-exercise sheet: the name, the muscle chips (set from the suggestion, which follows the
 * name until Boyd changes a chip), what a set records, and the two ways to save. onSave gets the
 * fields for records.newCustomExercise.
 */
function exerciseForm(typed, library, onSave) {
  const chips = muscleChips(library.muscles);
  let suggestion;
  let suggested;
  let states;
  let track;

  const nameInput = el("input", {
    class: "input",
    value: typed,
    autocomplete: "off",
    autocorrect: "off", // brand names such as "Technogym" stay as typed
    on: {
      input: () => {
        if (sameStates(states, suggested)) suggest();
      },
    },
  });
  const chipButtons = new Map(
    chips.map((chip) => [
      chip.id,
      el("button", { type: "button", class: "chip", on: { click: () => cycle(chip) } }, chip.label),
    ]),
  );
  const buttonFor = (chip) => chipButtons.get(chip.id);
  const fullList = el(
    "div",
    { class: "add-all" },
    el("span", { class: "field-label", text: "Alle spieren" }),
    el(
      "div",
      { class: "chips", role: "group", "aria-label": "Alle spieren" },
      ...chips.filter((chip) => !chip.group).map(buttonFor),
    ),
  );
  const moreButton = el("button", {
    type: "button",
    class: "chip",
    on: { click: () => showFullList(fullList.hidden) },
  });
  const trackButtons = new Map(
    Object.entries(TRACKS).map(([value, label]) => [
      value,
      el("button", { type: "button", class: "chip", on: { click: () => setTrack(value) } }, label),
    ]),
  );

  function paint(chip) {
    const button = buttonFor(chip);
    const state = states.get(chip.id);
    button.classList.toggle("is-primary", state === "primary");
    button.classList.toggle("is-secondary", state === "secondary");
    button.setAttribute("aria-label", `${chip.label}: ${SPOKEN_STATE[state]}`);
  }

  function cycle(chip) {
    states.set(chip.id, NEXT_STATE[states.get(chip.id)]);
    paint(chip);
  }

  function showFullList(open) {
    fullList.hidden = !open;
    moreButton.textContent = open ? "Minder" : "Meer…";
    moreButton.setAttribute("aria-expanded", String(open));
  }

  function suggest() {
    suggestion = library.suggestMuscles(nameInput.value);
    suggested = suggestedStates(chips, suggestion);
    states = new Map(suggested);
    chips.forEach(paint);
    // A suggested muscle that no group covers shows only in the full list.
    if (chips.some((chip) => !chip.group && states.get(chip.id) !== "off")) showFullList(true);
  }

  function setTrack(value) {
    track = value;
    for (const [key, button] of trackButtons) {
      button.classList.toggle("is-primary", key === value);
      button.setAttribute("aria-pressed", String(key === value));
    }
  }

  function save(muscles) {
    const name = tidy(nameInput.value);
    if (!name) {
      toast("Geef de oefening een naam");
      nameInput.focus();
      return;
    }
    onSave({ name, track, ...muscles });
  }

  showFullList(false);
  suggest();
  setTrack("weight_reps");

  return el(
    "div",
    {},
    el("label", { class: "field" }, el("span", { class: "field-label", text: "Naam" }), nameInput),
    el(
      "div",
      { class: "field" },
      el("span", { class: "field-label", text: "Spieren" }),
      el("p", { class: "muted add-hint", text: "Tik: primair → secundair → uit" }),
      el(
        "div",
        { class: "chips", role: "group", "aria-label": "Spieren" },
        ...chips.filter((chip) => chip.group).map(buttonFor),
        moreButton,
      ),
      fullList,
    ),
    el(
      "div",
      { class: "field" },
      el("span", { class: "field-label", text: "Wat leg je vast?" }),
      el("div", { class: "chips", role: "group", "aria-label": "Wat leg je vast?" }, ...trackButtons.values()),
    ),
    el(
      "div",
      { class: "add-actions" },
      el(
        "button",
        { type: "button", class: "btn btn-ghost btn-block add-unknown", on: { click: () => save(UNCLASSIFIED) } },
        "Weet ik niet — Claude deelt hem in",
      ),
      el(
        "button",
        {
          type: "button",
          class: "btn btn-primary btn-block",
          on: { click: () => save(classification(chips, states, suggested, suggestion)) },
        },
        "Opslaan",
      ),
    ),
  );
}

export function mount(root, ctx, { workoutId }) {
  const { db, library, records, nav } = ctx;
  let recentIds = [];
  let busy = false;
  let openSheet = null;

  const search = el("input", {
    class: "input add-search",
    type: "search",
    placeholder: "Zoek een oefening",
    "aria-label": "Zoek een oefening",
    autocomplete: "off",
    autocorrect: "off", // the typed text may become a new exercise's name: brand names stay as typed
    enterkeyhint: "search",
    on: {
      input: render,
      keydown: (event) => {
        if (event.key === "Enter") search.blur(); // the keyboard's search key uncovers the results
      },
    },
  });
  const results = el("div");

  function render() {
    const query = tidy(search.value);
    clear(results);
    if (!query) {
      const recent = library.search("", { recentIds, limit: recentIds.length });
      if (recent.length) results.append(el("h2", { class: "section-title", text: "Recent" }), list(recent));
      return;
    }
    const rows = library.search(query, { recentIds });
    const wanted = normalize(query);
    if (!rows.some((row) => [row.name, ...row.nl].some((text) => normalize(text) === wanted))) {
      results.append(
        el(
          "button",
          { type: "button", class: "btn btn-secondary btn-block add-new", on: { click: () => openNew(query) } },
          `Nieuwe oefening: '${query}'`,
        ),
      );
    }
    if (rows.length) results.append(list(rows));
  }

  function list(rows) {
    return el("ul", { class: "list" }, ...rows.map(resultItem));
  }

  /**
   * A result: its name and, under it, its first alias that is not the name again, mostly the
   * Dutch one (Barbell Curl: "curl met stang", not "barbell curl").
   */
  function resultItem(row) {
    const name = normalize(row.name);
    const alias = row.nl.find((text) => normalize(text) !== name);
    return el(
      "li",
      { class: "list-item add-item" },
      el(
        "button",
        {
          type: "button",
          class: "add-result",
          "aria-label": alias ? `${row.name}, ${alias}` : row.name,
          on: { click: () => act(() => addToWorkout(row.id, row.name)) },
        },
        el("span", { text: row.name }),
        ...(alias ? [el("span", { class: "muted add-alias", text: alias })] : []),
      ),
    );
  }

  function openNew(typed) {
    search.blur(); // the keyboard goes down for the sheet and stays down when it closes
    const form = exerciseForm(typed, library, (fields) => act(() => create(fields)));
    openSheet = sheet(form, { title: "Nieuwe oefening" });
  }

  async function create(fields) {
    const exercise = records.newCustomExercise(fields);
    await db.putCustomExercise(exercise);
    library.addCustom(exercise);
    openSheet.close();
    // The search now finds the exercise by its name, so a failed add below is retried by tapping
    // it, never by creating the exercise twice.
    search.value = exercise.name;
    render();
    await addToWorkout(exercise.id, exercise.name);
  }

  /**
   * Appends the exercise with one set prefilled from the first work set of its last session, then
   * goes back to the workout: back, not forward, so history never stacks and the workout's "Klaar"
   * returns to where Boyd came from.
   */
  async function addToWorkout(exerciseId, name) {
    const [workout, restSec, [last]] = await Promise.all([
      db.getWorkout(workoutId),
      db.getMeta("defaultRestSec"),
      db.sessionsOf(exerciseId, { limit: 1, excludeWorkoutId: workoutId }),
    ]);
    if (!workout) {
      toast("Deze workout is er niet meer");
      nav.go("today");
      return;
    }
    const firstWorkSet = last?.exercise.sets.find((set) => !set.warmup) ?? null;
    const entry = {
      exerciseId,
      name,
      track: library.get(exerciseId)?.track ?? last?.exercise.track ?? "weight_reps",
      restSec, // db.getMeta gives the default, 90, when Boyd never set one
      notes: "",
      sets: [records.newSet(firstWorkSet)],
    };
    await db.putWorkout({ ...workout, exercises: [...workout.exercises, entry] });
    nav.back();
  }

  /** Runs one add at a time: a second tap while one runs does nothing. */
  async function act(task) {
    if (busy) return;
    busy = true;
    try {
      await task();
    } catch (error) {
      failed(error, "Dat lukte niet — probeer het nog eens");
    } finally {
      busy = false;
    }
  }

  function failed(error, message) {
    toast(message);
    reportError(error);
  }

  const screen = el(
    "section",
    { class: "screen" },
    el(
      "button",
      { class: "btn btn-ghost add-back", type: "button", on: { click: () => nav.back() } },
      el("span", { "aria-hidden": "true", text: "‹ " }),
      "Terug",
    ),
    el("h1", { class: "screen-title", text: "Oefening toevoegen" }),
    search,
    results,
  );
  root.replaceChildren(screen);
  search.focus();

  db.listWorkouts({ limit: 10 })
    .then((workouts) => {
      const ids = workouts.flatMap((workout) => workout.exercises.map((exercise) => exercise.exerciseId));
      recentIds = [...new Set(ids)].filter((id) => library.get(id));
      render();
    })
    .catch((error) => failed(error, "Je recente oefeningen laden lukte niet"));

  return {
    unmount() {
      openSheet?.close();
      screen.remove();
    },
  };
}
