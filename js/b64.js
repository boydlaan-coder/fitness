/**
 * Base64 for the data repo's JSON files, UTF-8 safe (Dutch accents, emoji).
 * The GitHub contents and blobs APIs carry file bytes as base64; a file's text is 2-space JSON
 * with a trailing newline, the same layout the CLI writes.
 * Pure ES module: runs in the browser and in Node.
 */

// Bytes per String.fromCharCode call: far below any engine's argument limit, so a large file
// never overflows the call stack.
const CHUNK = 0x8000;

/**
 * A JSON value as the base64 of its file text.
 * @param {unknown} value
 * @returns {string} base64 without line breaks
 */
export function encodeJson(value) {
  const bytes = new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * The JSON value in a base64 file text. Tolerates the line breaks GitHub puts in base64.
 * @param {string} base64
 * @returns {unknown}
 * @throws when the text is not base64, not UTF-8 or not JSON
 */
export function decodeJson(base64) {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
