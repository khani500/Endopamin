/** Training calendar v1: calendar design v2 section 4 (D-1a). Pure; no I/O.
 * Weekdays: Monday = 0 .. Sunday = 6. A session is heavy when its final content holds an SQ or HG
 * structural_primary (4.2). Conflicts are counted on the cyclic week, including Sunday to Monday.
 * Only cyclic rotations of the session order are used (4.4 step 1): session ((i + k) mod n) goes to
 * the i-th weekday of the sorted set. This module never changes sessions, their order or any revision.
 * Tie-break reading of 4.4 step 3: "the days that differ" are the weekdays of W' that are not in W,
 * the same days counted by "fewest weekdays different from W".
 */
export const WEEKDAY_NAMES = Object.freeze(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
export const PREFERRED_WEEKDAYS = Object.freeze({
  2: Object.freeze([0, 3]),
  3: Object.freeze([0, 2, 4]),
  4: Object.freeze([0, 1, 3, 4]),
  5: Object.freeze([0, 1, 3, 4, 5]),
  6: Object.freeze([0, 1, 2, 3, 4, 5]),
});

const HEAVY_PATTERNS = ['SQ', 'HG'];
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => ({ ok: false, code: 'SCHEDULE_INVALID' });

/** true/false for a valid session, null for an unreadable one. */
export function isHeavySession(session) {
  if (!record(session) || !Array.isArray(session.slots)) return null;
  let heavy = false;
  for (const slot of session.slots) {
    if (!record(slot) || !record(slot.slotKind)) return null;
    if (slot.slotKind.intent === 'structural_primary' && HEAVY_PATTERNS.includes(slot.slotKind.pattern)) heavy = true;
  }
  return heavy;
}

function heavyFlags(sessions) {
  if (!Array.isArray(sessions) || sessions.length < 2 || sessions.length > 6) return null;
  const flags = sessions.map(isHeavySession);
  return flags.includes(null) ? null : flags;
}

function normalizeWeekdays(weekdays, n) {
  if (!Array.isArray(weekdays) || weekdays.length !== n) return null;
  if (!weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) return null;
  if (new Set(weekdays).size !== n) return null;
  return [...weekdays].sort((a, b) => a - b);
}

function conflictsOf(flags, weekdays, rotation) {
  const n = flags.length;
  const heavyOn = Array(7).fill(false);
  weekdays.forEach((day, i) => { heavyOn[day] = flags[(i + rotation) % n]; });
  let count = 0;
  for (let day = 0; day < 7; day++) if (heavyOn[day] && heavyOn[(day + 1) % 7]) count++;
  return count;
}

function bestRotation(flags, weekdays) {
  let best = null;
  for (let rotation = 0; rotation < flags.length; rotation++) {
    const conflicts = conflictsOf(flags, weekdays, rotation);
    if (best === null || conflicts < best.conflicts) best = { rotation, conflicts };
  }
  return best;
}

function weekdaySets(n) {
  const sets = [];
  const walk = (start, chosen) => {
    if (chosen.length === n) { sets.push(chosen); return; }
    for (let day = start; day < 7; day++) walk(day + 1, [...chosen, day]);
  };
  walk(0, []);
  return sets;
}

const compareLists = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

function search(flags, requested) {
  const scored = weekdaySets(flags.length).map((weekdays) => ({ weekdays, ...bestRotation(flags, weekdays) }));
  const minimumConflicts = Math.min(...scored.map((entry) => entry.conflicts));
  const own = { weekdays: requested, ...bestRotation(flags, requested) };
  if (own.conflicts === minimumConflicts) return { minimumConflicts, own, alternative: null };
  const added = (weekdays) => weekdays.filter((day) => !requested.includes(day));
  const alternative = scored.filter((entry) => entry.conflicts === minimumConflicts).sort((a, b) =>
    added(a.weekdays).length - added(b.weekdays).length
    || added(a.weekdays).reduce((sum, day) => sum + day, 0) - added(b.weekdays).reduce((sum, day) => sum + day, 0)
    || compareLists(a.weekdays, b.weekdays))[0];
  return { minimumConflicts, own, alternative };
}

const placement = ({ weekdays, rotation, conflicts }) => ({ weekdays: [...weekdays], rotation, conflicts });

/** Conflict count of one explicit placement. */
export function conflictCount(sessions, weekdays, rotation) {
  const flags = heavyFlags(sessions);
  if (!flags) return invalid();
  const days = normalizeWeekdays(weekdays, flags.length);
  if (!days || !Number.isInteger(rotation) || rotation < 0 || rotation >= flags.length) return invalid();
  return { ok: true, conflicts: conflictsOf(flags, days, rotation) };
}

/** Minimum conflict count over all weekday sets of size n and all rotations. */
export function minimumConflictCount(sessions) {
  const flags = heavyFlags(sessions);
  if (!flags) return invalid();
  return { ok: true, minimumConflicts: search(flags, [...PREFERRED_WEEKDAYS[flags.length]]).minimumConflicts };
}

/** Default schedule (4.3): the 4.4 search started from the preferred set for n. */
export function defaultCalendar(sessions) {
  const flags = heavyFlags(sessions);
  if (!flags) return invalid();
  const found = search(flags, [...PREFERRED_WEEKDAYS[flags.length]]);
  const chosen = found.alternative ?? found.own;
  return { ok: true, ...placement(chosen), minimumConflicts: found.minimumConflicts, source: 'default' };
}

/** A user's weekday choice under D-1a: 'saved' when it reaches the minimum, otherwise an 'offer'
 * of the nearest minimum set first, with the user's own choice kept as 'requested'. */
export function proposeSchedule(sessions, weekdays) {
  const flags = heavyFlags(sessions);
  if (!flags) return invalid();
  const requested = normalizeWeekdays(weekdays, flags.length);
  if (!requested) return invalid();
  const found = search(flags, requested);
  if (!found.alternative) return { ok: true, outcome: 'saved', ...placement(found.own), minimumConflicts: found.minimumConflicts };
  return { ok: true, outcome: 'offer', offered: placement(found.alternative), requested: placement(found.own),
    minimumConflicts: found.minimumConflicts };
}

/** The 7 plan days, Monday to Sunday, for n sessions on sorted weekdays with a rotation. */
export function calendarDays(n, weekdays, rotation) {
  const sessionByDay = new Map(weekdays.map((day, i) => [day, (i + rotation) % n]));
  return WEEKDAY_NAMES.map((name, day) => sessionByDay.has(day)
    ? { day: name, type: 'training', sessionIndex: sessionByDay.get(day) }
    : { day: name, type: 'rest', sessionIndex: null });
}
