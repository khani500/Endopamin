/** C6 prescription (design v2 rules 7 schema, 13-18). C6's own resolution of the complete packet
 * for (exerciseId, slotKind, goal, tier, mode) from the reviewed inputs and the policy snapshot;
 * enum and E7 checks; the resolved-slot contract; packet deep equality; per-slot raw seconds.
 * The beginner gate is rule 13 (beginnerAccessAllowedC6), kept out of the resolution so rule 14
 * reports only resolution failures. Pure; the reviewed-input lookup is injected. */
import { PRESCRIPTION, SLOT_KINDS, TIMING, PLAN_DATA } from './c6PolicyDataV1.js';

const fail = (reason) => ({ ok: false, reason });
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const plainRecord = (value) => isRecord(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sameKeys = (value, keys) => {
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

// ---- closed slot-kind schema ---------------------------------------------------------------------
/** The canonical slot kind for a value, or null. Exactly { pattern, intent } for structural and core
 * kinds, exactly { pattern, intent, accessoryKind } for accessory kinds; plain data properties only. */
export function slotKindC6(value) {
  if (!plainRecord(value)) return null;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
  }
  const { pattern, intent } = value;
  if (SLOT_KINDS.structuralPatterns.includes(pattern)) {
    return SLOT_KINDS.structuralIntents.includes(intent) && sameKeys(value, ['pattern', 'intent']) ? { pattern, intent } : null;
  }
  if (pattern === SLOT_KINDS.corePattern) {
    return intent === SLOT_KINDS.coreIntent && sameKeys(value, ['pattern', 'intent']) ? { pattern, intent } : null;
  }
  if (pattern === SLOT_KINDS.accessoryPattern) {
    return intent === SLOT_KINDS.accessoryIntent && SLOT_KINDS.accessoryKinds.includes(value.accessoryKind)
      && sameKeys(value, ['pattern', 'intent', 'accessoryKind']) ? { pattern, intent, accessoryKind: value.accessoryKind } : null;
  }
  return null;
}
export const slotKindKeyC6 = (kind) => kind.pattern + '/' + kind.intent + (kind.accessoryKind === undefined ? '' : '/' + kind.accessoryKind);
export const sameKindC6 = (a, b) => a.pattern === b.pattern && a.intent === b.intent && a.accessoryKind === b.accessoryKind;

// ---- reviewed rows -------------------------------------------------------------------------------
const pair = (values) => ({ min: values[0], max: values[1] });
function baseRowC6(role, measure, goal, tierIndex) {
  if (role === 'core') {
    const core = PRESCRIPTION.coreRow;
    return {
      sets: pair(core.setsByTier[tierIndex]),
      reps: measure === 'reps' ? pair(core.reps) : null,
      durationSeconds: measure === 'duration' ? pair(core.durationByTier[tierIndex]) : null,
      restSeconds: pair(core.rest),
      targetRir: measure === 'reps' ? pair(core.rir) : null,
      techniqueStops: measure === 'duration' ? [core.durationTechniqueStop] : [],
    };
  }
  const rows = goal === PRESCRIPTION.enduranceGoal ? PRESCRIPTION.enduranceRows : PRESCRIPTION.gainRows;
  if (!Object.hasOwn(rows, role) || measure !== 'reps') return null;
  const row = rows[role];
  return {
    sets: pair(row.setsByTier[tierIndex]), reps: pair(row.reps), durationSeconds: null,
    restSeconds: pair(row.rest), targetRir: pair(row.rirByTier[tierIndex]), techniqueStops: [],
  };
}

const positiveRange = (range, integer) => Number.isFinite(range.min) && Number.isFinite(range.max)
  && range.min > 0 && range.max >= range.min && (!integer || (Number.isInteger(range.min) && Number.isInteger(range.max)));

/** One approved exception value for (role, goal, tier, mode), or null when it is not usable. */
function exceptionValueC6(value, role, goal, tier, mode) {
  const rules = PRESCRIPTION.exception;
  if (!isRecord(value) || value.role !== role || !Array.isArray(value.ruleIds) || value.ruleIds.length === 0
      || !value.ruleIds.every((id) => rules.allowedRuleIds.includes(id))) return null;
  const numbers = value.valuesByGoalAndTier?.[goal]?.[tier]?.[mode];
  if (!numbers) return null;
  const ranges = {
    sets: { min: numbers.setsMin, max: numbers.setsMax },
    reps: { min: numbers.repsMin, max: numbers.repsMax },
    restSeconds: { min: numbers.restSecMin, max: numbers.restSecMax },
    targetRir: { min: numbers.targetRirMin, max: numbers.targetRirMax },
  };
  if (!positiveRange(ranges.sets, true) || !positiveRange(ranges.reps, true) || !positiveRange(ranges.restSeconds, false)
      || !positiveRange(ranges.targetRir, false) || ranges.targetRir.max > rules.targetRirMax) return null;
  const [shortMin, shortMax] = PRESCRIPTION.shortSessionSets;
  if (mode === 'short_session' && (ranges.sets.min !== shortMin || ranges.sets.max !== shortMax
      || ranges.restSeconds.min !== ranges.restSeconds.max)) return null;
  if (value.ruleIds.some((id) => rules.techniqueStopRuleIds.includes(id))
      && (typeof numbers.techniqueStop !== 'string' || numbers.techniqueStop === '' || numbers.rirIsSupplementary !== true)) return null;
  const e7 = PRESCRIPTION.e7;
  if (value.ruleIds.includes(rules.e7RuleId) && (numbers.endpoint !== e7.endpoint || numbers.ceiling !== e7.ceiling
      || numbers.repsMax !== e7.repsMax || numbers.effortTargetMayBeUnmet !== e7.effortTargetMayBeUnmet
      || numbers.repRangeIsCeiling !== true || numbers.stopBeforeRepsMinAllowed !== true)) return null;
  return { ranges, numbers, ruleIds: [...value.ruleIds] };
}
const sameRanges = (a, b) => ['sets', 'reps', 'restSeconds', 'targetRir'].every((key) =>
  Object.is(a[key].min, b[key].min) && Object.is(a[key].max, b[key].max));

const reviewedKindKey = (kind) => {
  const canonical = slotKindC6(kind);
  return canonical ? slotKindKeyC6(canonical) : null;
};

/**
 * Binds C6 resolution to a reviewed-input lookup and the reviewed-inputs version and sources.
 * resolve(exerciseId, slotKind, goal, tier, mode) -> { ok: true, packet } | { ok: false, reason }.
 */
export function createC6PrescriptionV1({ getReviewedPrescriptionInputs, reviewedInputsVersion, reviewedInputsSources }) {
  if (typeof getReviewedPrescriptionInputs !== 'function') throw new TypeError('getReviewedPrescriptionInputs must be a function');
  if (typeof reviewedInputsVersion !== 'string' || !Array.isArray(reviewedInputsSources)) throw new TypeError('reviewed inputs metadata missing');
  const version = reviewedInputsVersion;
  const sources = structuredClone(reviewedInputsSources);
  const reviewedCache = new Map();
  const reviewedFor = (exerciseId) => {
    if (!reviewedCache.has(exerciseId)) reviewedCache.set(exerciseId, getReviewedPrescriptionInputs(exerciseId) ?? null);
    return reviewedCache.get(exerciseId);
  };

  function resolve(exerciseId, slotKindValue, goal, tier, mode) {
    if (typeof exerciseId !== 'string' || exerciseId === '') return fail('INVALID_EXERCISE_ID');
    if (!PRESCRIPTION.goals.includes(goal)) return fail('INVALID_GOAL');
    if (!PRESCRIPTION.tiers.includes(tier)) return fail('INVALID_TIER');
    if (!PRESCRIPTION.modes.includes(mode)) return fail('INVALID_MODE');
    const slotKind = slotKindC6(slotKindValue);
    if (!slotKind) return fail('INVALID_SLOT_KIND');
    const kindKey = slotKindKeyC6(slotKind);
    const reviewed = reviewedFor(exerciseId);
    if (!isRecord(reviewed)) return fail('UNKNOWN_EXERCISE_ID');
    if (reviewed.blockedByDataDefect !== false) return fail('DATA_DEFECT_UNRESOLVED');
    if (!isRecord(reviewed.reviewStatus)) return fail('REVIEW_STATUS_MISSING');
    for (const field of PRESCRIPTION.requiredApprovedReviewFields) {
      if (reviewed.reviewStatus[field] !== PRESCRIPTION.approved) return fail('UNAPPROVED_' + field.toUpperCase());
    }
    if (!PRESCRIPTION.measures.includes(reviewed.measure)) return fail('UNSUPPORTED_MEASURE');
    if (!PRESCRIPTION.mechanics.includes(reviewed.mechanic)
        || !PRESCRIPTION.mechanicReviewStatuses.includes(reviewed.reviewStatus.mechanic)) return fail('MISSING_MECHANIC_CONTRACT');
    if (!PRESCRIPTION.countingContracts.some(([laterality, countBasis]) =>
      reviewed.laterality === laterality && reviewed.countBasis === countBasis)) return fail('UNSUPPORTED_COUNTING_CONTRACT');
    if (!Array.isArray(reviewed.eligibility)) return fail('ELIGIBILITY_MISSING');
    const entry = reviewed.eligibility.find((candidate) => isRecord(candidate) && reviewedKindKey(candidate.slotKind) === kindKey);
    if (!entry) return fail('SLOT_KIND_NOT_REVIEWED');
    if (entry.reviewStatus !== PRESCRIPTION.approved) return fail('SLOT_KIND_UNAPPROVED');
    if (entry.movementEligibility !== PRESCRIPTION.eligible) return fail('SLOT_KIND_INELIGIBLE');
    if (!PRESCRIPTION.beginnerAccessValues.includes(reviewed.beginnerAccess?.value)) return fail('BEGINNER_ACCESS_UNREVIEWED');
    const role = entry.prescriptionRole;
    const allowedRoles = PRESCRIPTION.roleByIntent[slotKind.intent] ?? [];
    if (!allowedRoles.includes(role)) return fail('PRESCRIPTION_ROLE_UNAPPROVED');
    const tierIndex = PRESCRIPTION.tiers.indexOf(tier);
    const row = baseRowC6(role, reviewed.measure, goal, tierIndex);
    if (!row) return fail('ROLE_MEASURE_NO_PATH');
    if (!Array.isArray(entry.dependencies)) return fail('MISSING_DEPENDENCIES');
    const rules = PRESCRIPTION.exception;
    const approved = [];
    const provenance = [];
    for (let dependencyIndex = 0; dependencyIndex < entry.dependencies.length; dependencyIndex++) {
      const dependency = entry.dependencies[dependencyIndex];
      if (!isRecord(dependency)) return fail('DEPENDENCY_INVALID');
      const ruleIds = dependency.approvedValue?.ruleIds;
      const e7Adjustment = dependency.type === rules.resistanceAdjustmentType
        && Array.isArray(ruleIds) && ruleIds.length === 1 && ruleIds[0] === rules.e7RuleId;
      if (dependency.type !== rules.sectionType && !e7Adjustment) return fail('DEPENDENCY_UNRESOLVED_' + dependency.type);
      if (dependency.type === rules.sectionType && Array.isArray(ruleIds) && ruleIds.includes(rules.e7RuleId)) return fail('EXCEPTION_VALUE_MISSING_OR_INVALID');
      if (dependency.applicability !== rules.applicability) return fail('EXCEPTION_APPLICABILITY_UNRESOLVED');
      if (dependency.status !== rules.status) return fail('EXCEPTION_VALUE_UNAPPROVED');
      const exception = exceptionValueC6(dependency.approvedValue, role, goal, tier, mode);
      if (!exception) return fail('EXCEPTION_VALUE_MISSING_OR_INVALID');
      approved.push(exception);
      provenance.push({ dependencyIndex, ruleIds: [...exception.ruleIds], applicability: dependency.applicability, status: dependency.status });
    }
    if (entry.prescriptionFit !== PRESCRIPTION.fits) return fail('PRESCRIPTION_FIT_UNRESOLVED');
    if (approved.length) {
      if (approved.some((exception) => !sameRanges(exception.ranges, approved[0].ranges))) return fail('EXCEPTION_VALUES_CONFLICT');
      for (const key of ['sets', 'reps', 'restSeconds', 'targetRir']) row[key] = { ...approved[0].ranges[key] };
    }
    const techniqueStops = [];
    for (const text of [...row.techniqueStops, ...approved.map((exception) => exception.numbers.techniqueStop)]) {
      if (typeof text === 'string' && !techniqueStops.includes(text)) techniqueStops.push(text);
    }
    const finishCues = [];
    for (const exception of approved) {
      if (typeof exception.numbers.finish === 'string' && !finishCues.includes(exception.numbers.finish)) finishCues.push(exception.numbers.finish);
    }
    const short = mode === 'short_session';
    if (short) row.sets = pair(PRESCRIPTION.shortSessionSets);
    const planningRestSeconds = short ? row.restSeconds.min : (row.restSeconds.min + row.restSeconds.max) / 2;
    if (short && approved.length) {
      const standard = entry.dependencies.map((dependency) => exceptionValueC6(dependency.approvedValue, role, goal, tier, 'standard'));
      if (standard.some((exception) => !exception)) return fail('EXCEPTION_STANDARD_RANGE_MISSING');
      if (standard.some((exception) => exception.ranges.restSeconds.min !== planningRestSeconds)) return fail('EXCEPTION_REST_FLOOR_CONFLICT');
      row.restSeconds = { ...standard[0].ranges.restSeconds };
    }
    if (!Array.isArray(entry.exceptionDecisions) || !entry.exceptionDecisions.every(isRecord)) return fail('EXCEPTION_DECISIONS_INVALID');
    const effortRules = PRESCRIPTION.effort;
    const effort = row.targetRir === null ? effortRules.withoutTargetRir
      : approved.some((exception) => exception.numbers.rirIsSupplementary === true) ? effortRules.supplementary : effortRules.target;
    const e7Applies = approved.some((exception) => exception.ruleIds.includes(rules.e7RuleId));
    const packet = {
      ok: true,
      version: PRESCRIPTION.resolverVersion,
      reviewedInputsVersion: version,
      exerciseId,
      slotKind: { ...slotKind },
      goal, tier, mode,
      rowId: [PRESCRIPTION.rowIdPrefix, goal, role, reviewed.measure, tier, mode].join('/'),
      prescriptionRole: role,
      measure: reviewed.measure,
      countBasis: reviewed.countBasis,
      laterality: reviewed.laterality,
      mechanic: reviewed.mechanic,
      reviewStatus: structuredClone(reviewed.reviewStatus),
      sets: row.sets,
      reps: row.reps,
      durationSeconds: row.durationSeconds,
      restSeconds: row.restSeconds,
      planningRestSeconds,
      targetRir: row.targetRir,
      effort,
      repRangeIsCeiling: approved.some((exception) => exception.numbers.repRangeIsCeiling === true),
      stopBeforeRepsMinAllowed: approved.some((exception) => exception.numbers.stopBeforeRepsMinAllowed === true),
      ...(e7Applies ? { endpoint: PRESCRIPTION.e7.endpoint, ceiling: PRESCRIPTION.e7.ceiling,
        effortTargetMayBeUnmet: PRESCRIPTION.e7.effortTargetMayBeUnmet } : {}),
      techniqueStops,
      finishCues,
      exceptionProvenance: [...provenance, ...entry.exceptionDecisions.map((decision) => structuredClone(decision))],
      sources: structuredClone(sources),
    };
    return { ok: true, packet };
  }

  /** Rule 13: a beginner needs reviewed beginnerAccess 'allowed'. */
  function beginnerAccessAllowed(exerciseId, tier) {
    if (tier !== PRESCRIPTION.tiers[0]) return true;
    return reviewedFor(exerciseId)?.beginnerAccess?.value === PRESCRIPTION.beginnerAllowed;
  }

  return { resolve, beginnerAccessAllowed, reviewedFor };
}

// ---- rule 15: serving enums and E7 combination (freeze A.2, design 3.2) --------------------------
export function enumViolationsC6(packet) {
  const violations = [];
  if (!PLAN_DATA.roles.includes(packet.prescriptionRole)) violations.push('ROLE');
  if (!PLAN_DATA.measures.includes(packet.measure)) violations.push('MEASURE');
  // Each counting field is compared separately and only as a string.
  if (typeof packet.laterality !== 'string' || typeof packet.countBasis !== 'string'
      || !PLAN_DATA.countingPairs.some(([laterality, countBasis]) => packet.laterality === laterality && packet.countBasis === countBasis)) {
    violations.push('COUNTING_PAIR');
  }
  if (!PLAN_DATA.mechanics.includes(packet.mechanic)) violations.push('MECHANIC');
  if (!PLAN_DATA.efforts.includes(packet.effort)) violations.push('EFFORT');
  const { repRangeIsCeiling, stopBeforeRepsMinAllowed } = packet;
  const flagsValid = typeof repRangeIsCeiling === 'boolean' && repRangeIsCeiling === stopBeforeRepsMinAllowed
    && (!repRangeIsCeiling || (packet.measure === 'reps' && packet.effort === 'target_rir' && packet.targetRir !== null
      && isRecord(packet.reps) && packet.reps.max === PLAN_DATA.e7RepsMax && packet.endpoint === PLAN_DATA.e7Endpoint));
  if (!flagsValid) violations.push('E7_FLAGS');
  return violations;
}

// ---- rule 17: resolved-slot contract on the reconstructed packet ---------------------------------
const PACKET_FIELDS = ['ok', 'version', 'reviewedInputsVersion', 'exerciseId', 'slotKind', 'goal', 'tier', 'mode', 'rowId',
  'prescriptionRole', 'measure', 'countBasis', 'laterality', 'mechanic', 'reviewStatus', 'sets', 'reps', 'durationSeconds',
  'restSeconds', 'planningRestSeconds', 'targetRir', 'effort', 'repRangeIsCeiling', 'stopBeforeRepsMinAllowed',
  'techniqueStops', 'finishCues', 'exceptionProvenance', 'sources'];
const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Contract failures of C6's own packet: required fields, approved counting review, a timing-capable
 * mechanic for non-core reps work, the standard rest midpoint and pinned sources. */
export function packetContractViolationsC6(packet) {
  const violations = [];
  if (PACKET_FIELDS.some((field) => !Object.hasOwn(packet, field))) violations.push('FIELDS_MISSING');
  for (const field of ['measure', 'countBasis', 'laterality']) {
    if (packet.reviewStatus?.[field] !== PRESCRIPTION.approved) violations.push('REVIEW_' + field.toUpperCase());
  }
  if (packet.measure === 'reps' && packet.prescriptionRole !== 'core'
      && (packet.reviewStatus?.mechanic !== PRESCRIPTION.approved || !['compound', 'isolation'].includes(packet.mechanic))) {
    violations.push('MECHANIC_UNRESOLVED');
  }
  if (packet.measure === 'duration' && packet.prescriptionRole !== 'core') violations.push('DURATION_ROLE');
  const rest = packet.restSeconds;
  const expectedRest = packet.mode === 'short_session' ? rest?.min : (rest?.min + rest?.max) / 2;
  if (!Number.isFinite(packet.planningRestSeconds) || packet.planningRestSeconds !== expectedRest) violations.push('PLANNING_REST');
  if (!Array.isArray(packet.sources) || packet.sources.length === 0
      || !packet.sources.every((source) => isRecord(source) && typeof source.file === 'string' && source.file !== ''
        && SHA256_HEX.test(source.sha256) && typeof source.decisionVersion === 'string' && source.decisionVersion !== '')) {
    violations.push('SOURCES');
  }
  return violations;
}

/** Deep value equality. The complete own-key sets are compared before any value: every own key on both
 * sides (Reflect.ownKeys: string keys, symbol keys, enumerable or not; for arrays the indices, `length` and
 * any named property). For each key both descriptors must be data properties (an accessor is never equal,
 * and no getter is called) with the same enumerability. Then array order and identical primitives, read
 * from the descriptors' values. Identity is a shortcut for primitives only (Object.is, so NaN equals NaN):
 * the same object reference on both sides still has its descriptors checked, so an accessor is refused
 * there too, and a function is never equal. */
export function deepEqualC6(a, b) {
  const primitive = (value) => value === null || (typeof value !== 'object' && typeof value !== 'function');
  if (primitive(a) || primitive(b)) return Object.is(a, b);
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== b.length) return false;
  const keys = Reflect.ownKeys(a);
  const other = new Set(Reflect.ownKeys(b));
  if (keys.length !== other.size || !keys.every((key) => other.has(key))) return false;
  if (Array.isArray(a)) {
    for (let i = 0; i < a.length; i++) {
      if (!Object.hasOwn(a, i) || !Object.hasOwn(b, i)) return false;
    }
  }
  return keys.every((key) => {
    const left = Object.getOwnPropertyDescriptor(a, key);
    const right = Object.getOwnPropertyDescriptor(b, key);
    if (!left || !right || !Object.hasOwn(left, 'value') || !Object.hasOwn(right, 'value')) return false;
    if (left.enumerable !== right.enumerable) return false;
    return deepEqualC6(left.value, right.value);
  });
}

