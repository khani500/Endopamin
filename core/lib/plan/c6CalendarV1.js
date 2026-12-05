/** C6 calendar (calendar design v2 sections 4.2-4.4, D-1a; C6 design rules 33 and 35). Pure.
 * Weekdays: Monday = 0 .. Sunday = 6. Heavy flags come from the final session content only.
 * Conflicts are counted on the cyclic week including Sunday to Monday. Only cyclic rotations of the
 * session order are used: session (i + k) mod n goes to the i-th weekday of the sorted set; ties go to
 * the smallest k. m* is the minimum over all C(7, n) weekday sets. W' (alternative): fewest weekdays
 * added relative to W, then the lowest sum of the added weekdays, then the lexicographically smallest list. */
import { CALENDAR } from './c6PolicyDataV1.js';

const WEEK = CALENDAR.weekdayNames.length;

/** Heavy flag per session from validated slot kinds: an SQ or HG structural primary. */
export function heavyFlagsC6(kindsByDay) {
  return kindsByDay.map((kinds) => kinds.some((kind) =>
    kind.intent === CALENDAR.heavyIntent && CALENDAR.heavyPatterns.includes(kind.pattern)));
}

export function conflictCountC6(heavy, weekdays, rotation) {
  const n = heavy.length;
  const heavyOn = new Array(WEEK).fill(false);
  weekdays.forEach((day, i) => { heavyOn[day] = heavy[(i + rotation) % n]; });
  let conflicts = 0;
  for (let day = 0; day < WEEK; day++) if (heavyOn[day] && heavyOn[(day + 1) % WEEK]) conflicts++;
  return conflicts;
}

export function bestRotationC6(heavy, weekdays) {
  let best = null;
  for (let rotation = 0; rotation < heavy.length; rotation++) {
    const conflicts = conflictCountC6(heavy, weekdays, rotation);
    if (best === null || conflicts < best.conflicts) best = { rotation, conflicts };
  }
  return best;
}

/** All weekday sets of size n, each sorted, in lexicographic order. */
export function weekdaySetsC6(n) {
  const sets = [];
  const extend = (start, chosen) => {
    if (chosen.length === n) { sets.push(chosen); return; }
    for (let day = start; day < WEEK; day++) extend(day + 1, [...chosen, day]);
  };
  extend(0, []);
  return sets;
}

const lexicographic = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

/** The 4.4 search from a sorted weekday set W: m*, W's best rotation, and W' when W misses m*. */
export function scheduleSearchC6(heavy, requested) {
  const scored = weekdaySetsC6(heavy.length).map((weekdays) => ({ weekdays, ...bestRotationC6(heavy, weekdays) }));
  const minimumConflicts = Math.min(...scored.map((entry) => entry.conflicts));
  const own = { weekdays: [...requested], ...bestRotationC6(heavy, requested) };
  if (own.conflicts === minimumConflicts) return { minimumConflicts, own, alternative: null };
  const added = (weekdays) => weekdays.filter((day) => !requested.includes(day));
  const sum = (days) => days.reduce((total, day) => total + day, 0);
  const candidates = scored.filter((entry) => entry.conflicts === minimumConflicts);
  candidates.sort((a, b) => added(a.weekdays).length - added(b.weekdays).length
    || sum(added(a.weekdays)) - sum(added(b.weekdays)) || lexicographic(a.weekdays, b.weekdays));
  const pick = candidates[0];
  return { minimumConflicts, own, alternative: { weekdays: [...pick.weekdays], rotation: pick.rotation, conflicts: pick.conflicts } };
}

/** Default schedule: the search from the preferred set for n. */
export function defaultCalendarC6(heavy) {
  const preferred = CALENDAR.preferredWeekdays[heavy.length];
  const found = scheduleSearchC6(heavy, [...preferred]);
  const chosen = found.alternative ?? found.own;
  return { weekdays: [...chosen.weekdays], rotation: chosen.rotation, conflicts: chosen.conflicts, minimumConflicts: found.minimumConflicts };
}

/** Requested weekdays: exactly n unique integers in 0..6 (sorted copy), or null. */
export function requestedWeekdaysC6(value, n) {
  if (!Array.isArray(value) || value.length !== n) return null;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i) || !Number.isInteger(value[i]) || value[i] < 0 || value[i] >= WEEK) return null;
  }
  if (new Set(value).size !== n) return null;
  return [...value].sort((a, b) => a - b);
}

/** The seven plan days, Monday to Sunday. */
export function calendarDaysC6(n, weekdays, rotation) {
  const sessionOn = new Map(weekdays.map((day, i) => [day, (i + rotation) % n]));
  return CALENDAR.weekdayNames.map((name, day) => (sessionOn.has(day)
    ? { day: name, type: CALENDAR.dayTypes.training, sessionIndex: sessionOn.get(day) }
    : { day: name, type: CALENDAR.dayTypes.rest, sessionIndex: null }));
}
