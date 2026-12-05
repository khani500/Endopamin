/** plan_data v2 mapper (sign-off 2, step 1B; freeze A.1, A.2, A.5, A.6 and E.3). Pure; no I/O.
 * Input: a composeServingWeekV1 success result and an explicit calendar. Output: plan_data v2, its
 * canonical encoding and the payload sha256, or a refusal. Nothing is ever defaulted or repaired:
 * any value outside the frozen enums or encoding rules is refused with VALIDATOR_REFUSED (freeze A.2).
 * An exercise with no registry displayName is refused the same way (owner rule, 2026-12-03); the
 * registry name is never used instead.
 * Session time (owner ruling, 2026-12-03): estimatedSeconds = Math.ceil(rawSeconds - 1e-6), so a
 * half-second engine estimate becomes the next whole second and floating noise above an exact whole
 * second is absorbed. Only a non-finite or negative raw value is refused.
 * Full Body (A6) is decided from the day's baseTemplateId only, never from templateId.
 * Calendar placement is enforced for every source with trainingCalendarV1 (design 4.4).
 */
import { createHash } from 'node:crypto';
import { normalizeSessionDurationV3 } from './sessionDurationV3.js';
import { sessionRawSeconds } from './resolvedSlotContract.js';
import { groupContributionFor } from './muscleVolumeGroups.js';
import { getExerciseById } from '../../data/exerciseRegistryIndex.js';
import {
  WEEKDAY_NAMES, calendarDays, conflictCount, minimumConflictCount, defaultCalendar, proposeSchedule,
} from './trainingCalendarV1.js';

export const PLAN_SCHEMA_VERSION_V2 = 2;
/** Allowed (laterality, countBasis) pairs (freeze F17/A2); each field is matched separately. */
export const PLAN_DATA_V2_COUNTING_PAIRS = Object.freeze([
  Object.freeze(['bilateral', 'not_applicable']),
  Object.freeze(['unilateral', 'per_side']),
  Object.freeze(['alternating', 'per_side']),
  Object.freeze(['alternating', 'total']),
]);
export const PLAN_DATA_V2_ENUMS = Object.freeze({
  role: Object.freeze(['primary', 'accessory_compound', 'isolation', 'core']),
  measure: Object.freeze(['reps', 'duration']),
  // Display form of the pairs above; matching never concatenates input values.
  countingContract: Object.freeze(PLAN_DATA_V2_COUNTING_PAIRS.map(([laterality, countBasis]) => laterality + '/' + countBasis)),
  mechanic: Object.freeze(['compound', 'isolation', 'static', 'undetermined']),
  effort: Object.freeze(['target_rir', 'technique_stop']),
  selectedMinutes: Object.freeze([30, 45, 60, 90]),
  calendarSource: Object.freeze(['default', 'user_alternative', 'user_kept']),
});
const FULL_BODY_BASES = Object.freeze(['FB-A', 'FB-B', 'FB-C', 'FB-A-variation', 'FB-B-variation', 'FB-C-variation']);
/** A6 frozen merge table, in tie-break order. */
export const TITLE_MERGE_TABLE = Object.freeze([
  Object.freeze(['Chest', Object.freeze(['chest'])]),
  Object.freeze(['Back', Object.freeze(['back'])]),
  Object.freeze(['Shoulders', Object.freeze(['front_delts', 'side_delts', 'rear_delts'])]),
  Object.freeze(['Quads', Object.freeze(['quadriceps'])]),
  Object.freeze(['Hamstrings', Object.freeze(['hamstrings'])]),
  Object.freeze(['Glutes', Object.freeze(['glutes'])]),
  Object.freeze(['Arms', Object.freeze(['biceps', 'triceps'])]),
  Object.freeze(['Calves', Object.freeze(['calves'])]),
  Object.freeze(['Core', Object.freeze(['abdominals'])]),
]);

class Refusal extends Error {
  constructor(code, reason, where = {}) { super(reason); this.code = code; this.reason = reason; this.where = where; }
}
export const PLAN_DATA_V2_REFUSAL_CODE = 'VALIDATOR_REFUSED';
const refuse = (reason, where) => { throw new Refusal(PLAN_DATA_V2_REFUSAL_CODE, reason, where); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const text = (value) => typeof value === 'string' && value !== '';

// ---- E3 canonical encoding -------------------------------------------------------------------
const byCodePoint = (a, b) => {
  // Code point order equals UTF-8 byte order.
  const left = [...a], right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (diff) return diff;
  }
  return left.length - right.length;
};

