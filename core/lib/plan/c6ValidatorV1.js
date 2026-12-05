/** C6 independent validator v1 (sign-off 2 step 1C; design v2 sections 5-8). Pure; no I/O.
 * validateEngineAPlan checks one Engine A week and its plan_data v2 bytes against the stored profile
 * and returns { ok: true, validatorVersion, contentRevision, payloadSha256 } or a refusal
 * { ok: false, code: 'VALIDATOR_REFUSED', reason, reasons } with every rule of design section 6
 * evaluated and reported in that order (reason = the first). Any thrown error is VALIDATOR_ERROR.
 * C6 never reads eligibility ids, roster, pins, publication metadata, verdict, status, coverage,
 * limitations, notes, slotPriority, slotPriorityRequired, split or producer flags. day.rawSeconds is
 * read only as an assertion (design 3.1); movedFrom only as a claim (rule 7).
 * Shared data comes only through the bindings of design 4.1. The registry is read once, at factory
 * creation, into a private deep-frozen projection; the shared objects are never read again.
 */
import { EXERCISE_REGISTRY, getExerciseById } from '../../data/exerciseRegistryIndex.js';
import {
  getReviewedPrescriptionInputs, getReviewedDeltHeadMapping, REVIEWED_PRESCRIPTION_INPUTS_VERSION, REVIEWED_PRESCRIPTION_INPUTS_SOURCES,
} from './reviewedPrescriptionInputs.js';
import {
  SCOPE, DURATION, TIMING, DELIVERY, SLOT_KINDS, PLAN_DATA, A1, OPTIONAL_SLOT_KINDS,
} from './c6PolicyDataV1.js';
import { resolveEquipmentTokensC6, equipmentCheckC6 } from './c6EquipmentV1.js';
import {
  createC6PrescriptionV1, slotKindC6, sameKindC6, enumViolationsC6, packetContractViolationsC6, deepEqualC6, slotSecondsC6,
} from './c6PrescriptionV1.js';
import {
  notEligibleCheckC6, createPoolsC6, templateDaysC6, coverageC6, contributionC6, bandC6, criterionC6, creditedShortfallC6,
  sessionPrimaryDoublesC6, accessoryDoseC6, rule7C6, recoveryCountsC6,
} from './c6WeekRulesV1.js';
import {
  heavyFlagsC6, bestRotationC6, defaultCalendarC6, scheduleSearchC6, requestedWeekdaysC6, calendarDaysC6,
} from './c6CalendarV1.js';
import {
  canonicalCheckC6, canonicalEncodeC6, sha256HexC6, sessionTitleC6, expectedExerciseC6, expectedSessionC6, expectedPlanDataC6,
  firstDifferenceC6, estimateFromRawC6,
} from './c6PayloadV1.js';

export const C6_VALIDATOR_VERSION = 'c6-validator.v1';
export const C6_REFUSAL_CODE = 'VALIDATOR_REFUSED';
/** Closed reason list (design section 8), in rule order; VALIDATOR_ERROR last. */
export const C6_REASON_CODES = Object.freeze([
  'INPUT_INVALID', 'OUT_OF_STAGE_SCOPE', 'EQUIPMENT_INVALID', 'PROFILE_WEEK_MISMATCH', 'EXTENSION_PRESENT',
  'TEMPLATE_MISMATCH', 'SLOT_STRUCTURE_INVALID', 'SESSION_FLOOR_NOT_MET', 'DUPLICATE_IN_SESSION',
  'UNKNOWN_EXERCISE', 'NOT_ELIGIBLE', 'EQUIPMENT_NOT_OWNED', 'BEGINNER_ACCESS', 'PRESCRIPTION_UNRESOLVED',
  'ENUM_NOT_ALLOWED', 'SETS_OUT_OF_RANGE', 'PACKET_MISMATCH', 'TIMING_MISMATCH', 'SESSION_OVER_BUDGET',
  'COVERAGE_UNMET', 'COVERAGE_NOT_EXECUTABLE', 'MAIN_LIFTS_SESSION', 'CALVES', 'LATERAL_DELTS', 'CORE', 'RULE7',
  'RECOVERY_ORDER', 'CRITERION_FAILED', 'DISPLAY_NAME_MISSING', 'TITLE_UNAVAILABLE', 'PAYLOAD_NOT_CANONICAL',
  'PAYLOAD_MISMATCH', 'CALENDAR_INVALID', 'SCHEDULE_BINDING_INVALID', 'VALIDATOR_ERROR',
]);
const OPERATIONS = Object.freeze(['generate', 'schedule_edit']);
const CHOICES = Object.freeze(['requested', 'offered']);

const plainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const present = (record, key) => Object.hasOwn(record, key) && record[key] !== undefined;
const nonEmptyText = (value) => typeof value === 'string' && value !== '';

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** Design 4.1: the only registry fields C6 reads, copied once and frozen. */
function projectRecord(record) {
  const copy = (key) => (Object.hasOwn(record, key) ? structuredClone(record[key]) : undefined);
  return deepFreeze({
    id: record.id,
    displayName: copy('displayName'),
    planEligibility: copy('planEligibility'),
    planPolicyStatus: plainRecord(record.planPolicy) ? structuredClone(record.planPolicy.status) : undefined,
    primaryPattern: copy('primaryPattern'),
    primaryFamilyId: copy('primaryFamilyId'),
    componentFamilyIds: copy('componentFamilyIds'),
    classificationReviewStatus: plainRecord(record.classification) ? structuredClone(record.classification.reviewStatus) : undefined,
    isHybrid: copy('isHybrid'),
    resolverDefaultEligible: copy('resolverDefaultEligible'),
    minSkillTier: copy('minSkillTier'),
    requiresSupervision: copy('requiresSupervision'),
    landingSkillRequired: copy('landingSkillRequired'),
    exerciseType: copy('exerciseType'),
    equipment: copy('equipment'),
    primaryMuscles: copy('primaryMuscles'),
    secondaryMuscles: copy('secondaryMuscles'),
  });
}