// ---- rule 18: raw seconds of one slot ------------------------------------------------------------
/** sets x work + (sets - 1) x rest + transition; rest is the midpoint (standard) or the minimum
 * (short); work = reps.max x 4 (compound) or x 3 (isolation, reps core), or durationSeconds.max
 * (duration core); x 2 per side; + 10 s unilateral. null when the packet cannot be timed. */
export function slotSecondsC6(packet, sets) {
  if (!Number.isSafeInteger(sets) || sets < 1) return null;
  const rest = packet.restSeconds;
  if (!isRecord(rest) || !positiveRange(rest, false)) return null;
  // Midpoint written as min + half the span (the timing contract's form) so sums stay bit-identical.
  const restSeconds = packet.mode === 'short_session' ? rest.min : rest.min + (rest.max - rest.min) / 2;
  let work;
  if (packet.measure === 'duration') {
    if (packet.prescriptionRole !== 'core' || !isRecord(packet.durationSeconds) || !positiveRange(packet.durationSeconds, false)) return null;
    work = packet.durationSeconds.max;
  } else if (packet.measure === 'reps') {
    if (!isRecord(packet.reps) || !positiveRange(packet.reps, true)) return null;
    if (packet.prescriptionRole === 'core') work = packet.reps.max * TIMING.secondsPerRep.core;
    else if (packet.reviewStatus?.mechanic === PRESCRIPTION.approved && packet.mechanic === 'compound') work = packet.reps.max * TIMING.secondsPerRep.compound;
    else if (packet.reviewStatus?.mechanic === PRESCRIPTION.approved && packet.mechanic === 'isolation') work = packet.reps.max * TIMING.secondsPerRep.isolation;
    else return null;
  } else return null;
  if (packet.countBasis === 'per_side') work *= TIMING.perSideMultiplier;
  if (packet.laterality === 'unilateral') work += TIMING.unilateralExtraSeconds;
  const seconds = sets * work + (sets - 1) * restSeconds + TIMING.transitionSeconds;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}
