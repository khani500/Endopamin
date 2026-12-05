/** C6 week rules (design v2 rules 6, 11, 20-28). Pure; every decision is recomputed from the
 * profile, the validated week content and shared data through the C6 policy snapshot.
 * Candidate pools are built once per call (design 11) and never call the engine. */
import {
  TEMPLATES, COVERAGE, CONTRIBUTION, VOLUME_TARGET_MIN, HARD_ELIGIBILITY, RULE7, CRITERION, A1, SLOT_KINDS, PRESCRIPTION,
} from './c6PolicyDataV1.js';
import { equipmentCheckC6 } from './c6EquipmentV1.js';
import { slotKindKeyC6, slotKindC6 } from './c6PrescriptionV1.js';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const authoredKindC6 = (slot) => ({ pattern: slot.pattern, intent: slot.intent,
  ...(slot.accessoryKind === undefined ? {} : { accessoryKind: slot.accessoryKind }) });

// ---- rule 11: hard eligibility of one projected registry record ----------------------------------
const skillRank = (tier) => (Object.hasOwn(HARD_ELIGIBILITY.skillRanks, tier) ? HARD_ELIGIBILITY.skillRanks[tier] : HARD_ELIGIBILITY.defaultSkillRank);

/** The first failing hard-eligibility check, or null when the record is eligible for the tier. */
export function notEligibleCheckC6(record, tier) {
  if (record.planEligibility === HARD_ELIGIBILITY.libraryOnly) return 'LIBRARY_ONLY';
  if (record.planPolicyStatus === HARD_ELIGIBILITY.excludedPolicyStatus) return 'PLAN_POLICY_EXCLUDED';
  if (record.primaryPattern === null || record.primaryPattern === undefined) return 'UNREVIEWED_PATTERN';
  if (record.primaryFamilyId === null || record.primaryFamilyId === undefined) return 'UNREVIEWED_FAMILY';
  if (record.classificationReviewStatus === HARD_ELIGIBILITY.heldReviewStatus) return 'HOLD_PENDING_MEDIA';
  if (record.isHybrid) return 'HYBRID';
  if (record.resolverDefaultEligible === false) return 'RESOLVER_DEFAULT_INELIGIBLE';
  if (record.planEligibility !== HARD_ELIGIBILITY.eligiblePlanEligibility) return 'PLAN_ELIGIBILITY_NOT_ELIGIBLE';
  if (skillRank(record.minSkillTier) > skillRank(tier)) return 'ABOVE_SKILL_TIER';
  if (record.requiresSupervision) return 'REQUIRES_SUPERVISION';
  if (record.landingSkillRequired) return 'LANDING_SKILL_REQUIRED';
  return null;
}

// ---- candidate pools -----------------------------------------------------------------------------
/** Pools per slot kind: hard eligible, owned equipment, beginner access and a successful C6
 * resolution for the exact kind. Each candidate carries its C6 packet and projected record. */
export function createPoolsC6({ records, prescription, tokens, goal, tier, mode }) {
  const pools = new Map();
  const hardEligible = records.filter((record) => notEligibleCheckC6(record, tier) === null
    && equipmentCheckC6(record.equipment, tokens).ok && prescription.beginnerAccessAllowed(record.id, tier));
  return function candidatesFor(kind) {
    const key = slotKindKeyC6(kind);
    if (!pools.has(key)) {
      const candidates = [];
      for (const record of hardEligible) {
        const resolved = prescription.resolve(record.id, kind, goal, tier, mode);
        if (resolved.ok) candidates.push({ exerciseId: record.id, record, packet: resolved.packet });
      }
      pools.set(key, candidates);
    }
    return pools.get(key);
  };
}

// ---- rule 6: standard-mode template selection ----------------------------------------------------
function primaryBasis(reviewed, pattern) {
  return Array.isArray(reviewed?.eligibility) && reviewed.eligibility.some((entry) => isRecord(entry)
    && entry.slotKind?.pattern === pattern && entry.slotKind?.intent === SLOT_KINDS.primaryIntent
    && entry.reviewStatus === PRESCRIPTION.approved && entry.movementEligibility === PRESCRIPTION.eligible);
}