// ---- reason collection ---------------------------------------------------------------------------
function createReasons() {
  const byCode = new Map(C6_REASON_CODES.map((code) => [code, []]));
  return {
    add(code, location = {}) {
      if (!byCode.has(code)) throw new Error('C6_UNKNOWN_REASON_CODE');
      byCode.get(code).push({ reason: code, ...location });
    },
    has(code) { return byCode.get(code).length > 0; },
    list() { return C6_REASON_CODES.flatMap((code) => byCode.get(code)); },
  };
}
const refusal = (reasons) => ({ ok: false, code: C6_REFUSAL_CODE, reason: reasons[0].reason, reasons });
const errorResult = () => refusal([{ reason: 'VALIDATOR_ERROR' }]);

// ---- rule 1: input shape -------------------------------------------------------------------------
function weekShapeProblem(week) {
  if (!plainRecord(week)) return 'week';
  if (!Array.isArray(week.days)) return 'week.days';
  for (const day of week.days) {
    if (!plainRecord(day) || !Array.isArray(day.slots) || !day.slots.every(plainRecord)) return 'week.days';
  }
  return null;
}
function profileShapeProblem(profile) {
  if (!plainRecord(profile)) return 'profile';
  for (const key of ['equipmentBucket', 'equipmentExtras', 'tier', 'goal', 'daysPerWeek', 'storedDurationMinutes']) {
    if (!Object.hasOwn(profile, key)) return 'profile.' + key;
  }
  if (typeof profile.tier !== 'string') return 'profile.tier';
  if (typeof profile.goal !== 'string') return 'profile.goal';
  if (typeof profile.daysPerWeek !== 'number') return 'profile.daysPerWeek';
  if (typeof profile.storedDurationMinutes !== 'number') return 'profile.storedDurationMinutes';
  return null;
}
function inputShapeProblem(input) {
  if (!plainRecord(input)) return 'input';
  if (!OPERATIONS.includes(input.operation)) return 'operation';
  const profileProblem = profileShapeProblem(input.profile);
  if (profileProblem) return profileProblem;
  const weekProblem = weekShapeProblem(input.week);
  if (weekProblem) return weekProblem;
  if (typeof input.planDataCanonical !== 'string') return 'planDataCanonical';
  if (input.operation === 'generate') {
    if (present(input, 'previousPlanDataCanonical')) return 'previousPlanDataCanonical';
    if (present(input, 'scheduleChoice')) return 'scheduleChoice';
  } else {
    if (typeof input.previousPlanDataCanonical !== 'string') return 'previousPlanDataCanonical';
    if (!plainRecord(input.scheduleChoice) || !Object.hasOwn(input.scheduleChoice, 'requestedWeekdays')
        || !CHOICES.includes(input.scheduleChoice.choice)) return 'scheduleChoice';
  }
  return null;
}

// ---- rule 34: the previous payload of a schedule edit (design 3.3) ------------------------------
const validPreviousRevision = (revision) => Number.isSafeInteger(revision) && revision >= 1 && Number.isSafeInteger(revision + 1);

/**
 * The previous payload's calendar { weekdays, rotation, source, conflicts, minimumConflicts } when it passes the
 * calendar and days checks a new payload must pass (rules 33 and 35), else null: weekdays are n unique sorted
 * integers in 0..6, rotation is in 0..n-1, source is a closed calendar source, all seven days entries equal the
 * days recomputed from that calendar, revision 1 goes with source default and a later revision with a user
 * source. Values that depend on the session content (default placement, best rotation, m*) are checked only
 * when the previous sessions are C6's own sessions; otherwise SESSIONS_CHANGED already refuses.
 */
function previousCalendarC6(previous, n, heavy, sessionsBound) {
  const calendar = previous.calendar;
  if (!plainRecord(calendar)) return null;
  const weekdays = requestedWeekdaysC6(calendar.weekdays, n);
  if (weekdays === null || canonicalEncodeC6(weekdays) !== canonicalEncodeC6(calendar.weekdays)) return null;
  const { rotation, source, conflicts, minimumConflicts } = calendar;
  if (!Number.isSafeInteger(rotation) || rotation < 0 || rotation >= n) return null;
  if (!Object.values(PLAN_DATA.calendarSources).includes(source)) return null;
  if (!Number.isSafeInteger(conflicts) || !Number.isSafeInteger(minimumConflicts)) return null;
  if (!Array.isArray(previous.days) || canonicalEncodeC6(previous.days) !== canonicalEncodeC6(calendarDaysC6(n, weekdays, rotation))) return null;
  if (validPreviousRevision(previous.scheduleRevision)
      && (previous.scheduleRevision === PLAN_DATA.firstScheduleRevision) !== (source === PLAN_DATA.calendarSources.default)) return null;
  if (sessionsBound && heavy) {
    const found = defaultCalendarC6(heavy);
    if (minimumConflicts !== found.minimumConflicts) return null;
    if (source === PLAN_DATA.calendarSources.default) {
      if (canonicalEncodeC6(weekdays) !== canonicalEncodeC6(found.weekdays) || rotation !== found.rotation || conflicts !== found.conflicts) return null;
    } else {
      const best = bestRotationC6(heavy, weekdays);
      if (rotation !== best.rotation || conflicts !== best.conflicts) return null;
      if (source === PLAN_DATA.calendarSources.alternative && conflicts !== found.minimumConflicts) return null;
    }
  }
  return { weekdays, rotation, source, conflicts, minimumConflicts };
}