function encode(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) refuse('NON_INTEGER_NUMBER');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) refuse('ABSENT_VALUE');
      parts.push(encode(value[i]));
    }
    return '[' + parts.join(',') + ']';
  }
  if (record(value)) {
    return '{' + Object.keys(value).sort(byCodePoint).map((key) => {
      if (value[key] === undefined) refuse('ABSENT_VALUE');
      return JSON.stringify(key) + ':' + encode(value[key]);
    }).join(',') + '}';
  }
  return refuse('UNSUPPORTED_VALUE');
}
const sha256 = (canonicalText) => createHash('sha256').update(canonicalText, 'utf8').digest('hex');

/** E3 canonical encoding: { ok: true, text } or a VALIDATOR_REFUSED refusal. */
export function canonicalEncodePlanDataV2(value) {
  try { return { ok: true, text: encode(value) }; } catch (error) { return asRefusal(error); }
}

// ---- exercises ---------------------------------------------------------------------------------
function intRange(value, reason, minimum) {
  if (!record(value) || !Number.isSafeInteger(value.min) || !Number.isSafeInteger(value.max)
      || value.min < minimum || value.max < value.min) refuse(reason);
  return { min: value.min, max: value.max };
}
function nullOnly(value, reason) {
  if (value !== null) refuse(reason);
  return null;
}
function stringList(value, reason) {
  if (!Array.isArray(value) || value.some((entry) => !text(entry))) refuse(reason);
  return [...value];
}
const allowedCountingPair = (laterality, countBasis) => typeof laterality === 'string' && typeof countBasis === 'string'
  && PLAN_DATA_V2_COUNTING_PAIRS.some(([allowedLaterality, allowedBasis]) =>
    laterality === allowedLaterality && countBasis === allowedBasis);

/** E7 flags (design 3.2), copied from the packet and never defaulted. Legal only: both false; or both
 * true when measure = reps, effort = target_rir, targetRir is set, reps.max = 20 and the packet
 * carries endpoint 'rir_or_ceiling'. A duration exercise can only be both false (the both-true
 * condition requires reps). Anything else is E7_FLAGS_INVALID. */
function e7Flags(packet, reps, targetRir) {
  const { repRangeIsCeiling, stopBeforeRepsMinAllowed } = packet;
  if (typeof repRangeIsCeiling !== 'boolean' || typeof stopBeforeRepsMinAllowed !== 'boolean'
      || repRangeIsCeiling !== stopBeforeRepsMinAllowed) refuse('E7_FLAGS_INVALID');
  if (repRangeIsCeiling && (packet.measure !== 'reps' || packet.effort !== 'target_rir' || targetRir === null
      || reps === null || reps.max !== 20 || packet.endpoint !== 'rir_or_ceiling')) refuse('E7_FLAGS_INVALID');
  return { repRangeIsCeiling, stopBeforeRepsMinAllowed };
}

function mapExercise(slot, position, sessionIndex, lookupExercise) {
  const where = { sessionIndex, position };
  if (!record(slot) || !text(slot.exerciseId)) refuse('INVALID_SLOT', where);
  const packet = slot.resolvedPrescription;
  if (!record(packet) || packet.ok !== true || packet.exerciseId !== slot.exerciseId) refuse('PRESCRIPTION_MISSING', where);
  if (!PLAN_DATA_V2_ENUMS.role.includes(packet.prescriptionRole)) refuse('ROLE_NOT_ALLOWED', where);
  if (!PLAN_DATA_V2_ENUMS.measure.includes(packet.measure)) refuse('MEASURE_NOT_ALLOWED', where);
  if (!allowedCountingPair(packet.laterality, packet.countBasis)) refuse('COUNTING_CONTRACT_NOT_ALLOWED', where);
  if (!PLAN_DATA_V2_ENUMS.mechanic.includes(packet.mechanic)) refuse('MECHANIC_NOT_ALLOWED', where);
  if (!PLAN_DATA_V2_ENUMS.effort.includes(packet.effort)) refuse('EFFORT_NOT_ALLOWED', where);
  if (!Number.isSafeInteger(slot.sets) || slot.sets < 1) refuse('INVALID_SETS', where);
  try {
    const reps = packet.measure === 'reps' ? intRange(packet.reps, 'INVALID_REPS', 1) : nullOnly(packet.reps, 'INVALID_REPS');
    const durationSeconds = packet.measure === 'duration'
      ? intRange(packet.durationSeconds, 'INVALID_DURATION', 1) : nullOnly(packet.durationSeconds, 'INVALID_DURATION');
    const restSeconds = intRange(packet.restSeconds, 'INVALID_REST', 1);
    const targetRir = packet.effort === 'target_rir'
      ? intRange(packet.targetRir, 'INVALID_TARGET_RIR', 0) : nullOnly(packet.targetRir, 'INVALID_TARGET_RIR');
    const { repRangeIsCeiling, stopBeforeRepsMinAllowed } = e7Flags(packet, reps, targetRir);
    const techniqueStops = stringList(packet.techniqueStops, 'INVALID_TECHNIQUE_STOPS');
    const finishCues = stringList(packet.finishCues, 'INVALID_FINISH_CUES');
    const entry = lookupExercise(slot.exerciseId);
    if (!record(entry) || !text(entry.displayName)) refuse('DISPLAY_NAME_MISSING', where);
    return {
      position, exerciseId: slot.exerciseId, name: entry.displayName,
      role: packet.prescriptionRole, measure: packet.measure,
      laterality: packet.laterality, countBasis: packet.countBasis,
      sets: slot.sets, reps, durationSeconds, restSeconds,
      effort: packet.effort, repRangeIsCeiling, stopBeforeRepsMinAllowed, targetRir, techniqueStops, finishCues,
    };
  } catch (error) {
    if (error instanceof Refusal && !Object.keys(error.where).length) error.where = where;
    throw error;
  }
}