function distinctDepth(patterns, candidatesFor, reviewedFor) {
  const ids = new Set();
  for (const pattern of patterns) {
    for (const intent of SLOT_KINDS.structuralIntents) {
      for (const candidate of candidatesFor({ pattern, intent })) {
        if (primaryBasis(reviewedFor(candidate.exerciseId), pattern)
            || (intent === SLOT_KINDS.secondaryIntent && candidate.packet.prescriptionRole === 'accessory_compound')) ids.add(candidate.exerciseId);
      }
    }
  }
  return ids.size;
}

const baseOf = (templateId) => (templateId.endsWith(TEMPLATES.variationSuffix)
  ? templateId.slice(0, -TEMPLATES.variationSuffix.length) : templateId);

/** Expected day templates: [{ templateId, baseTemplateId, authored: [slot kinds with variation] }]. */
export function templateDaysC6(daysPerWeek, candidatesFor, reviewedFor) {
  let sequence;
  if (daysPerWeek === TEMPLATES.sixDays) {
    const push = distinctDepth(TEMPLATES.pushPatterns, candidatesFor, reviewedFor);
    const pull = distinctDepth(TEMPLATES.pullPatterns, candidatesFor, reviewedFor);
    sequence = push >= TEMPLATES.pplDepthMin && pull >= TEMPLATES.pplDepthMin ? TEMPLATES.pushPullLegs : TEMPLATES.upperLowerSix;
  } else {
    sequence = TEMPLATES.sequences[daysPerWeek];
  }
  if (sequence.some((templateId) => TEMPLATES.upperDays.includes(baseOf(templateId)))) {
    const shallow = TEMPLATES.upperDays.some((upperDay) => TEMPLATES.base[upperDay]
      .filter((slot) => candidatesFor(authoredKindC6(slot)).length > 0).length < TEMPLATES.upperDepthMin);
    if (shallow) sequence = TEMPLATES.fullBodyFallback.slice(0, daysPerWeek);
  }
  return sequence.map((templateId) => ({ templateId, baseTemplateId: baseOf(templateId),
    authored: TEMPLATES.base[baseOf(templateId)].map((slot) => ({ kind: authoredKindC6(slot), variation: slot.variation === true })) }));
}

// ---- coverage credits (rule 20) ------------------------------------------------------------------
/** Exposure keys one resolved slot earns (at most one each). */
export function creditKeysC6(kind, role, record, reviewed) {
  const keys = new Set();
  const structural = COVERAGE.structuralPatterns.includes(kind.pattern);
  const qualifies = structural && COVERAGE.qualifyingRoleByIntent[kind.intent] === role;
  if (qualifies) {
    keys.add(kind.pattern);
    for (const [family, patterns] of Object.entries(COVERAGE.familyKeys)) if (patterns.includes(kind.pattern)) keys.add(family);
  }
  if (kind.pattern === SLOT_KINDS.corePattern && kind.intent === SLOT_KINDS.coreIntent && role === COVERAGE.coreRole) keys.add(A1.coreKey);
  const hamstring = COVERAGE.hamstring;
  const hamstringMovement = (structural && kind.pattern === hamstring.structuralPattern)
    || (kind.pattern === SLOT_KINDS.accessoryPattern && kind.accessoryKind === hamstring.accessoryKind);
  if (hamstringMovement && Array.isArray(record.primaryMuscles) && record.primaryMuscles.includes(hamstring.muscle)) keys.add(hamstring.key);
  if (kind.pattern === SLOT_KINDS.accessoryPattern && COVERAGE.deltAccessoryKinds.includes(kind.accessoryKind)) keys.add(kind.accessoryKind);
  const rear = COVERAGE.rearDeltFromPattern;
  if (qualifies && kind.pattern === rear.pattern && Array.isArray(reviewed?.eligibility) && reviewed.eligibility.some((entry) =>
    isRecord(entry) && entry.slotKind?.pattern === SLOT_KINDS.accessoryPattern && entry.slotKind?.intent === SLOT_KINDS.accessoryIntent
    && entry.slotKind?.accessoryKind === rear.accessoryKind && entry.reviewStatus === PRESCRIPTION.approved
    && entry.movementEligibility === PRESCRIPTION.eligible)) keys.add(rear.accessoryKind);
  return keys;
}

