/**
 * The sync engine (C6): local-first, never lose a set. It pushes unsynced records to the data repo
 * and pulls Claude's plans and classifications, strictly one request at a time, and it reaches
 * storage only through the C7 store, so it runs the same on IndexedDB and in memory.
 *
 * A run is a push, then a pull. A run asked for while one is active returns that run's promise,
 * and the run then makes one more pass, so whatever the caller saved before asking has gone up
 * when the promise settles. A connection error stops the pass and shows in status(); a network
 * error or a rate limit also schedules the next run (backoff 2 s, 10 s, 60 s, 5 min; or the
 * reset). A record is never dropped: one that fails stays unsynced and goes up on a later run.
 * Pure ES module, no DOM: the app wires its triggers (C6 push step 5) to run().
 */

import {
  AuthError,
  ConflictError,
  createClient,
  ForbiddenError,
  GitHubError,
  NetworkError,
  NotFoundError,
  RateLimitError,
} from "./github.js";
import { toRemote } from "./records.js";

const DEFAULT_REPO = "boydlaan-coder/fitness-data";
const BACKOFF_MS = [2_000, 10_000, 60_000, 300_000];
const MAX_TRIES = 5;
const PULL_WINDOW_MS = 26 * 7 * 24 * 60 * 60 * 1000;

// Custom exercises go up first, so Claude normally sees an exercise before a workout naming it.
const PUSH_ORDER = ["customExercise", "workout", "plan", "device"];

// One Dutch sentence per connection error, shown as is (C6 push step 4, C8).
const MESSAGES = {
  auth: "Sleutel werkt niet meer — vul hem opnieuw in bij Instellingen",
  forbidden: "De sleutel mag niet schrijven in fitness-data — maak hem opnieuw met Contents: Read and write",
  "not-found": "Ik kan fitness-data niet vinden — kijk of de sleutel bij die map mag",
  "rate-limit": "GitHub vraagt even te wachten — alles blijft bewaard en gaat daarna vanzelf mee",
  network: "Geen verbinding met GitHub — alles blijft bewaard en gaat mee zodra het weer lukt",
};

// The errors that are about the connection, not about one record: they stop the pass.
const CONNECTION_ERRORS = [
  [AuthError, "auth"],
  [ForbiddenError, "forbidden"],
  [NotFoundError, "not-found"],
  [RateLimitError, "rate-limit"],
  [NetworkError, "network"],
];

// The repo paths the app keeps a copy of (C6 pull step 2); workouts only within the pull window,
// by the date in the path. devices/ and everything else never.
const PULLED = [
  [/^plans\/[^/]+\.json$/, "plan"],
  [/^exercises\/custom\/[^/]+\.json$/, "customExercise"],
  [/^workouts\/\d{4}\/(\d{4}-\d{2}-\d{2})T\d{4}-[a-z0-9]+\.json$/, "workout"],
];

/**
 * @typedef {object} SyncStatus
 * @property {number} pending unsynced records waiting to go up, as store.listDirty() counts them:
 *   finished workouts, custom exercises and the device record; an in-progress workout never counts
 * @property {number|null} lastSyncAt epoch ms of the last pass that reached GitHub without a
 *   connection error (kept in meta.lastSyncAt); null before the first
 * @property {boolean} online what isOnline() said at the last refresh or the start of the last pass
 * @property {boolean} hasToken whether meta.githubToken holds a token
 * @property {null|{code: "auth"|"not-found"|"forbidden"|"rate-limit"|"network"|"record", message: string}} error
 *   the last attempt's problem as one Dutch sentence, shown as is. A refresh, or a pass that cannot
 *   try (offline, no token, waiting out a rate limit), leaves it as it was.
 */

