/**
 * Instellingen: the GitHub key and data repo with a connection test, how the sync stands with a
 * manual sync, the default rest time, and the app version.
 * The key field works only in the installed Home Screen app. That app keeps storage of its own,
 * shared with no page in Safari, so the key never sits where another page on the site can read
 * it. A saved key is never shown again; a new one, pasted and tested, replaces it.
 */
import { VERSION } from "../version.js";
import { el, toast } from "./common.js";

const DEFAULT_REPO = "boydlaan-coder/fitness-data";
const REPO_SHAPE = /^[\w.-]+\/[\w.-]+$/;
const REST_CHOICES = [30, 45, 60, 75, 90, 105, 120, 150, 180, 240, 300];
// GitHub's form for a new fine-grained key, prefilled with a name, no expiry and Contents: Read
// and write. The repository cannot be preselected, so the hint under the link names it.
const NEW_KEY_URL =
  "https://github.com/settings/personal-access-tokens/new?name=fitness-app-iphone&expires_in=none&contents=write";
const INSTALL_FIRST =
  "Zet de app eerst op je beginscherm en plak de sleutel daar. Safari en de app delen niets.";

export function mount(root, ctx) {
  const { db } = ctx;
  const installed = navigator.standalone === true;
  let savedRepo = DEFAULT_REPO;

  const keyState = el("p");
  const keyInput = el("input", {
    class: "input",
    id: "settings-key",
    type: "password",
    autocomplete: "off",
    autocapitalize: "none",
    autocorrect: "off",
    spellcheck: "false",
    disabled: !installed,
    "aria-describedby": "settings-key-hint",
  });
  const keyHint = el("p", {
    class: "settings-hint",
    id: "settings-key-hint",
    text: installed ? "Plak de sleutel en tik op Verbinding testen." : INSTALL_FIRST,
  });
  const repoInput = el("input", {
    class: "input",
    id: "settings-repo",
    type: "text",
    inputmode: "url",
    autocomplete: "off",
    autocapitalize: "none",
    autocorrect: "off",
    spellcheck: "false",
    on: { change: () => saveRepo().catch(failed) },
  });
  const testButton = el("button", {
    class: "btn btn-primary btn-block",
    type: "button",
    text: "Verbinding testen",
    on: { click: testConnection },
  });
  const testResult = el("p", { class: "settings-result", role: "status" });
  const syncState = el("p");
  const lastSync = el("p", { class: "settings-hint" });
  const syncButton = el("button", {
    class: "btn btn-secondary btn-block",
    type: "button",
    text: "Nu synchroniseren",
    on: { click: syncNow },
  });
  const restSelect = el(
    "select",
    {
      class: "input settings-select",
      id: "settings-rest",
      on: { change: () => db.setMeta("defaultRestSec", Number(restSelect.value)).catch(failed) },
    },
    ...REST_CHOICES.map((sec) => el("option", { value: String(sec), text: clock(sec) })),
  );

  const screen = el(
    "section",
    { class: "screen" },
    el("h1", { class: "screen-title", text: "Instellingen" }),
    el(
      "section",
      { class: "card settings-section" },
      el("h2", { class: "section-title", text: "GitHub-sleutel" }),
      keyState,
      el("a", {
        class: "btn btn-secondary btn-block",
        href: NEW_KEY_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        text: "Maak een sleutel",
      }),
      el("p", {
        class: "settings-hint",
        text: "Kies daar bij Repository access alleen fitness-data.",
      }),
      field("settings-key", "Sleutel", keyInput, keyHint),
      field("settings-repo", "Map op GitHub", repoInput),
      // One block, so the result line adds no gap while it is empty.
      el("div", {}, testButton, testResult),
    ),
    el(
      "section",
      { class: "card settings-section" },
      el("h2", { class: "section-title", text: "Synchroniseren" }),
      syncState,
      lastSync,
      syncButton,
    ),
    el(
      "section",
      { class: "card settings-section" },
      el("h2", { class: "section-title", text: "Training" }),
      field(
        "settings-rest",
        "Standaard rusttijd",
        el("div", { class: "settings-picker" }, restSelect), // draws the select's chevron
      ),
    ),
    el("p", { class: "settings-version", text: `Versie ${VERSION}` }),
  );
  root.replaceChildren(screen);

  function renderSync() {
    const status = ctx.sync.status();
    syncState.textContent = syncText(status);
    lastSync.textContent = status.lastSyncAt
      ? `Laatst gesynchroniseerd: ${dayAndTime(ctx.time, status.lastSyncAt)}`
      : "Nog niet gesynchroniseerd";
  }

  function showKey(saved) {
    keyState.textContent = saved ? "Er is een sleutel bewaard" : "Nog geen sleutel bewaard";
    keyInput.placeholder = saved ? "Plak een nieuwe om hem te vervangen" : "Plak hier de sleutel";
  }

  function showResult(text, ok = false) {
    testResult.textContent = text;
    testResult.classList.toggle("is-ok", ok);
  }

  // db.getMeta answers the defaults for the data repo and the rest time.
  async function load() {
    const [key, repo, restSec] = await Promise.all(
      ["githubToken", "dataRepo", "defaultRestSec"].map((name) => db.getMeta(name)),
    );
    showKey(Boolean(key));
    savedRepo = repo;
    repoInput.value = repo;
    restSelect.value = String(restSec);
  }

  // An empty field means the default; text not shaped owner/name is refused and the saved value
  // comes back.
  async function saveRepo() {
    const repo = repoInput.value.trim() || DEFAULT_REPO;
    if (!REPO_SHAPE.test(repo)) {
      repoInput.value = savedRepo;
      toast("Schrijf de map als eigenaar/naam, zoals boydlaan-coder/fitness-data");
      return;
    }
    repoInput.value = repo;
    if (repo === savedRepo) return;
    savedRepo = repo;
    await db.setMeta("dataRepo", repo);
  }

  // Saves a pasted key (spaces and line breaks dropped), queues this device's record and runs a
  // sync: the device file reaching GitHub proves that the key can read and write the data repo.
  async function testConnection() {
    testButton.disabled = true;
    showResult("Bezig met testen…");
    try {
      const key = keyInput.value.replace(/\s+/g, "");
      if (key !== "") {
        await db.setMeta("githubToken", key);
        keyInput.value = "";
        showKey(true);
      }
      await saveRepo();
      const device = ctx.records.newDevice({
        deviceId: await db.getMeta("deviceId"),
        appVersion: VERSION,
        userAgent: navigator.userAgent,
        standalone: navigator.standalone,
      });
      await db.putDevice(device);
      await ctx.sync.request("connection-test");
      if ((await db.getMeta("device"))?._sync.state === "synced") {
        showResult("Verbonden — lezen en schrijven werkt", true);
      } else {
        showResult(testProblem(ctx.sync.status()));
      }
    } catch (err) {
      showResult("Dat lukte niet — probeer het opnieuw");
      reportError(err);
    } finally {
      testButton.disabled = false;
    }
  }

  async function syncNow() {
    syncButton.disabled = true;
    try {
      await ctx.sync.request("manual");
    } finally {
      syncButton.disabled = false;
    }
  }

  renderSync();
  const stopSync = ctx.sync.onStatus(renderSync);
  load().catch(failed);

  return {
    unmount() {
      stopSync();
      screen.remove();
    },
  };
}

