/**
 * Time periods.
 *
 * A period is the span of listening a grid covers: either one calendar month or
 * an arbitrary range of whole days. Both resolve to the same shape:
 *
 *   { from, to, label, slug, live }
 *
 *   from, to  first and last second, as unix timestamps (inclusive)
 *   label     display text, e.g. "november 2026" or "nov 3 – nov 9, 2026"
 *   slug      file-name-safe form, e.g. "2026-11" or "2026-11-03_2026-11-09"
 *   live      true if the period hasn't ended yet, so its counts can still change
 *
 * All boundaries are local midnights, so a period means what the viewer expects
 * in their own time zone.
 */

const MONTH_NAMES_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const pad = (n) => String(n).padStart(2, '0');

/** A local date as "yyyy-mm-dd", the format <input type="date"> uses. */
export const isoDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** A local date as "yyyy-mm", the format <input type="month"> uses. */
export const isoMonth = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;

/** Parse "yyyy-mm-dd" (or "yyyy-mm") as local midnight on that day. */
function parseLocal(value) {
  const [year, month, day = 1] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
}

const toUnix = (date) => Math.floor(date.getTime() / 1000);

/** The day after `date`, at local midnight. Using setDate keeps daylight saving changes correct. */
function nextDay(date) {
  const next = new Date(date);
  next.setDate(next.getDate() + 1);
  return next;
}

/**
 * One calendar month, from "yyyy-mm".
 *
 * The end is derived from the start of the following month, so month lengths,
 * leap years and daylight saving changes all come out right without special cases.
 */
export function monthPeriod(yearMonth) {
  const start = parseLocal(yearMonth);
  const nextStart = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  return {
    from: toUnix(start),
    to: toUnix(nextStart) - 1,
    label: start.toLocaleDateString('en', { month: 'long', year: 'numeric' }).toLowerCase(),
    slug: yearMonth,
    live: nextStart > new Date(),
  };
}

const shortDay = (date) => `${MONTH_NAMES_SHORT[date.getMonth()]} ${date.getDate()}`;

/**
 * Display text for a range of days, giving the year once when both ends share it:
 * "nov 3, 2026", "nov 3 – dec 14, 2026", "dec 20, 2025 – jan 5, 2026".
 */
function rangeLabel(start, end) {
  if (isoDate(start) === isoDate(end)) return `${shortDay(start)}, ${start.getFullYear()}`;
  if (start.getFullYear() === end.getFullYear()) {
    return `${shortDay(start)} – ${shortDay(end)}, ${end.getFullYear()}`;
  }
  return `${shortDay(start)}, ${start.getFullYear()} – ${shortDay(end)}, ${end.getFullYear()}`;
}

/**
 * A range of whole days, from two "yyyy-mm-dd" dates. Both ends are included:
 * the range runs from midnight at the start of `startDate` to the last second of `endDate`.
 */
export function rangePeriod(startDate, endDate) {
  const start = parseLocal(startDate);
  const end = parseLocal(endDate);
  const after = nextDay(end);
  return {
    from: toUnix(start),
    to: toUnix(after) - 1,
    label: rangeLabel(start, end),
    slug: `${startDate}_${endDate}`,
    live: after > new Date(),
  };
}