// ---- sessions ----------------------------------------------------------------------------------
/** Whole-second session estimate from the engine's raw seconds (owner ruling, 2026-12-03).
 * Refuses only a non-number, non-finite or negative raw value. */
export function estimatedSecondsFromRaw(rawSeconds) {
  if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds) || rawSeconds < 0) {
    return { ok: false, code: PLAN_DATA_V2_REFUSAL_CODE, reason: 'NON_INTEGER_ESTIMATE' };
  }
  // `|| 0` turns a -0 (raw below 1e-6) into 0.
  return { ok: true, estimatedSeconds: Math.ceil(rawSeconds - 1e-6) || 0 };
}

function titleFor(slots, sessionIndex) {
  const credits = TITLE_MERGE_TABLE.map(() => 0);
  for (const [position, slot] of slots.entries()) {
    const contribution = groupContributionFor(slot);
    if (!contribution.ok) refuse('CONTRIBUTION_UNAVAILABLE', { sessionIndex, position });
    TITLE_MERGE_TABLE.forEach(([, groups], index) => {
      const values = groups.map((group) => contribution.groups[group]);
      if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        refuse('CONTRIBUTION_UNAVAILABLE', { sessionIndex, position });
      }
      credits[index] += Math.max(...values);
    });
  }
  const ranked = TITLE_MERGE_TABLE.map((_, index) => index).filter((index) => credits[index] > 0)
    .sort((a, b) => credits[b] - credits[a] || a - b);
  if (!ranked.length) refuse('TITLE_UNAVAILABLE', { sessionIndex });
  return ranked.slice(0, 2).map((index) => TITLE_MERGE_TABLE[index][0]).join(' & ');
}

function mapSession(day, sessionIndex, selectedMinutes, budgetMinutes, lookupExercise) {
  if (!record(day) || !text(day.templateId) || !Array.isArray(day.slots) || !day.slots.length) refuse('INVALID_SESSION', { sessionIndex });
  // A6: the full-body decision reads baseTemplateId only; templateId is never consulted for it.
  if (!text(day.baseTemplateId)) refuse('BASE_TEMPLATE_MISSING', { sessionIndex });
  const exercises = day.slots.map((slot, position) => mapExercise(slot, position, sessionIndex, lookupExercise));
  const fullBody = FULL_BODY_BASES.includes(day.baseTemplateId);
  const title = fullBody ? 'Full Body' : titleFor(day.slots, sessionIndex);
  const raw = sessionRawSeconds(day, budgetMinutes);
  // A non-number here is the timing contract's own refusal object.
  if (typeof raw !== 'number') refuse('TIMING_UNAVAILABLE', { sessionIndex });
  const estimate = estimatedSecondsFromRaw(raw);
  if (!estimate.ok) refuse(estimate.reason, { sessionIndex });
  const estimatedSeconds = estimate.estimatedSeconds;
  const estimatedMinutes = Math.ceil(estimatedSeconds / 60);
  if (estimatedMinutes > budgetMinutes) refuse('OVER_BUDGET', { sessionIndex });
  return {
    sessionIndex, templateId: day.templateId, fullBody, title,
    timing: { selectedMinutes, budgetMinutes, estimatedSeconds, estimatedMinutes, requiredExtensionSeconds: 0 },
    exercises,
  };
}

// ---- calendar ----------------------------------------------------------------------------------
/** Placement rules per source (design 4.4):
 * default: the preferred-set search result (weekdays and rotation);
 * user_kept: the best rotation of the calendar's own weekday set (ties to the smallest k);
 * user_alternative: a weekday set that reaches the global minimum, with its best rotation.
 * Reported conflicts and minimumConflicts must equal the recomputed values for every source. */