/** A label above its control, and what belongs under it. */
function field(id, label, ...controls) {
  const labelNode = el("label", { class: "field-label", for: id, text: label });
  return el("div", { class: "field" }, labelNode, ...controls);
}

/** How the sync stands; a connection problem is left to the shell's banner. */
function syncText({ hasToken, pending }) {
  if (!hasToken) return "Wacht op een sleutel";
  if (pending === 0) return "Alles bijgewerkt";
  return pending === 1 ? "Nog 1 wacht op verbinding" : `Nog ${pending} wachten op verbinding`;
}

/** Why the test's sync pass did not get the device file up, in one sentence. */
function testProblem({ hasToken, online, error }) {
  if (!hasToken) return "Er is nog geen sleutel om te testen";
  if (!online) return "Geen internet — test opnieuw zodra je verbinding hebt";
  return error?.message ?? "De test lukte niet — probeer het straks opnieuw";
}

/** Epoch ms as an Amsterdam day and clock time: "ma 14 dec, 18:05". */
function dayAndTime(time, ms) {
  const iso = time.nowIso(new Date(ms));
  const hhmm = time.localHHmm(iso);
  return `${time.formatDateNl(time.localDate(iso))}, ${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
}

/** Seconds as a timer shows them: 90 → "1:30". */
function clock(sec) {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** A failure the screen cannot fix (storage, a bug): one calm line, the error to the console. */
function failed(err) {
  toast("Dat lukte niet — probeer het opnieuw");
  reportError(err);
}
