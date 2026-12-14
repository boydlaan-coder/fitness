/**
 * The GitHub REST client for the data repo (C6): repo, trees, blobs and contents, one request per
 * call. Every request sends exactly the headers GitHub's CORS preflight allows, with
 * `cache: "no-store"` (GitHub answers max-age=60, so a cached read right after a write is stale).
 * The token goes only into the Authorization header of requests to api.github.com: never into a
 * URL, a body or an error.
 * Pure ES module: runs in the browser and in Node.
 */

import { decodeJson, encodeJson } from "./b64.js";

const API = "https://api.github.com";

// A token is printable ASCII. Anything else cannot even be sent as a header (fetch would throw),
// and that is a broken key, not a broken connection.
const SENDABLE_TOKEN = /^[\x21-\x7e]+$/;

/** Every failure the client reports. `status` is the HTTP status, 0 when there was none. */
export class GitHubError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = new.target.name;
    this.status = status;
  }
}

/** 401: the token is wrong, expired or revoked. */
export class AuthError extends GitHubError {}

/** 403 without rate-limit signs: the token may not do this. */
export class ForbiddenError extends GitHubError {}

/** 404: the repo or the path is out of the token's reach. */
export class NotFoundError extends GitHubError {}

/**
 * 409 or 422 on a write: the file changed since its sha was read, or an existing file was written
 * without one. 409 on a read: the repo is empty.
 */
export class ConflictError extends GitHubError {}

/** No answer at all, or a 5xx: GitHub cannot be reached right now. */
export class NetworkError extends GitHubError {}

/** 403 or 429 with rate-limit signs, or 422 on a read: no request may go out before `resetAt` (epoch ms). */
export class RateLimitError extends GitHubError {
  constructor(message, status, resetAt) {
    super(message, status);
    this.resetAt = resetAt;
  }
}

/**
 * A client for one repo. Each method makes one request and throws a GitHubError subclass.
 * @param {object} options
 * @param {string} options.token a fine-grained token with Contents: Read and write
 * @param {string} options.owner "boydlaan-coder"
 * @param {string} options.repo "fitness-data"
 * @param {typeof fetch} [options.fetchImpl] the fetch to use; tests pass the fake repo's
 * @param {() => number} [options.now] the clock in epoch ms, to place Retry-After in time
 */
export function createClient({ token, owner, repo, fetchImpl = fetch, now = Date.now }) {
  const base = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const contents = (path) => `${base}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

  // One request. Resolves with the response's ETag and parsed body (null on a 304).
  async function request(method, url, { body, etag } = {}) {
    if (!SENDABLE_TOKEN.test(token)) throw new AuthError("De sleutel bevat tekens die GitHub niet leest");
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (etag) headers["If-None-Match"] = etag;
    const init = { method, cache: "no-store", headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    let text;
    try {
      response = await fetchImpl(url, init);
      text = await response.text();
    } catch {
      // The fetch error is dropped on purpose: its text can quote a header value, the token too.
      throw new NetworkError("Geen verbinding met GitHub");
    }
    if (response.status === 304) return { etag, data: null };
    if (!response.ok) throw failure(method, response.status, response.headers, now);
    return { etag: response.headers.get("etag"), data: readable(() => JSON.parse(text), response.status) };
  }

  return {
    /** The repo's metadata; the connection test. */
    async getRepo() {
      return (await request("GET", base)).data;
    },

    /**
     * Every file on main with its blob sha, in one call. With `etag` the request is conditional:
     * `notModified` means nothing changed. An empty repo (409) or a missing branch (404) is
     * `empty`, not an error.
     * @param {{etag?: string|null}} [options]
     * @returns {Promise<{notModified: boolean, etag: string|null, entries: {path: string, sha: string}[], empty: boolean}>}
     */
    async getTree({ etag = null } = {}) {
      let answer;
      try {
        answer = await request("GET", `${base}/git/trees/main?recursive=1`, { etag });
      } catch (err) {
        if (err instanceof NotFoundError || err instanceof ConflictError) {
          return { notModified: false, etag: null, entries: [], empty: true };
        }
        throw err;
      }
      if (answer.data === null) return { notModified: true, etag, entries: [], empty: false };
      const entries = answer.data.tree
        .filter((entry) => entry.type === "blob")
        .map(({ path, sha }) => ({ path, sha }));
      return { notModified: false, etag: answer.etag, entries, empty: false };
    },

    /** The JSON in a blob. */
    async getBlob(sha) {
      const { data } = await request("GET", `${base}/git/blobs/${sha}`);
      return readable(() => decodeJson(data.content));
    },

    /**
     * A file and its blob sha, or null when there is no such file.
     * @returns {Promise<{sha: string, json: unknown}|null>}
     */
    async getFile(path) {
      let data;
      try {
        ({ data } = await request("GET", contents(path)));
      } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
      return { sha: data.sha, json: readable(() => decodeJson(data.content)) };
    },

    /**
     * Writes a file in one commit: a new file without `sha`, an existing one with the sha it
     * replaces. Resolves with the new blob sha.
     * @returns {Promise<{sha: string}>}
     */
    async putFile(path, json, { sha = null, message }) {
      const body = { message, content: encodeJson(json) };
      if (sha) body.sha = sha;
      const { data } = await request("PUT", contents(path), { body });
      return { sha: data.content.sha };
    },
  };
}

// The typed error for a response that is not ok (C6 step 4). GitHub documents 422 on its reads as
// "the endpoint has been spammed": a rate limit by another name, as a read has nothing to validate.
function failure(method, status, headers, now) {
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const limited = status === 429 || (status === 403 && (exhausted || headers.has("retry-after")));
  if (limited || (status === 422 && method === "GET")) {
    return new RateLimitError("GitHub vraagt even te wachten", status, resetAt(headers, now));
  }
  if (status === 401) return new AuthError("GitHub kent de sleutel niet", status);
  if (status === 403) return new ForbiddenError("De sleutel mag dit niet", status);
  if (status === 404) return new NotFoundError("Niet gevonden op GitHub", status);
  if (status === 409 || status === 422) {
    return new ConflictError("Het bestand op GitHub is intussen veranderd", status);
  }
  if (status >= 500) return new NetworkError("GitHub is even niet bereikbaar", status);
  return new GitHubError(`GitHub weigert het verzoek (${status})`, status);
}

// When a rate limit lifts: Retry-After seconds from now, else X-RateLimit-Reset (epoch seconds)
// when the quota is spent, else one minute from now, as GitHub's guidance says.
function resetAt(headers, now) {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null && Number.isFinite(Number(retryAfter))) return now() + Number(retryAfter) * 1000;
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (headers.get("x-ratelimit-remaining") === "0" && reset > 0) return reset * 1000;
  return now() + 60_000;
}

// Runs one parse step; a failure means GitHub sent something the app cannot read.
function readable(parse, status = 200) {
  try {
    return parse();
  } catch {
    throw new GitHubError("GitHub stuurde iets dat de app niet kan lezen", status);
  }
}