const REQUIREMENT_ORDER = [...Object.keys(COVERAGE.familyKeys), COVERAGE.hamstring.key, ...COVERAGE.structuralPatterns,
  A1.coreKey, ...COVERAGE.deltAccessoryKinds];

/**
 * days: [{ slots: [{ kind, role, record, reviewed }] }]; capacity = validated authored origins;
 * templateDays from templateDaysC6. Returns the requirement table (engine field names).
 */
export function coverageC6({ days, capacity, mode, templateDays, candidatesFor, reviewedFor }) {
  const counts = Object.fromEntries(COVERAGE.keys.map((key) => [key, 0]));
  for (const day of days) {
    const exposed = new Set();
    for (const slot of day.slots) for (const key of creditKeysC6(slot.kind, slot.role, slot.record, slot.reviewed)) exposed.add(key);
    for (const key of exposed) counts[key]++;
  }
  const creditsOfKind = new Map();
  const kindCredits = (kind) => {
    const key = slotKindKeyC6(kind);
    if (!creditsOfKind.has(key)) {
      const keys = new Set();
      for (const candidate of candidatesFor(kind)) {
        for (const credit of creditKeysC6(kind, candidate.packet.prescriptionRole, candidate.record, reviewedFor(candidate.exerciseId))) keys.add(credit);
      }
      creditsOfKind.set(key, keys);
    }
    return creditsOfKind.get(key);
  };
  const executable = new Set();
  for (const kind of COVERAGE.executabilityKinds) for (const key of kindCredits(slotKindC6(kind))) executable.add(key);
  const hamstringApplicable = templateDays.some((day) => day.authored.some((slot) => kindCredits(slot.kind).has(COVERAGE.hamstring.key)));
  const short = mode === 'short_session';
  const reduced = short || capacity < COVERAGE.capacityThreshold;
  const trainingDays = days.length;
  const optionalReason = short ? COVERAGE.reasons.optionalShort : COVERAGE.reasons.optionalBelowCapacity;
  const requirements = {};
  const requirement = (key, target, whenExecutable, reason) => {
    const available = executable.has(key);
    const required = target > 0 && (!whenExecutable || available);
    const achieved = counts[key];
    requirements[key] = {
      target, achieved, required, executable: available,
      status: !available ? COVERAGE.statuses.notExecutable : !required || achieved >= target ? COVERAGE.statuses.met : COVERAGE.statuses.missing,
      reason: !available ? COVERAGE.reasons.notExecutable : !required ? reason
        : achieved >= target ? COVERAGE.reasons.met : COVERAGE.reasons.below,
    };
  };
  const lowerTarget = reduced || trainingDays === COVERAGE.lowerTarget.twoDays ? COVERAGE.lowerTarget.reducedOrTwoDays : COVERAGE.lowerTarget.standard;
  const pushPull = reduced ? COVERAGE.pushPullTarget.reduced : COVERAGE.pushPullTarget.standard;
  for (const family of Object.keys(COVERAGE.familyKeys)) {
    requirement(family, COVERAGE.lowerFamilyKeys.includes(family) ? lowerTarget : pushPull, false, optionalReason);
  }
  requirement(COVERAGE.hamstring.key, COVERAGE.hamstringTarget, true, optionalReason);
  if (executable.has(COVERAGE.hamstring.key) && !hamstringApplicable) {
    Object.assign(requirements[COVERAGE.hamstring.key], { required: false, status: COVERAGE.statuses.met, reason: COVERAGE.reasons.notAuthored });
  }
  for (const pattern of COVERAGE.structuralPatterns) {
    const squat = pattern === COVERAGE.squatSubtarget.pattern && !short && trainingDays >= COVERAGE.squatSubtarget.minTrainingDays;
    requirement(pattern, !reduced || squat ? COVERAGE.structuralTarget.standard : COVERAGE.structuralTarget.reduced, true, COVERAGE.reasons.patternReduced);
  }
  const core = COVERAGE.coreTarget;
  requirement(A1.coreKey, reduced ? core.reduced : trainingDays >= core.minTrainingDaysForTwo ? core.many : core.few, true, optionalReason);
  for (const key of COVERAGE.deltAccessoryKinds) {
    requirement(key, reduced ? COVERAGE.deltTarget.reduced : COVERAGE.deltTarget.standard, true, optionalReason);
  }
  const ordered = Object.fromEntries(REQUIREMENT_ORDER.map((key) => [key, requirements[key]]));
  return { mode, coverageMode: reduced ? COVERAGE.coverageModes.reduced : COVERAGE.coverageModes.standard, capacity, requirements: ordered };
}

