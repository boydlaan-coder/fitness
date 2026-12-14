/**
 * Time in Europe/Amsterdam, whatever timezone the machine itself runs in (docs/data-format.md).
 * A timestamp is local ISO 8601 with its offset, to the whole second ("2026-12-15T07:45:12+01:00");
 * a date is a local calendar day ("2026-12-15"). Compare timestamps with instant(), never as text:
 * around the switch to winter time the text order and the time order differ.
 * Pure ES module: runs in the browser and in Node.
 */

const AMSTERDAM = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Amsterdam",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "longOffset",
});
const DAY_MS = 86_400_000;
const WEEKDAYS_NL = ["zo", "ma", "di", "wo", "do", "vr", "za"];
const MONTHS_NL = [
  "jan", "feb", "mrt", "apr", "mei", "jun", "jul", "aug", "sep", "okt", "nov", "dec",
];

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** The Amsterdam wall-clock fields of a moment (a Date or epoch ms), plus its offset ("+01:00"). */
function amsterdamParts(moment) {
  const parts = Object.fromEntries(
    AMSTERDAM.formatToParts(moment).map(({ type, value }) => [type, value]),
  );
  return { ...parts, offset: parts.timeZoneName.replace("GMT", "") };
}

/**
 * Calendar days are computed as UTC midnights: day arithmetic in UTC never meets a clock change
 * or the machine's timezone.
 */
function dayMs(dateStr) {
  const [year, month, day] = dateStr.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function dayStr(ms) {
  const day = new Date(ms);
  return `${day.getUTCFullYear()}-${pad2(day.getUTCMonth() + 1)}-${pad2(day.getUTCDate())}`;
}

/** 0 for a Monday, 6 for a Sunday. */
function daysSinceMonday(ms) {
  return (new Date(ms).getUTCDay() + 6) % 7;
}

/**
 * A moment as an Amsterdam timestamp with its offset, to the whole second.
 * @param {Date} [date] defaults to now
 * @returns {string} e.g. "2026-12-15T07:45:12+01:00"
 */
export function nowIso(date = new Date()) {
  const p = amsterdamParts(date);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${p.offset}`;
}

/**
 * The Amsterdam calendar day of a timestamp.
 * @param {string} iso a timestamp with an offset or Z
 * @returns {string} e.g. "2026-12-15"
 */
export function localDate(iso) {
  const p = amsterdamParts(instant(iso));
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * The Amsterdam hour and minute of a timestamp, written as in workout ids and file names.
 * @param {string} iso a timestamp with an offset or Z
 * @returns {string} e.g. "0745"
 */
export function localHHmm(iso) {
  const p = amsterdamParts(instant(iso));
  return `${p.hour}${p.minute}`;
}

/**
 * A timestamp as epoch milliseconds: the one way to compare `updatedAt`, `at` and `endedAt`.
 * @param {string} iso a timestamp with an offset or Z
 * @returns {number} NaN when the text is not a timestamp
 */
export function instant(iso) {
  return Date.parse(iso);
}

/**
 * The ISO 8601 week of a calendar day; its year is the ISO week-year, which can differ from the
 * calendar year ("2027-01-03" → "2026-W53").
 * @param {string} dateStr "YYYY-MM-DD"
 * @returns {string} e.g. "2026-W51"
 */
export function weekKey(dateStr) {
  const ms = dayMs(dateStr);
  const thursday = ms + (3 - daysSinceMonday(ms)) * DAY_MS; // a week belongs to its Thursday's year
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) + 1;
  return `${year}-W${pad2(week)}`;
}

/**
 * The Monday that starts the ISO week of a calendar day.
 * @param {string} dateStr "YYYY-MM-DD"
 * @returns {string} "YYYY-MM-DD"
 */
export function weekStart(dateStr) {
  const ms = dayMs(dateStr);
  return dayStr(ms - daysSinceMonday(ms) * DAY_MS);
}

/**
 * The calendar day `n` days later (earlier when `n` is negative).
 * @param {string} dateStr "YYYY-MM-DD"
 * @param {number} n whole days
 * @returns {string} "YYYY-MM-DD"
 */
export function addDays(dateStr, n) {
  return dayStr(dayMs(dateStr) + n * DAY_MS);
}

/**
 * A calendar day in short Dutch: weekday, day of the month, month.
 * @param {string} dateStr "YYYY-MM-DD"
 * @returns {string} e.g. "di 15 dec", "zo 3 jan"
 */
export function formatDateNl(dateStr) {
  const day = new Date(dayMs(dateStr));
  return `${WEEKDAYS_NL[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS_NL[day.getUTCMonth()]}`;
}

/**
 * A duration in whole minutes, rounded down; a negative span reads as 0.
 * @param {number} ms milliseconds
 * @returns {string} "42 min" below an hour, "1 u 07 min" from an hour up
 */
export function formatDuration(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} u ${pad2(minutes % 60)} min`;
}
