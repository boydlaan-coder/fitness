// The exercise library: search, lookup and muscle suggestions over the bundled
// exercises (src/data/exercises.min.json) plus Boyd's own custom exercises.
// A pure ES module with no DOM and no network of its own: the caller passes
// fetchJson, so the same code runs in the app and under Node's test runner.
// Every name is normalised once, when it enters the library; a search only
// normalises the query.

const RULE_CONFIDENCE = 0.25; // a keyword rule guesses from one word: below any library vote

/** Lowercase, diacritics stripped, every run of punctuation or space turned into one space. */
function plain(text) {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Plural endings and what replaces them, tried in this order, plain s last.
// tools/fitness/library.py holds the same rule, and tests/fixtures/library/normalise.json holds
// the outputs both must give.
const PLURALS = [
  ["sses", "ss"], // presses → press
  ["ches", "ch"], // crunches → crunch
  ["shes", "sh"], // pushes → push
  ["lves", "lf"], // calves → calf
  ["ies", "y"], // flies → fly
  ["xes", "x"], // boxes → box
  ["s", ""], // curls → curl, raises → raise
];
// Two spellings of one word that no plural rule joins: Incline Cable Flye is a fly.
const SPELLINGS = new Map([["flye", "fly"]]);

/**
 * A word made singular: the first plural ending it has with at least two letters before it is
 * replaced (abs → ab, while "is" stays), never in a word that ends in ss (press); then its one
 * spelling (flyes → flye → fly).
 */
function singular(word) {
  const plural = word.endsWith("ss")
    ? undefined
    : PLURALS.find(([ending]) => word.endsWith(ending) && word.length - ending.length >= 2);
  const stem = plural ? word.slice(0, -plural[0].length) + plural[1] : word;
  return SPELLINGS.get(stem) ?? stem;
}

/** The search form of a name or query: plain text with every word made singular. */
export function normalize(text) {
  return plain(text).split(" ").map(singular).join(" ");
}

function wordsOf(text) {
  const form = normalize(text);
  return form ? form.split(" ") : [];
}

const unique = (items) => [...new Set(items)];
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round = (value) => Math.round(value * 100) / 100;

function indexEntry(exercise, custom) {
  // Custom exercises (C4) carry `aliases` where the library carries `nl`.
  const aliases = custom ? exercise.aliases : exercise.nl;
  return {
    exercise,
    custom,
    aliases,
    sortKey: exercise.name.toLowerCase(),
    phrases: [exercise.name, ...aliases].map(normalize),
    words: unique([...wordsOf(exercise.name), ...wordsOf(exercise.equipment ?? "")]),
    aliasWords: unique(aliases.flatMap(wordsOf)),
  };
}

function parseQuery(text) {
  const words = wordsOf(text);
  return { words: unique(words), phrase: words.join(" ") };
}

/**
 * How an entry matches a non-empty query: one field per ranking criterion, or
 * null when no query word starts a word of its name, aliases or equipment.
 */
function match(entry, query) {
  let matched = 0;
  let whole = 0;
  let alias = 0;
  for (const word of query.words) {
    const inAlias = entry.aliasWords.some((w) => w.startsWith(word));
    if (!inAlias && !entry.words.some((w) => w.startsWith(word))) continue;
    matched += 1;
    if (inAlias) alias = 1;
    if (entry.words.includes(word) || entry.aliasWords.includes(word)) whole += 1;
  }
  if (matched === 0) return null;
  const exact = entry.phrases.includes(query.phrase) ? 1 : 0;
  const starts = !exact && entry.phrases.some((p) => p.startsWith(query.phrase)) ? 1 : 0;
  return { matched, exact, whole, starts, alias };
}

const EMPTY_QUERY_MATCH = { matched: 0, exact: 0, whole: 0, starts: 0, alias: 0 };

// The ranking, most important first:
// 1. more query words found at the start of a word of the name, an alias or the equipment;
// 2. the query is a whole name or alias ("kuitheffen" → Standing Calf Raises, not Seated);
// 3. recent, the most recent first;
// 4. more query words that are whole words ("lat pull" → Lat Pulldown before Lateral);
// 5. the query starts a name or alias ("bankdr" → "bankdrukken" before "smal bankdrukken");
// 6. found in an alias: the common exercises, which carry Dutch aliases, first;
// 7. by name, then id, so equal matches keep one stable order.
const byRank = (a, b) =>
  b.matched - a.matched ||
  b.exact - a.exact ||
  b.recency - a.recency ||
  b.whole - a.whole ||
  b.starts - a.starts ||
  b.alias - a.alias ||
  compare(a.entry.sortKey, b.entry.sortKey) ||
  compare(a.entry.exercise.id, b.entry.exercise.id);

function row({ exercise, aliases, custom }) {
  return {
    id: exercise.id,
    name: exercise.name,
    nl: [...aliases],
    primary: [...exercise.primary],
    secondary: [...exercise.secondary],
    custom,
  };
}

/**
 * Majority vote: a muscle most voters list is suggested, as primary when most list it as
 * primary (tidy then drops the primary ones from secondary). Agreement is the mean share
 * of voters behind each primary muscle.
 */
function tally(voters) {
  const listed = new Map();
  const asPrimary = new Map();
  const add = (votes, muscle) => votes.set(muscle, (votes.get(muscle) ?? 0) + 1);
  for (const voter of voters) {
    new Set([...voter.primary, ...voter.secondary]).forEach((m) => add(listed, m));
    new Set(voter.primary).forEach((m) => add(asPrimary, m));
  }
  const most = (votes) => [...votes].filter(([, n]) => n > voters.length / 2).map(([m]) => m);
  const primary = most(asPrimary);
  const primaryShare = primary.reduce((sum, m) => sum + asPrimary.get(m) / voters.length, 0);
  return { primary, secondary: most(listed), agreement: primary.length ? primaryShare / primary.length : 0 };
}

/**
 * Loads the library (contract C9). fetchJson(path) resolves a path relative to src/ to
 * parsed JSON; customExercises are C4 records. Returns { muscles, search, get,
 * suggestMuscles, addCustom }.
 */
export async function loadLibrary({ fetchJson, customExercises = [] }) {
  const [exercises, keywordRules, muscles] = await Promise.all([
    fetchJson("data/exercises.min.json"),
    fetchJson("data/keyword-muscles.json"),
    fetchJson("data/muscles.json"),
  ]);
  const entries = new Map();
  for (const exercise of exercises) entries.set(exercise.id, indexEntry(exercise, false));
  for (const exercise of customExercises) entries.set(exercise.id, indexEntry(exercise, true));
  // keyword-muscles.json matches by substring on the plain name (no plural strip), first rule wins.
  const rules = keywordRules.map((rule) => ({
    ...rule,
    match: rule.match.map(plain),
    not: rule.not.map(plain),
  }));
  const muscleKeys = Object.keys(muscles.muscles);

  function rank(query, recentIds = []) {
    const recency = new Map();
    recentIds.forEach((id, i) => {
      if (!recency.has(id)) recency.set(id, recentIds.length - i);
    });
    const hits = [];
    for (const entry of entries.values()) {
      const hit = query.words.length ? match(entry, query) : EMPTY_QUERY_MATCH;
      if (hit) hits.push({ ...hit, entry, recency: recency.get(entry.exercise.id) ?? 0 });
    }
    return hits.sort(byRank);
  }

  /** Known muscle keys only, in muscles.json order, never one muscle in both lists. */
  function tidy(primary, secondary) {
    return {
      primary: muscleKeys.filter((m) => primary.includes(m)),
      secondary: muscleKeys.filter((m) => secondary.includes(m) && !primary.includes(m)),
    };
  }

  return {
    muscles,

    search(query, { limit = 20, recentIds = [] } = {}) {
      return rank(parseQuery(query), recentIds).slice(0, limit).map((hit) => row(hit.entry));
    },

    get(id) {
      return entries.get(id)?.exercise;
    },

    suggestMuscles(name) {
      // 1. The best-matching library exercises whose whole name or alias appears in the new
      //    name vote, when they cover at least half of its words. Requiring the whole name
      //    keeps generic words from voting: "Smith machine hip thrust" is a hip thrust, not
      //    the Smith Machine Hip Raise that shares three of its words.
      const query = parseQuery(name);
      const nameWords = new Set(query.words);
      const inName = (phrase) => phrase.split(" ").every((w) => nameWords.has(w));
      const hits = rank(query).filter(
        (hit) => hit.entry.exercise.primary.length > 0 && hit.entry.phrases.some(inName),
      );
      const best = hits[0]?.matched ?? 0;
      if (best > 0 && best * 2 >= query.words.length) {
        const voters = hits.filter((hit) => hit.matched === best);
        const vote = tally(voters.map((hit) => hit.entry.exercise));
        const muscles = tidy(vote.primary, vote.secondary);
        if (muscles.primary.length) {
          return { ...muscles, confidence: round((best / query.words.length) * vote.agreement) };
        }
      }
      // 2. Else the first keyword rule that matches; 3. else nothing.
      const text = plain(name);
      const rule = rules.find(
        (r) => r.match.some((m) => text.includes(m)) && !r.not.some((m) => text.includes(m)),
      );
      if (rule) return { ...tidy(rule.primary, rule.secondary), confidence: RULE_CONFIDENCE };
      return { primary: [], secondary: [], confidence: 0 };
    },

    addCustom(exercise) {
      entries.set(exercise.id, indexEntry(exercise, true));
    },
  };
}