/**
 * Creates the sync engine. Every option but `store` defaults to what the app uses.
 * @param {object} options
 * @param {object} options.store the C7 store: db.js in the app, memory-store in tests
 * @param {(options: {token: string, owner: string, repo: string}) => object} [options.clientFactory]
 *   builds the GitHub client for each pass from meta.githubToken and meta.dataRepo (default
 *   "boydlaan-coder/fitness-data"); default: createClient from github.js
 * @param {() => number} [options.now] the clock in epoch ms; default Date.now
 * @param {(ms: number) => Promise<void>} [options.sleep] the wait before a scheduled run; default setTimeout
 * @param {() => boolean} [options.isOnline] whether the device has a connection; default navigator.onLine
 * @param {(status: SyncStatus) => void} [options.onStatus] gets a fresh status copy at the start and the
 *   end of every pass and after every refresh(); it must not ask for a run itself
 * @returns {{run: (reason: string) => Promise<void>, pushAll: () => Promise<void>, pullAll: () => Promise<void>, refresh: () => Promise<void>, status: () => SyncStatus}}
 *   run(reason) pushes, then pulls; `reason` names the trigger for the reader of the call site.
 *   pushAll() and pullAll() do one half, queued behind any run in progress.
 *   refresh() reads the token, the pending count and lastSyncAt from the store, and whether the
 *   device is online, and reports them; it sends no request and does not wait for a run in
 *   progress. Until the first refresh or pass, status() holds starting values nobody read: no
 *   token, nothing pending. The app awaits refresh() before its first screen.
 *   All four settle when their work ends; they reject only on an unexpected failure (storage, a
 *   bug), never on a GitHub error: that one is in status().
 */
