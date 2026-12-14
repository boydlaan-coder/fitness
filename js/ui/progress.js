/**
 * Voortgang: one exercise over its last 12 sessions. Per session the best done work set and, for
 * weight × reps, its estimated 1RM (Epley: weight × (1 + reps / 30)), plus a small line drawn from
 * zero, so an ordinary week-to-week wobble stays small.
 */
import { el, formatKg } from "./common.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const CHART = { width: 320, height: 120, pad: 12 };

/** Per track (C2): which sets can be compared, their score, and the chart's caption. */
const MEASURES = {
  weight_reps: {
    caption: "Geschatte 1RM per sessie",
    has: (set) => set.weightKg != null && set.reps != null,
    score: (set) => set.weightKg * (1 + set.reps / 30),
  },
  reps: {
    caption: "Meeste herhalingen per sessie",
    has: (set) => set.reps != null,
    score: (set) => set.reps,
  },
  time: {
    caption: "Langste tijd per sessie",
    has: (set) => set.seconds != null,
    score: (set) => set.seconds,
  },
  distance: {
    caption: "Langste afstand per sessie",
    has: (set) => set.meters != null,
    score: (set) => set.meters,
  },
};

/** The done work set that scores highest (the first on a tie), with its score; null if none. */
function bestSet(sets, measure) {
  let best = null;
  for (const set of sets) {
    if (!set.done || set.warmup || !measure.has(set)) continue;
    const score = measure.score(set);
    if (!best || score > best.score) best = { set, score };
  }
  return best;
}

/**
 * Where the scores sit in the chart, oldest first: spread evenly from left to right (a single one
 * in the middle), the height measured from zero up to the highest score.
 */
function chartPoints(scores, { width, height, pad }) {
  const top = Math.max(...scores) || 1;
  const step = scores.length > 1 ? (width - 2 * pad) / (scores.length - 1) : 0;
  return scores.map((score, i) => ({
    x: scores.length > 1 ? pad + i * step : width / 2,
    y: height - pad - (score / top) * (height - 2 * pad),
  }));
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

function svg(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  return node;
}

function lineChart(scores, label) {
  const { width, height, pad } = CHART;
  const points = chartPoints(scores, CHART).map(({ x, y }) => [x, y].map((n) => Math.round(n * 10) / 10));
  const chart = svg("svg", {
    class: "progress-chart",
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": label,
  });
  chart.append(
    svg("line", { class: "progress-axis", x1: pad, y1: height - pad, x2: width - pad, y2: height - pad }),
    svg("polyline", { class: "progress-line", points: points.map((p) => p.join(",")).join(" ") }),
    ...points.map(([cx, cy]) => svg("circle", { class: "progress-dot", cx, cy, r: 4 })),
  );
  return chart;
}

export function mount(root, ctx, params) {
  const { time } = ctx;
  let live = true;
  const body = el("div");
  const screen = el(
    "section",
    { class: "screen" },
    el(
      "button",
      { class: "btn btn-ghost progress-back", type: "button", on: { click: () => ctx.nav.back() } },
      el("span", { "aria-hidden": "true", text: "‹" }),
      "Terug",
    ),
    body,
  );
  root.replaceChildren(screen);

  function sessionRow(track, { workout, best }) {
    return el(
      "li",
      { class: "list-item progress-session" },
      el("span", { class: "progress-session-date", text: time.formatDateNl(workout.date) }),
      el("span", { class: "progress-session-set", text: setText(track, best.set) }),
      ...(track === "weight_reps"
        ? [el("span", { class: "progress-session-1rm", text: `1RM ≈ ${formatKg(Math.round(best.score * 10) / 10)} kg` })]
        : []),
    );
  }

  async function load() {
    const sessions = await ctx.db.sessionsOf(params.exerciseId, { limit: 12 });
    if (!live) return;
    const name = ctx.library.get(params.exerciseId)?.name ?? sessions[0]?.exercise.name ?? "Oefening";
    const track = sessions[0]?.exercise.track ?? "weight_reps";
    const measure = MEASURES[track] ?? MEASURES.weight_reps;
    const rows = sessions
      .map(({ workout, exercise }) => ({ workout, best: bestSet(exercise.sets, measure) }))
      .filter((row) => row.best);
    body.replaceChildren(
      el("h1", { class: "screen-title", text: name }),
      ...(rows.length
        ? [
            lineChart(
              rows.map((row) => row.best.score).reverse(),
              `${measure.caption}, de laatste ${rows.length === 1 ? "sessie" : `${rows.length} sessies`}`,
            ),
            el("p", { class: "progress-caption", text: measure.caption }),
            el("h2", { class: "section-title", text: "Beste set per sessie" }),
            el("ol", { class: "list" }, ...rows.map((row) => sessionRow(track, row))),
          ]
        : [el("p", { class: "empty", text: "Nog geen sets gedaan met deze oefening." })]),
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
