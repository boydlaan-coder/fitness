/**
 * Training volume per muscle group per ISO week: the rule in docs/volume.md, driven by the parsed
 * src/data/volume-rules.json. tools/fitness/volume.py implements the same rule, and both reproduce
 * every tests/fixtures/volume/*.json exactly.
 * Pure ES module: runs in the browser and in Node.
 */
import { weekKey } from "./time.js";

/**
 * @typedef {object} VolumeDeps
 * @property {(exerciseId: string) => (object | undefined)} getExercise a library entry (C9) or a
 *   custom exercise (C4) by id; undefined when the id is found nowhere
 * @property {object} rules the parsed src/data/volume-rules.json
 */

/** Whether a set counts on its own merits: done, and not a warm-up (as the rules say). */
function setCounts(set, rules) {
  const done = set.done === true || !rules.countOnlyDone;
  return done && (set.warmup === false || rules.countWarmups);
}

/**
 * What one counted set of an exercise adds per muscle; a muscle listed as both primary and
 * secondary counts once, as primary. Null for an unknown exercise (found nowhere, or unclassified).
 */
function muscleWeights(entry, rules) {
  if (!entry || entry.status === "unclassified") return null;
  const weights = new Map(entry.secondary.map((muscle) => [muscle, rules.secondaryWeight]));
  for (const muscle of entry.primary) weights.set(muscle, rules.primaryWeight);
  return weights;
}

/**
 * Every counted set, with its week, the exercise as logged, its library or custom entry and the
 * weights it adds per muscle (null when unknown).
 */
function* countedSets(workouts, { getExercise, rules }) {
  for (const workout of workouts) {
    if (workout.deleted) continue;
    const week = weekKey(workout.date);
    for (const logged of workout.exercises) {
      const entry = getExercise(logged.exerciseId);
      if (rules.excludeCategories.includes(entry?.category)) continue;
      const weights = muscleWeights(entry, rules);
      for (const set of logged.sets) {
        if (setCounts(set, rules)) yield { week, logged, entry, weights, set };
      }
    }
  }
}

/**
 * The volume per ISO week of each workout's local `date` (docs/volume.md).
 *
 * @param {object[]} workouts C2 workouts; deleted ones may be passed and count nothing
 * @param {VolumeDeps} deps
 * @returns {Object<string, {muscles: Object<string, number>, unknown: number, sets: number,
 *   tonnageKg: number}>} keyed by week key ("2026-W51"), only weeks with at least one counted set:
 *   - `muscles`: per muscle key ("middle back"), the counted sets weighted by the rules'
 *     primaryWeight (1) and secondaryWeight (0.5); only muscles that got something, `{}` when
 *     every counted set was unknown;
 *   - `unknown` (the rules' `unknownBucket`): counted sets of an unclassified or unknown exercise;
 *   - `sets`: every counted set, the unknown ones included;
 *   - `tonnageKg`: Σ weightKg × reps over the counted sets that have both.
 *   Nothing is rounded: screens round for display only.
 */
export function compute(workouts, deps) {
  const unknown = deps.rules.unknownBucket;
  const weeks = {};
  for (const { week, weights, set } of countedSets(workouts, deps)) {
    const total = (weeks[week] ??= { muscles: {}, [unknown]: 0, sets: 0, tonnageKg: 0 });
    total.sets += 1;
    if (set.weightKg != null && set.reps != null) total.tonnageKg += set.weightKg * set.reps;
    if (!weights) {
      total[unknown] += 1;
      continue;
    }
    for (const [muscle, weight] of weights) {
      total.muscles[muscle] = (total.muscles[muscle] ?? 0) + weight;
    }
  }
  return weeks;
}

/**
 * The exercises that fed one muscle in one week: what the volume screen lists when a muscle is
 * tapped. The values of one muscle add up to compute()'s number for it in that week.
 *
 * @param {object[]} workouts as for compute()
 * @param {string} week a week key, "2026-W51"
 * @param {string} muscle a muscle key ("chest", "middle back"), or the rules' `unknownBucket`
 *   ("unknown") for the exercises whose sets went to `unknown`
 * @param {VolumeDeps} deps as for compute()
 * @returns {{exerciseId: string, name: string, value: number}[]} one row per exercise that added
 *   something: `value` is what its counted sets added to `muscle` that week (in compute()'s unit);
 *   `name` is the library or custom exercise's name, else the name as logged. Sorted by value,
 *   highest first, then by name. Empty when nothing fed the muscle that week.
 */
export function contributors(workouts, week, muscle, deps) {
  const perUnknownSet = muscle === deps.rules.unknownBucket ? 1 : 0;
  const rows = new Map();
  for (const { week: setWeek, logged, entry, weights } of countedSets(workouts, deps)) {
    if (setWeek !== week) continue;
    const value = weights ? (weights.get(muscle) ?? 0) : perUnknownSet;
    if (value === 0) continue;
    const row = rows.get(logged.exerciseId) ?? {
      exerciseId: logged.exerciseId,
      name: entry?.name ?? logged.name,
      value: 0,
    };
    row.value += value;
    rows.set(logged.exerciseId, row);
  }
  return [...rows.values()].sort(
    (a, b) => b.value - a.value || a.name.localeCompare(b.name, "nl"),
  );
}
