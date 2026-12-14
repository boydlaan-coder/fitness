/**
 * Volume: the counted sets per muscle (docs/volume.md) for this week and the 7 before, one week at
 * a time, as numbers and bars only, never a target. A tap on a muscle lists the exercises that
 * fed it; "Nog in te delen" lists the ones still waiting for their muscles.
 */
import { el, formatKg, sheet } from "./common.js";

const WEEKS = 8;

/** This week and the 7 before, newest first: each week's key with its Monday and Sunday. */
function recentWeeks(today, time) {
  const monday = time.weekStart(today);
  return Array.from({ length: WEEKS }, (_, i) => {
    const start = time.addDays(monday, -7 * i);
    return { key: time.weekKey(start), start, end: time.addDays(start, 6) };
  });
}

/** One week's muscles with their Dutch labels, the most trained first. */
function muscleRows(muscles, labels) {
  return Object.entries(muscles)
    .map(([key, value]) => ({ key, label: labels[key] ?? key, value }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label, "nl"));
}

/** The highest muscle count over the shown weeks: a full bar, so bars compare across weeks. */
function barScale(byWeek, weeks) {
  return Math.max(1, ...weeks.flatMap(({ key }) => Object.values(byWeek[key]?.muscles ?? {})));
}

function weekTitle(offset) {
  if (offset === 0) return "Deze week";
  if (offset === 1) return "Vorige week";
  return `${offset} weken geleden`;
}

function setsLabel(n) {
  return `${n} ${n === 1 ? "set" : "sets"}`;
}

export function mount(root, ctx) {
  const { rules, time } = ctx;
  const unknownKey = rules.unknownBucket;
  const labels = ctx.library.muscles.muscles;
  const deps = { getExercise: (id) => ctx.library.get(id), rules };
  const weeks = recentWeeks(time.localDate(time.nowIso()), time);
  let live = true;
  let workouts = [];
  let byWeek = {};
  let scale = 1;
  let offset = 0; // weeks back from this one
  let openSheet = null;

  const body = el("div");
  const screen = el("section", { class: "screen" }, el("h1", { class: "screen-title", text: "Volume" }), body);
  root.replaceChildren(screen);

  const earlier = el("button", {
    class: "icon-btn volume-step",
    type: "button",
    "aria-label": "Eerdere week",
    text: "‹",
    on: { click: () => show(offset + 1) },
  });
  const later = el("button", {
    class: "icon-btn volume-step",
    type: "button",
    "aria-label": "Latere week",
    text: "›",
    on: { click: () => show(offset - 1) },
  });
  const weekName = el("p", { class: "volume-week-name" });
  const weekRange = el("p", { class: "volume-week-range" });
  const week = el("div");

  function showContributors(weekKey, muscle, title) {
    const rows = ctx.volume.contributors(workouts, weekKey, muscle, deps);
    openSheet = sheet(
      el(
        "div",
        { class: "volume-sheet" },
        el(
          "ul",
          { class: "list" },
          ...rows.map((row) =>
            el(
              "li",
              { class: "list-item volume-contributor" },
              el("span", { class: "volume-contributor-name", text: row.name }),
              el("span", { class: "volume-contributor-value", text: formatKg(row.value) }),
            ),
          ),
        ),
        ...(muscle === unknownKey
          ? [el("p", { class: "volume-note", text: "Claude deelt deze oefeningen in. Daarna tellen ze mee bij hun spieren." })]
          : []),
      ),
      { title },
    );
  }

  function muscleRow(weekKey, row) {
    const fill = el("span", { class: "volume-bar-fill", style: { width: `${(row.value / scale) * 100}%` } });
    return el(
      "li",
      {},
      el(
        "button",
        {
          class: "volume-row",
          type: "button",
          on: { click: () => showContributors(weekKey, row.key, row.label) },
        },
        el("span", { class: "volume-row-label", text: row.label }),
        el("span", { class: "volume-bar", "aria-hidden": "true" }, fill),
        el("span", { class: "volume-row-value", text: formatKg(row.value) }),
      ),
    );
  }

  function show(next) {
    offset = next;
    const { key, start, end } = weeks[offset];
    const total = byWeek[key] ?? { muscles: {}, [unknownKey]: 0, sets: 0 }; // a missing week is zero
    const rows = muscleRows(total.muscles, labels);
    earlier.disabled = offset === WEEKS - 1;
    later.disabled = offset === 0;
    weekName.textContent = weekTitle(offset);
    weekRange.textContent = `${time.formatDateNl(start)} – ${time.formatDateNl(end)} · ${setsLabel(total.sets)}`;
    week.replaceChildren(
      ...(rows.length ? [el("ul", { class: "volume-rows" }, ...rows.map((row) => muscleRow(key, row)))] : []),
      ...(total[unknownKey] > 0
        ? [
            el("button", {
              class: "btn btn-ghost btn-block volume-unknown",
              type: "button",
              text: `Nog in te delen: ${setsLabel(total[unknownKey])}`,
              on: { click: () => showContributors(key, unknownKey, "Nog in te delen") },
            }),
          ]
        : []),
      ...(total.sets === 0
        ? [el("p", { class: "empty", text: offset === 0 ? "Nog geen sets deze week." : "Geen sets in deze week." })]
        : []),
    );
  }

  async function load() {
    workouts = await ctx.db.listWorkouts();
    if (!live) return;
    byWeek = ctx.volume.compute(workouts, deps);
    scale = barScale(byWeek, weeks);
    body.replaceChildren(
      el(
        "div",
        { class: "volume-weeknav" },
        earlier,
        el("div", { class: "volume-week-label", "aria-live": "polite" }, weekName, weekRange),
        later,
      ),
      week,
      el("p", {
        class: "volume-note",
        text: "Een werkset telt 1 voor de spier die het werk doet en 0,5 voor een spier die meehelpt.",
      }),
    );
    show(0);
  }

  load().catch((err) => {
    if (live) body.replaceChildren(el("p", { class: "empty", text: "Laden lukte niet. Probeer het zo nog eens." }));
    reportError(err);
  });

  return {
    unmount() {
      live = false;
      openSheet?.close();
      screen.remove();
    },
  };
}