// ---- factory -------------------------------------------------------------------------------------
export function createC6ValidatorV1({ getExerciseById: lookupExercise, getReviewedPrescriptionInputs: lookupReviewed,
  getReviewedDeltHeadMapping: lookupDeltHeads, registry } = {}) {
  if (typeof lookupExercise !== 'function' || typeof lookupReviewed !== 'function' || typeof lookupDeltHeads !== 'function'
      || !Array.isArray(registry)) throw new TypeError('createC6ValidatorV1 needs getExerciseById, getReviewedPrescriptionInputs, getReviewedDeltHeadMapping and registry');
  const projection = new Map();
  for (const entry of registry) {
    if (!plainRecord(entry) || !nonEmptyText(entry.id) || projection.has(entry.id)) continue;
    const record = lookupExercise(entry.id);
    if (plainRecord(record) && record.id === entry.id) projection.set(entry.id, projectRecord(record));
  }
  const records = Object.freeze([...projection.values()]);
  const reviewedVersion = REVIEWED_PRESCRIPTION_INPUTS_VERSION;
  const reviewedSources = deepFreeze(structuredClone(REVIEWED_PRESCRIPTION_INPUTS_SOURCES));

  /** Context from raw stored profile values (scope already checked by the caller). */
  function contextFor(profile, tokens) {
    const budgetMinutes = DURATION.storedToBudgetMinutes[profile.storedDurationMinutes];
    return {
      goal: profile.goal, tier: profile.tier, daysPerWeek: profile.daysPerWeek,
      storedMinutes: profile.storedDurationMinutes, budgetMinutes,
      mode: DURATION.policyByBudgetMinutes[budgetMinutes].mode,
      warmupSeconds: DURATION.policyByBudgetMinutes[budgetMinutes].warmupSeconds,
      tokens,
    };
  }

  // ---- week analysis (shared by validation and diagnostics) ----------------------------------------
  function analyzeWeek(ctx, week) {
    const prescription = createC6PrescriptionV1({ getReviewedPrescriptionInputs: lookupReviewed,
      reviewedInputsVersion: reviewedVersion, reviewedInputsSources: reviewedSources });
    const candidatesFor = createPoolsC6({ records, prescription, tokens: ctx.tokens, goal: ctx.goal, tier: ctx.tier, mode: ctx.mode });
    const standard = ctx.mode === SCOPE.mode;
    const template = standard ? templateDaysC6(ctx.daysPerWeek, candidatesFor, prescription.reviewedFor) : null;
    const n = week.days.length;
    const days = week.days.map((day, dayIndex) => {
      const seen = new Set();
      const slots = day.slots.map((slot, slotIndex) => {
        const info = { dayIndex, slotIndex, exerciseId: nonEmptyText(slot.exerciseId) ? slot.exerciseId : null,
          kind: slotKindC6(slot.slotKind), structure: [], originKey: null, record: null, notEligible: null,
          equipment: null, beginnerOk: null, packet: null, resolveReason: null, enumViolations: [], setsInRange: null,
          packetEqual: null, contractViolations: [], seconds: null, sets: slot.sets, duplicate: false, slot };
        // Rule 7.
        if (!info.kind) info.structure.push('SLOT_KIND_SCHEMA');
        if (slot.mode !== ctx.mode) info.structure.push('MODE');
        if (!(slot.setType === undefined || slot.setType === SLOT_KINDS.workingSetType)) info.structure.push('SET_TYPE');
        const movedFromValid = (claim) => plainRecord(claim) && Reflect.ownKeys(claim).length === 2
          && Number.isSafeInteger(claim.dayIndex) && claim.dayIndex >= 0 && claim.dayIndex < n && claim.dayIndex !== dayIndex
          && (template === null || claim.templateId === template[claim.dayIndex].templateId);
        const hasMovedFrom = present(slot, 'movedFrom');
        if (hasMovedFrom && !movedFromValid(slot.movedFrom)) info.structure.push('MOVED_FROM');
        if (slot.source === SLOT_KINDS.slotSources.authored) {
          if (slot.pattern !== info.kind?.pattern || slot.intent !== info.kind?.intent
              || (Object.hasOwn(slot, 'accessoryKind') && slot.accessoryKind !== info.kind?.accessoryKind)) info.structure.push('AUTHORED_KIND_FIELDS');
          if (template !== null && !info.structure.includes('MOVED_FROM')) {
            const origin = hasMovedFrom ? slot.movedFrom.dayIndex : dayIndex;
            const authored = template[origin].authored;
            if (!Number.isSafeInteger(slot.templateSlotIndex) || slot.templateSlotIndex < 0 || slot.templateSlotIndex >= authored.length) {
              info.structure.push('TEMPLATE_SLOT_INDEX');
            } else {
              const expected = authored[slot.templateSlotIndex];
              if (!info.kind || !sameKindC6(info.kind, expected.kind)) info.structure.push('ORIGIN_KIND');
              if ((slot.variation === true) !== expected.variation || (slot.variation !== undefined && slot.variation !== true)) {
                info.structure.push('ORIGIN_VARIATION');
              }
              info.originKey = origin + ':' + slot.templateSlotIndex;
            }
          }
        } else if (slot.source === SLOT_KINDS.slotSources.optional) {
          if (['pattern', 'intent', 'templateSlotIndex'].some((key) => Object.hasOwn(slot, key))) info.structure.push('OPTIONAL_AUTHORED_FIELDS');
          if (!info.kind || !OPTIONAL_SLOT_KINDS.some((kind) => sameKindC6(kind, info.kind))) info.structure.push('OPTIONAL_KIND');
        } else {
          info.structure.push('SOURCE');
        }
        // Rule 9.
        if (info.exerciseId !== null) {
          if (seen.has(info.exerciseId)) info.duplicate = true;
          seen.add(info.exerciseId);
        }
        // Rules 10-18.
        info.record = info.exerciseId === null ? null : projection.get(info.exerciseId) ?? null;
        if (info.record) {
          info.notEligible = notEligibleCheckC6(info.record, ctx.tier);
          info.equipment = equipmentCheckC6(info.record.equipment, ctx.tokens);
          info.beginnerOk = prescription.beginnerAccessAllowed(info.exerciseId, ctx.tier);
          if (info.kind) {
            const resolved = prescription.resolve(info.exerciseId, info.kind, ctx.goal, ctx.tier, ctx.mode);
            if (resolved.ok) info.packet = resolved.packet;
            else info.resolveReason = resolved.reason;
          }
        }
        if (info.packet) {
          const packet = info.packet;
          info.enumViolations = enumViolationsC6(packet);
          info.setsInRange = Number.isSafeInteger(slot.sets) && slot.sets >= packet.sets.min && slot.sets <= packet.sets.max;
          info.packetEqual = deepEqualC6(slot.resolvedPrescription, packet);
          info.contractViolations = packetContractViolationsC6(packet);
          info.seconds = slotSecondsC6(packet, slot.sets);
        }
        return info;
      });
      return { dayIndex, day, slots };
    });
    // Rule 7: each (origin day, templateSlotIndex) at most once in the whole week.
    const origins = new Set();
    let capacity = 0;
    for (const day of days) for (const info of day.slots) {
      if (info.originKey === null) continue;
      if (origins.has(info.originKey)) { info.structure.push('ORIGIN_DUPLICATE'); continue; }
      origins.add(info.originKey);
      if (!info.structure.some((check) => ['MOVED_FROM', 'AUTHORED_KIND_FIELDS', 'ORIGIN_KIND', 'ORIGIN_VARIATION'].includes(check))) capacity++;
    }
    const allSlots = days.flatMap((day) => day.slots);
    const kindsKnown = allSlots.every((info) => info.kind !== null);
    const contentComputable = allSlots.every((info) => info.kind && info.record && info.packet
      && Number.isSafeInteger(info.sets) && info.sets >= 1);
    const heavy = kindsKnown && n >= 2 ? heavyFlagsC6(days.map((day) => day.slots.map((info) => info.kind))) : null;
    // Rule 18: C6 raw seconds per day, warm-up once, slot order.
    const rawByDay = days.map((day) => {
      if (!day.slots.every((info) => info.seconds !== null)) return null;
      let seconds = ctx.warmupSeconds;
      for (const info of day.slots) seconds += info.seconds;
      return seconds;
    });
    const analysis = { ctx, standard, template, days, capacity, kindsKnown, contentComputable, heavy, rawByDay,
      prescription, candidatesFor, coverage: null, contributions: null, criterion: null, titles: null };
    if (contentComputable) {
      if (standard) {
        analysis.coverage = coverageC6({
          days: days.map((day) => ({ slots: day.slots.map((info) => ({ kind: info.kind, role: info.packet.prescriptionRole,
            record: info.record, reviewed: prescription.reviewedFor(info.exerciseId) })) })),
          capacity, mode: ctx.mode, templateDays: template, candidatesFor, reviewedFor: prescription.reviewedFor,
        });
      }
      analysis.contributions = days.map((day) => day.slots.map((info) =>
        contributionC6(info.record, info.sets, lookupDeltHeads(info.exerciseId))));
      const { band, weeklyMinutes } = bandC6(ctx.daysPerWeek, ctx.budgetMinutes);
      analysis.band = band;
      analysis.weeklyMinutes = weeklyMinutes;
      analysis.criterion = criterionC6({ band, goal: ctx.goal, tier: ctx.tier,
        slots: days.flatMap((day, d) => day.slots.map((info, s) => ({ groups: analysis.contributions[d][s], sets: info.sets }))) });
      analysis.titles = days.map((day, d) => sessionTitleC6(analysis.contributions[d]));
    }
    return analysis;
  }

  // ---- rules 6-30 (shared by validation and diagnostics) -------------------------------------------
  function weekReasons(analysis, reasons) {
    const { ctx, template, days, coverage, criterion, heavy } = analysis;
    // Rule 6.
    if (template) {
      days.forEach(({ day, dayIndex }) => {
        if (day.templateId !== template[dayIndex].templateId) reasons.add('TEMPLATE_MISMATCH', { dayIndex, field: 'templateId' });
        if (day.baseTemplateId !== template[dayIndex].baseTemplateId) reasons.add('TEMPLATE_MISMATCH', { dayIndex, field: 'baseTemplateId' });
      });
    }
    const perSlot = (code, test, detail = () => ({})) => {
      for (const day of days) for (const info of day.slots) {
        if (test(info)) reasons.add(code, { dayIndex: info.dayIndex, slotIndex: info.slotIndex, ...detail(info) });
      }
    };
    perSlot('SLOT_STRUCTURE_INVALID', (info) => info.structure.length > 0, (info) => ({ check: info.structure[0] }));
    for (const { day, dayIndex } of days) {
      if (day.slots.length < DELIVERY.minMainExercises) reasons.add('SESSION_FLOOR_NOT_MET', { dayIndex, slotCount: day.slots.length });
    }
    perSlot('DUPLICATE_IN_SESSION', (info) => info.duplicate);
    perSlot('UNKNOWN_EXERCISE', (info) => info.record === null);
    perSlot('NOT_ELIGIBLE', (info) => info.record !== null && info.notEligible !== null, (info) => ({ check: info.notEligible }));
    perSlot('EQUIPMENT_NOT_OWNED', (info) => info.record !== null && !info.equipment.ok, (info) => ({ check: info.equipment.reason }));
    perSlot('BEGINNER_ACCESS', (info) => info.record !== null && info.beginnerOk === false);
    perSlot('PRESCRIPTION_UNRESOLVED', (info) => info.record !== null && info.kind !== null && info.packet === null,
      (info) => ({ check: info.resolveReason }));
    perSlot('ENUM_NOT_ALLOWED', (info) => info.enumViolations.length > 0, (info) => ({ check: info.enumViolations[0] }));
    perSlot('SETS_OUT_OF_RANGE', (info) => info.packet !== null && !info.setsInRange);
    perSlot('PACKET_MISMATCH', (info) => info.packet !== null && (!info.packetEqual || info.contractViolations.length > 0),
      (info) => ({ check: !info.packetEqual ? 'PACKET_NOT_EQUAL' : 'CONTRACT_' + info.contractViolations[0] }));
    // Rules 18-19.
    const budgetSeconds = ctx.budgetMinutes * TIMING.secondsPerMinute;
    analysis.rawByDay.forEach((raw, dayIndex) => {
      if (raw === null) return;
      const asserted = days[dayIndex].day.rawSeconds;
      if (typeof asserted !== 'number' || !Number.isFinite(asserted) || asserted !== raw) reasons.add('TIMING_MISMATCH', { dayIndex });
    });
    analysis.rawByDay.forEach((raw, dayIndex) => {
      if (raw === null) return;
      const { estimatedMinutes } = estimateFromRawC6(raw);
      if (raw > budgetSeconds + TIMING.rawSecondsEpsilon || estimatedMinutes > ctx.budgetMinutes) {
        reasons.add('SESSION_OVER_BUDGET', { dayIndex, items: raw > budgetSeconds + TIMING.rawSecondsEpsilon
          ? [{ key: `s4:sessionTimeCap:OVER_BUDGET:day${dayIndex}`, measure: raw - budgetSeconds }] : [] });
      }
    });
    if (!analysis.contentComputable) return;
    // Rules 20-21.
    if (coverage) {
      for (const [key, requirement] of Object.entries(coverage.requirements)) {
        if (!requirement.required || requirement.achieved >= requirement.target) continue;
        const measure = requirement.target - requirement.achieved;
        const items = [{ key: `s4:structuralCoverage:UNMET:${key}`, measure },
          ...(A1.nonMainLiftKeys.includes(key) ? [] : [{ key: `s4:mainLiftsWeek:UNMET:${key}`, measure }])];
        const location = { key, target: requirement.target, achieved: requirement.achieved, measure, items };
        reasons.add(requirement.executable ? 'COVERAGE_UNMET' : 'COVERAGE_NOT_EXECUTABLE', location);
      }
    }
    // Rule 22.
    const kindsByDay = days.map((day) => day.slots.map((info) => info.kind));
    for (const double of sessionPrimaryDoublesC6(kindsByDay)) {
      reasons.add('MAIN_LIFTS_SESSION', { ...double,
        items: [{ key: `s4:mainLiftsSession:DOUBLE:day${double.dayIndex}:${double.pattern}`, measure: double.count - 1 }] });
    }
    // Rules 23-25.
    const slotsByDay = days.map((day) => day.slots);
    const calves = accessoryDoseC6(slotsByDay, A1.calvesKind);
    if (!calves.dosed) reasons.add('CALVES', { slots: calves.packets.length, items: [{ key: 's4:calves:FAIL', measure: null }] });
    if (coverage) {
      const lateral = accessoryDoseC6(slotsByDay, A1.lateralDeltsKind);
      if (coverage.requirements[A1.lateralDeltsKey].required && !lateral.dosed) {
        reasons.add('LATERAL_DELTS', { slots: lateral.packets.length, items: [{ key: 's4:lateralDelts:FAIL', measure: null }] });
      }
      const core = coverage.requirements[A1.coreKey];
      if (core.required && core.achieved < core.target) {
        reasons.add('CORE', { target: core.target, achieved: core.achieved,
          items: [{ key: 's4:coreCount:FAIL', measure: core.target - core.achieved }] });
      }
    }
    // Rule 26.
    const rule7 = rule7C6(days.map((day) => day.slots.map((info) => info.record)));
    if (rule7.missing.length) {
      for (const location of rule7.missing) reasons.add('RULE7', { ...location, check: 'MISSING_PATTERN_OR_FAMILY_DATA' });
    } else {
      for (const day of rule7.days) {
        const items = [];
        if (day.deadlifts > 1) items.push({ key: `s4:rule7:DEADLIFT_LIMIT:day${day.dayIndex}`, measure: day.deadlifts - 1 });
        for (const [pattern, count] of Object.entries(day.patterns)) {
          if (count > 2) items.push({ key: `s4:rule7:PATTERN_LIMIT:day${day.dayIndex}:${pattern}`, measure: count - 2 });
        }
        if (items.length) reasons.add('RULE7', { dayIndex: day.dayIndex, deadlifts: day.deadlifts, patterns: { ...day.patterns }, items });
      }
    }
    // Rule 27.
    const recovery = recoveryCountsC6(heavy);
    if (recovery.orderConflicts > 0) {
      reasons.add('RECOVERY_ORDER', { ...recovery, items: [{ key: 's4:recoveryAdjacency:CONFLICTS', measure: recovery.orderConflicts }] });
    }
    // Rule 28 (bands M and L in stage 1; band S cells are computed for diagnostics only).
    for (const [group, cell] of Object.entries(criterion.groups)) {
      for (const cellReason of cell.reasons) {
        const measure = cellReason === 'NO_DIRECT' ? null : creditedShortfallC6(criterion.band, group, cell.credited, cell.min);
        reasons.add('CRITERION_FAILED', { group, cellReason, measure, items: [{ key: `crit:${group}:${cellReason}`, measure }] });
      }
    }
  }

  function payloadNameAndTitleReasons(analysis, reasons) {
    const { days, template } = analysis;
    for (const day of days) for (const info of day.slots) {
      if (info.record !== null && !nonEmptyText(info.record.displayName)) {
        reasons.add('DISPLAY_NAME_MISSING', { dayIndex: info.dayIndex, slotIndex: info.slotIndex });
      }
    }
    if (analysis.titles && template) {
      analysis.titles.forEach((title, dayIndex) => {
        if (title === null && !PLAN_DATA.fullBodyBases.includes(template[dayIndex].baseTemplateId)) reasons.add('TITLE_UNAVAILABLE', { dayIndex });
      });
    }
  }

  /** C6's own sessions array (A.1), or null when it cannot be built. */
  function expectedSessions(analysis) {
    const { ctx, days, template, titles } = analysis;
    if (!analysis.contentComputable || !template || analysis.rawByDay.some((raw) => raw === null)) return null;
    if (days.some((day) => day.slots.some((info) => !nonEmptyText(info.record.displayName)))) return null;
    const sessions = [];
    for (const { dayIndex, slots } of days) {
      const base = template[dayIndex].baseTemplateId;
      if (titles[dayIndex] === null && !PLAN_DATA.fullBodyBases.includes(base)) return null;
      sessions.push(expectedSessionC6({
        sessionIndex: dayIndex, templateId: template[dayIndex].templateId, baseTemplateId: base, title: titles[dayIndex],
        selectedMinutes: ctx.storedMinutes, budgetMinutes: ctx.budgetMinutes, rawSeconds: analysis.rawByDay[dayIndex],
        exercises: slots.map((info, position) => expectedExerciseC6(position, info.exerciseId, info.record.displayName, info.packet, info.sets)),
      }));
    }
    return sessions;
  }

  // ---- validateEngineAPlan -------------------------------------------------------------------------
  function validate(input) {
    const reasons = createReasons();
    const shapeProblem = inputShapeProblem(input);
    if (shapeProblem) return refusal([{ reason: 'INPUT_INVALID', field: shapeProblem }]);
    const { operation, profile, week } = input;
    // Rule 2.
    const scope = [];
    if (!Number.isInteger(profile.daysPerWeek) || !SCOPE.daysPerWeek.includes(profile.daysPerWeek)) scope.push('daysPerWeek');
    if (!Number.isInteger(profile.storedDurationMinutes) || !SCOPE.storedMinutes.includes(profile.storedDurationMinutes)) scope.push('storedDurationMinutes');
    if (!SCOPE.tiers.includes(profile.tier)) scope.push('tier');
    if (!SCOPE.goals.includes(profile.goal)) scope.push('goal');
    if (scope.length) return refusal(scope.map((field) => ({ reason: 'OUT_OF_STAGE_SCOPE', field })));
    // Rule 3.
    const equipment = resolveEquipmentTokensC6(profile.equipmentBucket, profile.equipmentExtras);
    if (!equipment.ok) return refusal([{ reason: 'EQUIPMENT_INVALID', field: equipment.field, check: equipment.reason }]);
    const ctx = contextFor(profile, equipment.tokens);
    // Rule 4.
    const context = week.equipmentContext;
    if (week.tier !== ctx.tier) reasons.add('PROFILE_WEEK_MISMATCH', { field: 'tier' });
    if (!plainRecord(context) || context.goal !== ctx.goal) reasons.add('PROFILE_WEEK_MISMATCH', { field: 'equipmentContext.goal' });
    const tokens = plainRecord(context) ? context.availableEquipment : undefined;
    if (!Array.isArray(tokens) || tokens.length !== ctx.tokens.length || ctx.tokens.some((token, i) => tokens[i] !== token)) {
      reasons.add('PROFILE_WEEK_MISMATCH', { field: 'equipmentContext.availableEquipment' });
    }
    if (!plainRecord(context) || context.equipmentContractRevision !== SCOPE.equipmentContractRevision) {
      reasons.add('PROFILE_WEEK_MISMATCH', { field: 'equipmentContext.equipmentContractRevision' });
    }
    if (week.durationMinutes !== ctx.budgetMinutes) reasons.add('PROFILE_WEEK_MISMATCH', { field: 'durationMinutes' });
    const dayCountMatches = week.days.length === ctx.daysPerWeek;
    if (!dayCountMatches) reasons.add('PROFILE_WEEK_MISMATCH', { field: 'days' });
    // Rule 5.
    if (Object.hasOwn(week, 'requiredTimeExtension')) reasons.add('EXTENSION_PRESENT', {});
    if (!dayCountMatches) return refusal(reasons.list());

    const analysis = analyzeWeek(ctx, week);
    weekReasons(analysis, reasons);
    // Rules 29-30.
    payloadNameAndTitleReasons(analysis, reasons);
    const sessions = expectedSessions(analysis);
    const sessionsText = sessions === null ? null : canonicalEncodeC6(sessions);
    const contentRevision = sessionsText === null ? null : sha256HexC6(sessionsText);
    // Rule 31.
    const submitted = canonicalCheckC6(input.planDataCanonical);
    if (!submitted.ok) reasons.add('PAYLOAD_NOT_CANONICAL', { check: submitted.check });
    const supplied = submitted.ok ? submitted.value : null;
    const n = ctx.daysPerWeek;
    // Calendar expectation (rules 33 and 35) and schedule binding (rule 34).
    let calendar = null;
    let scheduleRevision = null;
    const calendarFieldReasons = (expected) => {
      if (!supplied) return;
      const actual = plainRecord(supplied.calendar) ? supplied.calendar : null;
      if (!actual) { reasons.add('CALENDAR_INVALID', { field: 'calendar' }); return; }
      if (canonicalEncodeC6(actual.weekdays) !== canonicalEncodeC6(expected.weekdays)) reasons.add('CALENDAR_INVALID', { field: 'calendar.weekdays' });
      for (const field of ['rotation', 'source', 'conflicts', 'minimumConflicts']) {
        if (!Object.is(actual[field], expected[field])) reasons.add('CALENDAR_INVALID', { field: 'calendar.' + field });
      }
    };
    if (operation === 'generate') {
      scheduleRevision = PLAN_DATA.firstScheduleRevision;
      if (analysis.heavy) {
        const found = defaultCalendarC6(analysis.heavy);
        calendar = { ...found, source: PLAN_DATA.calendarSources.default };
        // Rule 33.
        calendarFieldReasons(calendar);
        if (supplied && supplied.scheduleRevision !== PLAN_DATA.firstScheduleRevision) reasons.add('CALENDAR_INVALID', { field: 'scheduleRevision' });
      }
    } else {
      // Rule 34 (design 3.3). The previous payload must be complete canonical plan_data v2 before anything is
      // bound to it: the same calendar and days checks as a new payload (rules 33 and 35), then byte equality
      // with C6's own rebuild of it. Any shape failure is PREVIOUS_NOT_V2_ENGINE_A.
      const previousCheck = canonicalCheckC6(input.previousPlanDataCanonical);
      const previous = previousCheck.ok && plainRecord(previousCheck.value) ? previousCheck.value : null;
      const previousV2 = previous !== null && previous.planSchemaVersion === PLAN_DATA.schemaVersion && previous.source === PLAN_DATA.source;
      const previousSessionsBound = previousV2 && sessionsText !== null && canonicalEncodeC6(previous.sessions) === sessionsText;
      const previousCalendar = previousV2 ? previousCalendarC6(previous, n, analysis.heavy, previousSessionsBound) : null;
      if (!previousCheck.ok) reasons.add('SCHEDULE_BINDING_INVALID', { check: 'PREVIOUS_NOT_CANONICAL' });
      else if (!previousV2 || previousCalendar === null) reasons.add('SCHEDULE_BINDING_INVALID', { check: 'PREVIOUS_NOT_V2_ENGINE_A' });
      const previousUsable = previousV2 && previousCalendar !== null;
      if (previousUsable) {
        const revision = previous.scheduleRevision;
        if (!validPreviousRevision(revision)) {
          reasons.add('SCHEDULE_BINDING_INVALID', { check: 'PREVIOUS_SCHEDULE_REVISION' });
        } else {
          scheduleRevision = revision + 1;
          if (supplied && supplied.scheduleRevision !== scheduleRevision) reasons.add('SCHEDULE_BINDING_INVALID', { check: 'SCHEDULE_REVISION_NOT_SUCCESSOR' });
        }
        // Complete shape: when sessions, contentRevision and revision are all bound, the previous bytes must equal
        // C6's own plan_data v2 built from them (catches any extra, missing or re-typed key).
        if (previousSessionsBound && scheduleRevision !== null && contentRevision !== null && previous.contentRevision === contentRevision) {
          const rebuilt = expectedPlanDataC6({ sessions, calendar: previousCalendar, days: calendarDaysC6(n, previousCalendar.weekdays, previousCalendar.rotation),
            scheduleRevision: previous.scheduleRevision });
          if (rebuilt === null || rebuilt.canonical !== input.previousPlanDataCanonical) {
            reasons.add('SCHEDULE_BINDING_INVALID', { check: 'PREVIOUS_NOT_V2_ENGINE_A' });
            scheduleRevision = null;
          }
        }
      }
      const requested = requestedWeekdaysC6(input.scheduleChoice.requestedWeekdays, n);
      if (!requested) reasons.add('SCHEDULE_BINDING_INVALID', { check: 'REQUESTED_WEEKDAYS_INVALID' });
      if (previousUsable && supplied) {
        const previousSessions = canonicalEncodeC6(previous.sessions);
        const newSessions = canonicalEncodeC6(supplied.sessions);
        if (previousSessions === null || previousSessions !== newSessions || (sessionsText !== null && newSessions !== sessionsText)) {
          reasons.add('SCHEDULE_BINDING_INVALID', { check: 'SESSIONS_CHANGED' });
        }
        if (previous.contentRevision !== supplied.contentRevision || (contentRevision !== null && supplied.contentRevision !== contentRevision)) {
          reasons.add('SCHEDULE_BINDING_INVALID', { check: 'CONTENT_REVISION_MISMATCH' });
        }
      }
      // Rule 35.
      if (requested && analysis.heavy) {
        const found = scheduleSearchC6(analysis.heavy, requested);
        const reaches = found.own.conflicts === found.minimumConflicts;
        const choice = input.scheduleChoice.choice;
        if (reaches && choice !== 'requested') reasons.add('CALENDAR_INVALID', { field: 'choice' });
        const chosen = !reaches && choice === 'offered' ? found.alternative : found.own;
        calendar = { weekdays: [...chosen.weekdays], rotation: chosen.rotation, conflicts: chosen.conflicts,
          minimumConflicts: found.minimumConflicts,
          source: !reaches && choice === 'offered' ? PLAN_DATA.calendarSources.alternative : PLAN_DATA.calendarSources.kept };
        calendarFieldReasons(calendar);
        if (supplied) {
          const expectedDays = calendarDaysC6(n, calendar.weekdays, calendar.rotation);
          const actualDays = Array.isArray(supplied.days) ? supplied.days : [];
          expectedDays.forEach((entry, index) => {
            if (canonicalEncodeC6(actualDays[index] ?? null) !== canonicalEncodeC6(entry)) reasons.add('CALENDAR_INVALID', { field: `days[${index}]` });
          });
          if (actualDays.length !== expectedDays.length) reasons.add('CALENDAR_INVALID', { field: 'days' });
        }
      }
    }
    // Rule 32.
    let verified = false;
    if (supplied && sessions !== null && calendar !== null && scheduleRevision !== null) {
      const expected = expectedPlanDataC6({ sessions, calendar, days: calendarDaysC6(n, calendar.weekdays, calendar.rotation), scheduleRevision });
      if (expected === null) reasons.add('PAYLOAD_MISMATCH', { path: '$', check: 'EXPECTED_NOT_ENCODABLE' });
      else if (expected.canonical !== input.planDataCanonical) {
        reasons.add('PAYLOAD_MISMATCH', { path: firstDifferenceC6(expected.planData, supplied) ?? '$' });
      } else verified = true;
    }
    const list = reasons.list();
    if (list.length) return refusal(list);
    // Fail closed: an accept requires that the full expected payload was built and matched.
    if (!verified || contentRevision === null) return errorResult();
    return { ok: true, validatorVersion: C6_VALIDATOR_VERSION, contentRevision, payloadSha256: sha256HexC6(input.planDataCanonical) };
  }

  function validateEngineAPlan(input) {
    try { return validate(input); } catch { return errorResult(); }
  }

  // ---- diagnoseWeek (K1 per-rule diagnostic, design section 10) ------------------------------------
  /** diagnoseWeek({ profile, week }): C6's per-rule values for any supported historical row
   * (days 2-6, stored minutes 20/30/45/60/90; no stage-1 scope gate). Values only, no verdict. */
  function diagnose(input) {
    if (!plainRecord(input) || profileShapeProblem(input.profile) || weekShapeProblem(input.week)) {
      return refusal([{ reason: 'INPUT_INVALID' }]);
    }
    const { profile, week } = input;
    if (!Number.isInteger(profile.daysPerWeek) || profile.daysPerWeek < 2 || profile.daysPerWeek > 6
        || !Object.hasOwn(DURATION.storedToBudgetMinutes, profile.storedDurationMinutes)
        || !SCOPE.tiers.includes(profile.tier) || !SCOPE.goals.includes(profile.goal)
        || week.days.length !== profile.daysPerWeek) return refusal([{ reason: 'INPUT_INVALID' }]);
    const equipment = resolveEquipmentTokensC6(profile.equipmentBucket, profile.equipmentExtras);
    if (!equipment.ok) return refusal([{ reason: 'EQUIPMENT_INVALID', field: equipment.field, check: equipment.reason }]);
    const ctx = contextFor(profile, equipment.tokens);
    const analysis = analyzeWeek(ctx, week);
    const reasons = createReasons();
    weekReasons(analysis, reasons);
    payloadNameAndTitleReasons(analysis, reasons);
    const list = reasons.list();
    const { coverage, criterion, heavy, days, template } = analysis;
    const slotsByDay = days.map((day) => day.slots);
    const calendar = heavy ? defaultCalendarC6(heavy) : null;
    const lateral = analysis.contentComputable ? accessoryDoseC6(slotsByDay, A1.lateralDeltsKind) : null;
    const values = {
      validatorVersion: C6_VALIDATOR_VERSION,
      mode: ctx.mode, budgetMinutes: ctx.budgetMinutes, budgetSeconds: ctx.budgetMinutes * TIMING.secondsPerMinute,
      band: analysis.band ?? null, weeklyMinutes: analysis.weeklyMinutes ?? null,
      tokens: [...ctx.tokens],
      extensionPresent: Object.hasOwn(week, 'requiredTimeExtension'),
      template: template ? template.map((day, dayIndex) => ({ templateId: day.templateId, baseTemplateId: day.baseTemplateId,
        weekTemplateId: days[dayIndex].day.templateId ?? null, weekBaseTemplateId: days[dayIndex].day.baseTemplateId ?? null })) : null,
      slots: days.map((day) => day.slots.map((info) => ({
        exerciseId: info.exerciseId, structureChecks: [...info.structure], known: info.record !== null,
        notEligibleCheck: info.notEligible, equipmentOk: info.equipment ? info.equipment.ok : null, beginnerAccessOk: info.beginnerOk,
        resolved: info.packet !== null, resolveReason: info.resolveReason, enumViolations: [...info.enumViolations],
        setsInRange: info.setsInRange, packetEqual: info.packetEqual, contractViolations: [...info.contractViolations],
        duplicateInSession: info.duplicate, displayNamePresent: info.record ? nonEmptyText(info.record.displayName) : null,
        seconds: info.seconds,
      }))),
      rawSecondsByDay: [...analysis.rawByDay],
      assertedRawSecondsByDay: days.map((day) => (typeof day.day.rawSeconds === 'number' ? day.day.rawSeconds : null)),
      capacity: analysis.capacity,
      coverage: coverage ? structuredClone(coverage) : null,
      groups: criterion ? Object.fromEntries(Object.entries(criterion.groups).map(([group, cell]) => [group, {
        credited: cell.credited, direct: cell.direct, min: cell.min, applicableMinimum: cell.applicableMinimum,
        directRequired: cell.directRequired, shortfall: creditedShortfallC6(criterion.band, group, cell.credited, cell.min) }])) : null,
      criterionReasons: criterion ? Object.fromEntries(Object.entries(criterion.groups).map(([group, cell]) => [group, [...cell.reasons]])) : null,
      a1: analysis.contentComputable ? {
        structuralUnmet: coverage ? Object.entries(coverage.requirements).filter(([, r]) => r.required && r.achieved < r.target)
          .map(([key, r]) => ({ key, target: r.target, achieved: r.achieved })) : null,
        mainLiftsSessionDoubles: sessionPrimaryDoublesC6(days.map((day) => day.slots.map((info) => info.kind))),
        calves: accessoryDoseC6(slotsByDay, A1.calvesKind),
        lateralDelts: coverage ? { ...lateral, coverageRequired: coverage.requirements[A1.lateralDeltsKey].required } : null,
        core: coverage ? { ...coverage.requirements[A1.coreKey] } : null,
        rule7: rule7C6(days.map((day) => day.slots.map((info) => info.record))),
        recovery: heavy ? recoveryCountsC6(heavy) : null,
      } : null,
      calendar: heavy ? { heavy: [...heavy], minimumConflicts: calendar.minimumConflicts,
        default: { weekdays: calendar.weekdays, rotation: calendar.rotation, conflicts: calendar.conflicts } } : null,
      reasons: list,
      failedItems: list.flatMap((entry) => entry.items ?? []),
    };
    return { ok: true, validatorVersion: C6_VALIDATOR_VERSION, values };
  }

  function diagnoseWeek(input) {
    try { return diagnose(input); } catch { return errorResult(); }
  }

  return Object.freeze({ validateEngineAPlan, diagnoseWeek });
}

const production = createC6ValidatorV1({ getExerciseById, getReviewedPrescriptionInputs, getReviewedDeltHeadMapping,
  registry: EXERCISE_REGISTRY });
/** Production entry points bound to the shared lookups of design 4.1. */
export const validateEngineAPlanV1 = production.validateEngineAPlan;
export const diagnoseEngineAWeekV1 = production.diagnoseWeek;