export function createSync({
  store,
  clientFactory = createClient,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isOnline = () => globalThis.navigator?.onLine ?? true,
  onStatus = () => {},
}) {
  const state = { pending: 0, lastSyncAt: null, online: isOnline(), hasToken: false, error: null };
  let queue = Promise.resolve(); // each pass waits for the one before: one request at a time
  let active = null; // the run in progress
  let again = false; // a run was asked for while one was active
  let retries = 0; // automatic runs scheduled since the last pass that reached GitHub
  let blockedUntil = 0; // under a rate limit: no request before this instant
  let retryPending = false;

  function run(reason) {
    if (active) {
      again = true;
      return active;
    }
    active = exclusive(async () => {
      try {
        do {
          again = false;
          await pass({ push: true, pull: true });
        } while (again);
      } finally {
        active = null;
      }
    });
    return active;
  }

  // Runs the task once every earlier one has settled, so passes, and their requests, never overlap.
  function exclusive(task) {
    const result = queue.then(task);
    queue = result.catch(() => {}); // the next task waits for this one either way; the caller gets the failure
    return result;
  }

  async function pass(halves) {
    const token = await readToken();
    const [owner, repo] = String((await store.getMeta("dataRepo")) || DEFAULT_REPO).split("/");
    await report({ hasToken: token !== "", online: isOnline() });
    if (!state.hasToken || !state.online) return; // the records wait; a new token or the online event runs again
    if (now() < blockedUntil) {
      scheduleRetry(blockedUntil - now());
      return;
    }
    await report({ error: await attempt(clientFactory({ token, owner, repo }), halves) });
  }

  // Talks to GitHub. Resolves with the status error: null, a record error or a connection error.
  async function attempt(client, { push, pull }) {
    try {
      const pushError = push ? await pushRecords(client) : null;
      const pullError = pull ? await pullRecords(client) : null;
      retries = 0;
      await store.setMeta("lastSyncAt", now());
      return pushError ?? pullError;
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      // Push and blobs settle other GitHub errors per record; one from the tree GET that C6 does not
      // foresee counts as a passing fault.
      const code = connectionCode(err) ?? "network";
      if (code === "network" && !retryPending) {
        scheduleRetry(BACKOFF_MS[Math.min(retries, BACKOFF_MS.length - 1)]);
        retries += 1;
      }
      if (code === "rate-limit") {
        blockedUntil = err.resetAt;
        scheduleRetry(blockedUntil - now());
      }
      return { code, message: MESSAGES[code] };
    }
  }

  async function refresh() {
    await report({ hasToken: (await readToken()) !== "", online: isOnline() });
  }

  // meta.githubToken as the client sends it: trimmed, "" when there is none.
  async function readToken() {
    return String((await store.getMeta("githubToken")) ?? "").trim();
  }

  async function report(change) {
    Object.assign(state, change, {
      pending: (await store.listDirty()).length,
      lastSyncAt: (await store.getMeta("lastSyncAt")) ?? null,
    });
    onStatus({ ...state });
  }

  // At most one automatic run waits at a time; it checks everything again when it wakes.
  function scheduleRetry(ms) {
    if (retryPending) return;
    retryPending = true;
    sleep(Math.max(0, ms)).then(() => {
      retryPending = false;
      return run("retry");
    });
  }

  // C6 push. Resolves with a record error once a record has failed MAX_TRIES times; a connection
  // error stops the round and is thrown.
  async function pushRecords(client) {
    const dirty = (await store.listDirty()).sort(pushOrder);
    let error = null;
    for (const { kind, record } of dirty) {
      try {
        await pushRecord(client, kind, record);
      } catch (err) {
        if (!(err instanceof GitHubError) || connectionCode(err) !== null) throw err;
        await store.markError(kind, record.id, err.message);
        const failed = await store.getLocal(kind, record.id);
        if (failed?._sync.tries >= MAX_TRIES) error ??= recordError(kind, failed);
      }
    }
    return error;
  }

  // C6 push steps 1-3 for one record; throws the GitHubError when it cannot go up.
  async function pushRecord(client, kind, record) {
    const local = toRemote(record);
    const { path, remoteSha } = record._sync;
    const message = commitMessage(kind, local);

    // Writes `content` over the remote version `sha` (null: a new file).
    const put = async (content, sha) => {
      const written = await client.putFile(path, content, { sha, message });
      await settle(kind, record.id, path, local, content, written.sha);
    };
    // Levels the record with the file as GitHub has it now: the same file needs no PUT, a custom
    // exercise is merged, any other record is the app's alone, so its local version wins.
    const reconcile = async () => {
      const remote = await client.getFile(path);
      if (remote === null) return put(local, null);
      const content = kind === "customExercise" ? mergeCustomExercise(local, remote.json) : local;
      if (sameJson(content, remote.json)) return settle(kind, record.id, path, local, content, remote.sha);
      return put(content, remote.sha);
    };

    try {
      await (remoteSha ? put(local, remoteSha) : reconcile());
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      await reconcile(); // a second failure is thrown: the record goes to state error
    }
  }

  // Marks the record synced at `sha`. C7's markSynced does so only while the record still equals
  // `local`, the version the upload was built from; one edited meanwhile stays unsynced at the new
  // sha, so the edit goes up next. Merged content is stored after that, and until then the sha stays
  // unknown: an edit or a crash in between leads to a fresh merge or a fetch, never an overwrite.
  async function settle(kind, id, path, local, content, sha) {
    if (sameJson(content, local)) {
      await store.markSynced(kind, id, sha, local);
    } else if (await store.markSynced(kind, id, null, local)) {
      await store.putRemote(kind, content, path, sha); // refused when edited just now: it stays unsynced
    }
  }

  // C6 pull. Resolves with a record error when a file cannot be read; a connection error stops the
  // pull and is thrown. Either way the old ETag stays, so the next pull fetches what is missing.
  async function pullRecords(client) {
    const tree = await client.getTree({ etag: await store.getMeta("treeEtag") });
    if (tree.notModified || tree.empty) return null;
    const known = await store.knownShas();
    const cutoff = now() - PULL_WINDOW_MS;
    let error = null;
    for (const { path, sha } of tree.entries) {
      const kind = pulledKind(path, cutoff);
      if (kind === null || known.get(path) === sha) continue;
      try {
        // Refused when the local copy is unsynced: that one goes up next, through the merge.
        await store.putRemote(kind, await client.getBlob(sha), path, sha);
      } catch (err) {
        if (!(err instanceof GitHubError) || connectionCode(err) !== null) throw err;
        error ??= {
          code: "record",
          message: `Ik kan ${path} in fitness-data niet lezen — vraag Claude het bestand te herstellen`,
        };
      }
    }
    const inTree = new Set(tree.entries.map((entry) => entry.path));
    for (const path of known.keys()) {
      if (path.startsWith("plans/") && !inTree.has(path)) await store.removePlanByPath(path);
    }
    if (error === null) await store.setMeta("treeEtag", tree.etag);
    return error;
  }

  return {
    run,
    pushAll: () => exclusive(() => pass({ push: true, pull: false })),
    pullAll: () => exclusive(() => pass({ push: false, pull: true })),
    refresh,
    status: () => ({ ...state }),
  };
}