function mapCalendar(calendar, days) {
  if (!record(calendar) || !PLAN_DATA_V2_ENUMS.calendarSource.includes(calendar.source)
      || !Array.isArray(calendar.weekdays)) refuse('CALENDAR_INVALID');
  const sorted = [...calendar.weekdays].sort((a, b) => a - b);
  if (sorted.some((day, index) => day !== calendar.weekdays[index])) refuse('CALENDAR_INVALID');
  const counted = conflictCount(days, calendar.weekdays, calendar.rotation);
  const minimum = minimumConflictCount(days);
  if (!counted.ok || !minimum.ok) refuse('CALENDAR_INVALID');
  if (counted.conflicts !== calendar.conflicts || minimum.minimumConflicts !== calendar.minimumConflicts) refuse('CALENDAR_MISMATCH');
  if (calendar.source === 'default') {
    const expected = defaultCalendar(days);
    if (!expected.ok || expected.rotation !== calendar.rotation
        || expected.weekdays.some((day, index) => day !== calendar.weekdays[index])) refuse('CALENDAR_MISMATCH');
  } else {
    // proposeSchedule evaluates the calendar's own set: 'saved' means it reaches the global minimum;
    // either way it reports the set's best rotation with the smallest-k tie-break.
    const own = proposeSchedule(days, calendar.weekdays);
    if (!own.ok) refuse('CALENDAR_INVALID');
    const bestRotation = own.outcome === 'saved' ? own.rotation : own.requested.rotation;
    if (calendar.rotation !== bestRotation) refuse('CALENDAR_ROTATION_NOT_BEST');
    if (calendar.source === 'user_alternative' && own.outcome !== 'saved') refuse('CALENDAR_ALTERNATIVE_NOT_MINIMUM');
  }
  return { weekdays: [...calendar.weekdays], rotation: calendar.rotation, source: calendar.source,
    conflicts: calendar.conflicts, minimumConflicts: calendar.minimumConflicts };
}

function asRefusal(error) {
  if (error instanceof Refusal) return { ok: false, code: error.code, reason: error.reason, ...error.where };
  return { ok: false, code: PLAN_DATA_V2_REFUSAL_CODE, reason: 'MAPPER_ERROR' };
}

/** Binds the mapper to an exercise lookup (used for displayName only). Production uses
 * mapPlanDataV2 below with the registry's getExerciseById; tests may bind a controlled lookup. */
export function createPlanDataMapperV2({ getExerciseById: lookupExercise } = {}) {
  if (typeof lookupExercise !== 'function') throw new TypeError('getExerciseById must be a function');
  /**
   * Initial generation only: scheduleRevision is 1. A schedule edit is applied by the 2C/1D path.
   * @param {{ serving: object, calendar: object }} input
   */
  return function mapPlanData(input) {
    try {
      if (!record(input)) refuse('INVALID_INPUT');
      const { serving, calendar } = input;
      if (!record(serving) || serving.ok !== true || !record(serving.week) || !Array.isArray(serving.week.days)
          || serving.week.days.length < 2 || serving.week.days.length > 6) refuse('INVALID_SERVING_WEEK');
      const selectedMinutes = serving.storedDurationMinutes;
      if (!PLAN_DATA_V2_ENUMS.selectedMinutes.includes(selectedMinutes)) refuse('SELECTED_MINUTES_NOT_ALLOWED');
      const budget = normalizeSessionDurationV3(selectedMinutes);
      if (!budget.ok || serving.week.durationMinutes !== budget.sessionMinutes) refuse('BUDGET_MISMATCH');
      const days = serving.week.days;
      const sessions = days.map((day, index) => mapSession(day, index, selectedMinutes, budget.sessionMinutes, lookupExercise));
      const mappedCalendar = mapCalendar(calendar, days);
      const planData = {
        planSchemaVersion: PLAN_SCHEMA_VERSION_V2,
        source: 'engine_a',
        contentRevision: sha256(encode(sessions)),
        scheduleRevision: 1,
        calendar: mappedCalendar,
        sessions,
        days: calendarDays(sessions.length, mappedCalendar.weekdays, mappedCalendar.rotation),
      };
      if (planData.days.length !== WEEKDAY_NAMES.length) refuse('CALENDAR_INVALID');
      const canonical = encode(planData);
      return { ok: true, planData, canonical, payloadSha256: sha256(canonical) };
    } catch (error) {
      return asRefusal(error);
    }
  };
}

/** mapPlanDataV2({ serving, calendar }) with the registry exercise lookup. */
export const mapPlanDataV2 = createPlanDataMapperV2({ getExerciseById });

/** contentRevision of a sessions array (E4 recheck helper). */
export function contentRevisionV2(sessions) {
  try { return { ok: true, contentRevision: sha256(encode(sessions)) }; } catch (error) { return asRefusal(error); }
}