// ---- contributions (rules 28, 30) ----------------------------------------------------------------
const GROUPS = [...CONTRIBUTION.majorGroups, ...CONTRIBUTION.supportingGroups];

/** Prescribed group credit of one slot: primary 1, secondary 0.5 per set; the generic shoulder tag
 * assigns delt heads only through an approved reviewed mapping. Throws on an unusable mapping value. */
export function contributionC6(record, sets, deltMapping) {
  const credit = new Map();
  for (const [field, value] of [['primaryMuscles', CONTRIBUTION.primaryCredit], ['secondaryMuscles', CONTRIBUTION.secondaryCredit]]) {
    const muscles = record[field];
    if (!Array.isArray(muscles)) continue;
    for (const muscle of muscles) {
      if (muscle === CONTRIBUTION.genericShoulderTag) continue;
      credit.set(muscle, Math.max(credit.get(muscle) ?? 0, value));
    }
  }
  const groups = {};
  for (const group of GROUPS) {
    const members = CONTRIBUTION.members[group];
    groups[group] = members.length ? Math.max(...members.map((muscle) => credit.get(muscle) ?? 0)) * sets : 0;
  }
  const tagged = [record.primaryMuscles, record.secondaryMuscles].some((muscles) => Array.isArray(muscles)
    && muscles.includes(CONTRIBUTION.genericShoulderTag));
  if (tagged && deltMapping?.status === CONTRIBUTION.approvedMappingStatus) {
    for (const head of CONTRIBUTION.deltHeadGroups) {
      const value = deltMapping.credits?.[head];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('C6_DELT_MAPPING_UNUSABLE');
      groups[head] = value * sets;
    }
  }
  return groups;
}

// ---- criterion v2 (rule 28) ----------------------------------------------------------------------
export function bandC6(daysPerWeek, budgetMinutes) {
  const weeklyMinutes = daysPerWeek * budgetMinutes;
  const band = weeklyMinutes < CRITERION.bandSBelowMinutes ? 'S' : weeklyMinutes < CRITERION.bandMBelowMinutes ? 'M' : 'L';
  return { weeklyMinutes, band };
}

export function targetMinC6(group, goal, tier) {
  if (CONTRIBUTION.deltHeadGroups.includes(group)) {
    return tier === VOLUME_TARGET_MIN.beginnerTier ? VOLUME_TARGET_MIN.deltHeadsBeginner : VOLUME_TARGET_MIN.deltHeadsOther;
  }
  return goal === VOLUME_TARGET_MIN.loweredGoal || tier === VOLUME_TARGET_MIN.loweredTier
    ? VOLUME_TARGET_MIN.majorLowered : VOLUME_TARGET_MIN.majorStandard;
}

/** Applicable minimum per band: { kind: 'min', value } | { kind: 'positive' } | null (report only). */
export function applicableMinimumC6(band, group, targetMin) {
  if (band === 'L') return { kind: 'min', value: targetMin };
  if (band === 'M') {
    if (CRITERION.bigGroups.includes(group)) return { kind: 'min', value: CRITERION.bandMBigMin };
    return CRITERION.deltGroups.includes(group) ? { kind: 'min', value: CRITERION.bandMDeltMin } : null;
  }
  if (CRITERION.bigGroups.includes(group)) return { kind: 'min', value: CRITERION.bandSBigMin };
  return CRITERION.bandSPositiveGroups.includes(group) ? { kind: 'positive' } : null;
}

export function creditedShortfallC6(band, group, credited, targetMin) {
  const minimum = applicableMinimumC6(band, group, targetMin);
  if (!minimum) return null;
  return minimum.kind === 'positive' ? (credited > 0 ? 0 : 1) : Math.max(0, minimum.value - credited);
}