/**
 * Merges the app's and Claude's versions of one custom exercise (C6 push step 3): the muscles,
 * `status` and `classifiedBy` from the classified side (both classified: the one with the later
 * `updatedAt`, compared as instants), `name`, `aliases` and `track` from the app's side, and
 * `updatedAt` the later of the two.
 * @param {object} local the app's version, without `_sync`
 * @param {object} remote the version on GitHub
 * @returns {object} a new object; neither input changes
 */
export function mergeCustomExercise(local, remote) {
  const remoteIsLater = Date.parse(remote.updatedAt) > Date.parse(local.updatedAt);
  const classified =
    remote.status === "classified" && (local.status !== "classified" || remoteIsLater) ? remote : local;
  return {
    ...local,
    primary: classified.primary,
    secondary: classified.secondary,
    status: classified.status,
    classifiedBy: classified.classifiedBy,
    updatedAt: remoteIsLater ? remote.updatedAt : local.updatedAt,
  };
}

function connectionCode(err) {
  return CONNECTION_ERRORS.find(([type]) => err instanceof type)?.[1] ?? null;
}

function pushOrder(a, b) {
  return PUSH_ORDER.indexOf(a.kind) - PUSH_ORDER.indexOf(b.kind) || (a.record._sync.path < b.record._sync.path ? -1 : 1);
}

// The kind a repo path holds when the app keeps a copy of it, else null.
function pulledKind(path, cutoff) {
  for (const [pattern, kind] of PULLED) {
    const match = pattern.exec(path);
    if (match) return match[1] === undefined || Date.parse(match[1]) >= cutoff ? kind : null;
  }
  return null;
}

// "app: <short description>" (C6), such as "app: workout 2026-12-15 Full body A".
function commitMessage(kind, record) {
  const words = {
    workout: ["workout", record.date, record.title, record.deleted && "(deleted)"],
    plan: ["plan", record.date, record.title],
    customExercise: ["exercise", record.name],
    device: ["device", record.id, record.appVersion],
  }[kind];
  return `app: ${words.filter(Boolean).join(" ")}`;
}

// The status error for a record that keeps failing, named in plain Dutch from its own fields.
function recordError(kind, record) {
  const day = record.date?.split("-").reverse().join("-"); // 2026-12-15 → 15-12-2026
  const name = {
    workout: `je workout van ${day}${record.title ? ` (${record.title})` : ""}`,
    plan: `het plan ${record.title} van ${day}`,
    customExercise: `de oefening ${record.name}`,
    device: "de gegevens van deze telefoon",
  }[kind];
  return { code: "record", message: `Het lukt niet om ${name} naar GitHub te sturen — alles blijft bewaard op je telefoon` };
}

// Two JSON values are the same whatever their key order: the CLI may order keys differently.
function sameJson(a, b) {
  return canonical(a) === canonical(b);
}

function canonical(value) {
  return JSON.stringify(value, (_key, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  );
}