/** slots: [{ groups, sets }] in week order. Returns per major group credited, direct, min and reasons. */
export function criterionC6({ band, goal, tier, slots }) {
  const credited = Object.fromEntries(CONTRIBUTION.majorGroups.map((group) => [group, 0]));
  const direct = Object.fromEntries(CONTRIBUTION.majorGroups.map((group) => [group, 0]));
  for (const slot of slots) {
    for (const group of CONTRIBUTION.majorGroups) {
      credited[group] += slot.groups[group];
      if (slot.groups[group] / slot.sets === 1) direct[group] += slot.sets;
    }
  }
  const reasons = CRITERION.reasons;
  const groups = {};
  for (const group of CONTRIBUTION.majorGroups) {
    const min = targetMinC6(group, goal, tier);
    const value = credited[group];
    const cell = [];
    const big = CRITERION.bigGroups.includes(group);
    if (band === 'L') {
      if (!(value >= min)) cell.push(reasons.belowTargetMin);
    } else if (band === 'M') {
      if (big && !(value >= CRITERION.bandMBigMin)) cell.push(reasons.below4);
      if (CRITERION.deltGroups.includes(group) && !(value >= CRITERION.bandMDeltMin)) cell.push(reasons.below3);
    } else {
      if (big && !(value >= CRITERION.bandSBigMin)) cell.push(reasons.below2);
      if (CRITERION.bandSPositiveGroups.includes(group) && !(value > 0)) cell.push(reasons.zero);
    }
    const directRequired = CRITERION.directBands.includes(band) && big;
    if (directRequired && !(direct[group] > 0)) cell.push(reasons.noDirect);
    groups[group] = { credited: value, direct: direct[group], min, applicableMinimum: applicableMinimumC6(band, group, min),
      directRequired, reasons: cell };
  }
  return { band, groups };
}

// ---- A1 week checks (rules 22, 23, 24, 26, 27) ---------------------------------------------------
/** Rule 22: more than one structural primary of the same pattern in a day. */
export function sessionPrimaryDoublesC6(kindsByDay) {
  const doubles = [];
  kindsByDay.forEach((kinds, dayIndex) => {
    for (const pattern of A1.sessionPrimaryPatterns) {
      const count = kinds.filter((kind) => kind.intent === SLOT_KINDS.primaryIntent && kind.pattern === pattern).length;
      if (count > 1) doubles.push({ dayIndex, pattern, count });
    }
  });
  return doubles;
}

/** Rules 23/24: accessory slots of one kind with their served sets and C6 minimum. */
export function accessoryDoseC6(slotsByDay, accessoryKind) {
  const packets = [];
  for (const slots of slotsByDay) for (const slot of slots) {
    if (slot.kind.pattern === SLOT_KINDS.accessoryPattern && slot.kind.accessoryKind === accessoryKind) {
      packets.push({ sets: slot.sets, min: slot.packet.sets.min });
    }
  }
  return { packets, dosed: packets.some((packet) => packet.sets >= packet.min) };
}

/** Rule 26: per-day deadlift-family and same-pattern counts over final packets; missing data refuses. */
export function rule7C6(recordsByDay) {
  const days = [];
  const missing = [];
  recordsByDay.forEach((records, dayIndex) => {
    const patterns = {};
    let deadlifts = 0;
    records.forEach((record, slotIndex) => {
      if (typeof record.primaryPattern !== 'string' || record.primaryPattern === '' || typeof record.primaryFamilyId !== 'string'
          || record.primaryFamilyId === '' || !Array.isArray(record.componentFamilyIds)
          || record.componentFamilyIds.some((family) => typeof family !== 'string')) {
        missing.push({ dayIndex, slotIndex });
        return;
      }
      patterns[record.primaryPattern] = (patterns[record.primaryPattern] ?? 0) + 1;
      if ([record.primaryFamilyId, ...record.componentFamilyIds].some((family) => RULE7.deadliftFamilies.includes(family))) deadlifts++;
    });
    days.push({ dayIndex, deadlifts, patterns });
  });
  return { days, missing };
}

/** Rule 27: adjacent sessions in order both heavy; the wrap-around (last to first) is reported only. */
export function recoveryCountsC6(heavy) {
  let orderConflicts = 0;
  for (let i = 1; i < heavy.length; i++) if (heavy[i - 1] && heavy[i]) orderConflicts++;
  const wrapAroundConflicts = heavy.length > 1 && heavy[heavy.length - 1] && heavy[0] ? 1 : 0;
  return { orderConflicts, wrapAroundConflicts };
}

