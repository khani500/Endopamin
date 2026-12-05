/** C6 policy snapshot v1 (sign-off 2 step 1C, design v2 section 4.2). Data only: deep-frozen
 * literals, no functions, no module dependencies. Every value that decides a C6 result is listed
 * here with its source file and line range at Registry db29f5a (core files are unchanged since
 * db29f5a; the two Session M staging files are pinned at their current bytes).
 * Each value is verified against its source by tests/c6PolicyData.lock.test.mjs, which also
 * asserts that every export below is covered. Any engine change turns that test red and forces a
 * snapshot review; values are never edited to make a test pass.
 */
const F = Object.freeze;

export const C6_POLICY_SNAPSHOT_VERSION = 'c6-policy-snapshot.v1';

/** sha256 of each source file the snapshot was taken from (paths relative to the Registry root). */
export const SOURCE_PINS = F({
  'core/lib/plan/prescriptionResolver.js': '6cdc41da97a176632635f4a76884e69968d59df834f19e1504369a4b19437fe9',
  'core/lib/plan/sessionDurationV3.js': '0663d413ae437566075234ec2f54aceff453f346bb653db7021e86c843cb6cc5',
  'core/lib/plan/sessionTiming.js': '10217568bcaa21bab112e3848e0257398a05b002dda5e94eea4bfa6614fbff7f',
  'core/lib/plan/resolvedSlotContract.js': '81cb39bb2556b3a2d3a6d2a1c7b9775f3fa70f9b105cf6c62bd9860b5479aefc',
  'core/lib/plan/weeklyTemplateV3.js': 'b8093fcd274408ee3350bcad97b487a9e7bc31c087ac980b36a10c8dcdd4b4bf',
  'core/lib/plan/weeklyCoverageV3.js': '282eb7772dbe53a79fadf48ed5eebcfc5d683885c06c0cfd4a66922627f3b8d1',
  'core/lib/plan/muscleVolumeGroups.js': '642e1a321746d2b341f73449d585e882530078af248b5d2cb082235c07d22ee1',
  'core/lib/plan/volumePrescriptionV3.js': '15d38d6cef5f845d8a0299a7c408b56158087034b78538ae7129916f345c988b',
  'core/lib/plan/equipmentContract.js': 'd0cf1f651ac12b6c92e727be7649e2a47f7f935d3710b76a0715bb119dffb907',
  'core/lib/plan/slotEligibility.js': '79b9b6048d8e3258e74bdccbcec89f9bbf96683f38fedf146cbd0b57c808e329',
  'core/lib/plan/exerciseResolver.v2.js': '3f5587431f12596845d90eac21f7af501f128535f6cc26ca76adab7e310abec1',
  'core/lib/plan/sessionDeliveryPolicy.js': '332be1cde9df2c13f8d13a580295860398c87cc8e25497fe2f1c7c2cfabe1d73',
  'core/lib/plan/slotPriorityV3.js': '45115f41f93d4c03a6b5e1bee0fc773f0f9bdbc30f9ad73182b8f56be80a82de',
  'core/lib/plan/templateVolumeAllocatorV3.js': '17d44fca24b7a171c36553019096938d05fed92fd7dfc8a3c7fac145dc0542e8',
  'core/lib/plan/sessionBudgetV3.js': 'ad86de30853e10258aeb8d0b3ed3b484f87badf78ec988ad367c8ae9ea0b2dd5',
  'core/lib/plan/v3ShadowDelivery.js': '5c64e412363853077f46042006679b2c4d4fdf0191fc95d2f75574f39dc271f4',
  'core/lib/plan/planDataMapperV2.js': '5996de01703d8138595b4d9ee285eb6e37f1c02da9aa362d5b992c8e114da5ff',
  'core/lib/plan/engineServingV1.js': 'd5aa525f7222bdd0c2f86aa63db95cf616663fbff254e96a12a5065bd41ed18d',
  'core/lib/plan/trainingCalendarV1.js': 'efea0e3ba65a59dd9c9754b4f20969cb2c36f53c3ea1937b8b6a4f4a6e30e679',
});

/** sha256 of the frozen K1 evaluator files that hold the criterion v2 and A1 Amendment 1 values
 * (paths relative to ENDOPAMIN_PROBES; hashes equal the K1 tool README pins). */
export const ORACLE_SOURCE_PINS = F({
  'm2_p3/tools_p3_v1/s4m_criterion_v2_v1.mjs': '96ec064402733b2f221e155eeacb2326f0ea0c169b0392cce3059793a456d780',
  'm2_A1_eval/evaluators_a1_v1.mjs': '675346493df0282e670393e93e9bee1717e1ca10d649f6efae3ca2c5ef9eb6f9',
  'm2_p3/tools_p3_v1/p3_compare_v1.mjs': '23ee540814f80275c6040a3361dfc6d653f17ed4897127c00692a97f6b8cc391',
  'm2_p3/tools_p3_v1/s4m_evaluate_v1.mjs': 'e5e475038140dbf9e11bdc9fbb2c932202872501dab2e1e6adbd6d5e0a1935af',
});

/** Stage-1 scope (design 6.1 rule 2; freeze A.5; engineServingV1.js 25-29). */
export const SCOPE = F({
  daysPerWeek: F([4, 5, 6]),
  storedMinutes: F([30, 45, 60, 90]),
  goals: F(['muscle_gain', 'fat_loss', 'endurance']),
  tiers: F(['beginner', 'intermediate', 'advanced']),
  equipmentContractRevision: 'home_kit_v1',
  mode: 'standard',
});

/** sessionDurationV3.js 1-30: stored minutes to the fitting budget (90 -> 75) and the per-budget row. */
export const DURATION = F({
  storedToBudgetMinutes: F({ 20: 20, 30: 30, 45: 45, 60: 60, 90: 75 }),
  policyByBudgetMinutes: F({
    20: F({ mode: 'short_session', warmupSeconds: 180 }),
    30: F({ mode: 'standard', warmupSeconds: 300 }),
    45: F({ mode: 'standard', warmupSeconds: 480 }),
    60: F({ mode: 'standard', warmupSeconds: 480 }),
    75: F({ mode: 'standard', warmupSeconds: 480 }),
  }),
});

/** sessionTiming.js 12-13, 42-59; sessionBudgetV3.js 12; v3ShadowDelivery.js 24; planDataMapperV2.js 176-182. */
export const TIMING = F({
  transitionSeconds: 60,
  secondsPerRep: F({ compound: 4, isolation: 3, core: 3 }),
  perSideMultiplier: 2,
  unilateralExtraSeconds: 10,
  rawSecondsEpsilon: 60e-9,
  estimateRoundingOffsetSeconds: 1e-6,
  secondsPerMinute: 60,
});

/** prescriptionResolver.js 11-178 (rows 35-61; exceptions 63-84, 123-156; packet 157-177). */
export const PRESCRIPTION = F({
  resolverVersion: 'prescription-resolver.v1',
  goals: F(['muscle_gain', 'fat_loss', 'endurance']),
  tiers: F(['beginner', 'intermediate', 'advanced']),
  modes: F(['standard', 'short_session']),
  roles: F(['primary', 'accessory_compound', 'isolation', 'core']),
  measures: F(['reps', 'duration']),
  mechanics: F(['compound', 'isolation', 'static', 'undetermined']),
  mechanicReviewStatuses: F(['approved', 'open']),
  countingContracts: F([
    F(['bilateral', 'not_applicable']), F(['unilateral', 'per_side']),
    F(['alternating', 'per_side']), F(['alternating', 'total']),
  ]),
  requiredApprovedReviewFields: F(['measure', 'countBasis', 'laterality']),
  approved: 'approved',
  eligible: 'eligible',
  fits: 'fits',
  beginnerAccessValues: F(['allowed', 'not_allowed']),
  beginnerAllowed: 'allowed',
  enduranceGoal: 'endurance',
  // [reps, sets by tier B/I/A, rest, RIR by tier B/I/A]
  gainRows: F({
    primary: F({ reps: F([6, 10]), setsByTier: F([F([2, 3]), F([3, 4]), F([3, 4])]), rest: F([120, 180]), rirByTier: F([F([2, 3]), F([1, 3]), F([1, 2])]) }),
    accessory_compound: F({ reps: F([8, 12]), setsByTier: F([F([2, 3]), F([3, 3]), F([3, 4])]), rest: F([90, 120]), rirByTier: F([F([2, 3]), F([1, 2]), F([1, 2])]) }),
    isolation: F({ reps: F([10, 15]), setsByTier: F([F([2, 3]), F([3, 3]), F([3, 3])]), rest: F([60, 90]), rirByTier: F([F([2, 3]), F([1, 2]), F([1, 2])]) }),
  }),
  enduranceRows: F({
    primary: F({ reps: F([10, 15]), setsByTier: F([F([2, 3]), F([3, 3]), F([3, 3])]), rest: F([60, 90]), rirByTier: F([F([2, 3]), F([2, 3]), F([2, 3])]) }),
    accessory_compound: F({ reps: F([12, 20]), setsByTier: F([F([2, 3]), F([3, 3]), F([3, 3])]), rest: F([45, 75]), rirByTier: F([F([2, 3]), F([2, 3]), F([2, 3])]) }),
    isolation: F({ reps: F([15, 20]), setsByTier: F([F([2, 3]), F([3, 3]), F([3, 3])]), rest: F([30, 60]), rirByTier: F([F([2, 3]), F([2, 3]), F([2, 3])]) }),
  }),
  coreRow: F({
    setsByTier: F([F([2, 2]), F([2, 3]), F([3, 3])]),
    reps: F([10, 15]),
    durationByTier: F([F([20, 30]), F([30, 45]), F([30, 60])]),
    rest: F([45, 60]),
    rir: F([2, 3]),
    durationTechniqueStop: 'Stop when your form starts to break.',
  }),
  roleByIntent: F({
    structural_primary: F(['primary']),
    structural_secondary: F(['accessory_compound', 'isolation']),
    accessory: F(['accessory_compound', 'isolation']),
    core: F(['core']),
  }),
  exception: F({
    sectionType: 'SECTION8_EXCEPTION',
    resistanceAdjustmentType: 'RESISTANCE_ADJUSTMENT',
    allowedRuleIds: F(['E1', 'E2', 'E3', 'E5', 'E6', 'E7']),
    techniqueStopRuleIds: F(['E3', 'E5']),
    e7RuleId: 'E7',
    applicability: 'applies',
    status: 'resolved_by_value',
    targetRirMax: 4,
  }),
  e7: F({ endpoint: 'rir_or_ceiling', ceiling: 20, repsMax: 20, effortTargetMayBeUnmet: true }),
  shortSessionSets: F([2, 2]),
  rowIdPrefix: 'prescription-v2',
  effort: F({ withoutTargetRir: 'technique_stop', supplementary: 'rir_supplementary', target: 'target_rir' }),
});

/** Closed slot-kind schema: prescriptionResolver.js 15-16, 23-32; slotEligibility.js 10-29. */
export const SLOT_KINDS = F({
  structuralPatterns: F(['SQ', 'HG', 'LU', 'HPU', 'HPL', 'VPU', 'VPL']),
  structuralIntents: F(['structural_primary', 'structural_secondary']),
  primaryIntent: 'structural_primary',
  secondaryIntent: 'structural_secondary',
  corePattern: 'CORE',
  coreIntent: 'core',
  accessoryPattern: 'ACC',
  accessoryIntent: 'accessory',
  accessoryKinds: F(['biceps', 'triceps', 'lateral_delts', 'rear_delts', 'calves', 'ham_knee_flexion', 'glutes']),
  slotSources: F({ authored: 'base_template', optional: 'optional_addition' }),
  workingSetType: 'working',
});

// Slot-kind literals used by the template, optional-kind and coverage blocks below.
const SP_SQ = F({ pattern: 'SQ', intent: 'structural_primary' });
const SP_HG = F({ pattern: 'HG', intent: 'structural_primary' });
const SP_LU = F({ pattern: 'LU', intent: 'structural_primary' });
const SP_HPU = F({ pattern: 'HPU', intent: 'structural_primary' });
const SP_HPL = F({ pattern: 'HPL', intent: 'structural_primary' });
const SP_VPU = F({ pattern: 'VPU', intent: 'structural_primary' });
const SP_VPL = F({ pattern: 'VPL', intent: 'structural_primary' });
const SS_SQ = F({ pattern: 'SQ', intent: 'structural_secondary' });
const SS_HG = F({ pattern: 'HG', intent: 'structural_secondary' });
const SS_LU = F({ pattern: 'LU', intent: 'structural_secondary' });
const SS_HPU = F({ pattern: 'HPU', intent: 'structural_secondary' });
const SS_HPL = F({ pattern: 'HPL', intent: 'structural_secondary' });
const SS_VPU = F({ pattern: 'VPU', intent: 'structural_secondary' });
const SS_VPL = F({ pattern: 'VPL', intent: 'structural_secondary' });
const SSV_SQ = F({ pattern: 'SQ', intent: 'structural_secondary', variation: true });
const SSV_HPU = F({ pattern: 'HPU', intent: 'structural_secondary', variation: true });
const SSV_HPL = F({ pattern: 'HPL', intent: 'structural_secondary', variation: true });
const SSV_VPL = F({ pattern: 'VPL', intent: 'structural_secondary', variation: true });
const ACC_BICEPS = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'biceps' });
const ACC_TRICEPS = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'triceps' });
const ACC_LATERAL_DELTS = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'lateral_delts' });
const ACC_REAR_DELTS = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'rear_delts' });
const ACC_CALVES = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'calves' });
const ACC_HAM_KNEE_FLEXION = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'ham_knee_flexion' });
const ACC_GLUTES = F({ pattern: 'ACC', intent: 'accessory', accessoryKind: 'glutes' });
const CORE_KIND = F({ pattern: 'CORE', intent: 'core' });

/** weeklyTemplateV3.js 13-39, 113-122, 186-225 (standard mode only). */
export const TEMPLATES = F({
  base: F({
    'FB-A': F([SP_SQ, SP_HPU, SP_HPL, SS_HG, SS_VPU, SS_VPL, ACC_LATERAL_DELTS, CORE_KIND]),
    'FB-B': F([SP_HG, SP_VPU, SP_VPL, SS_LU, SS_HPU, SS_HPL, ACC_REAR_DELTS, CORE_KIND]),
    'FB-C': F([SP_LU, SP_HPU, SP_VPL, SS_HG, SS_VPU, SS_HPL, CORE_KIND]),
    U1: F([SP_HPU, SP_HPL, SS_VPU, SS_VPL, ACC_BICEPS, ACC_LATERAL_DELTS]),
    U2: F([SP_VPU, SP_VPL, SS_HPU, SS_HPL, ACC_REAR_DELTS, ACC_TRICEPS]),
    L1: F([SP_SQ, SS_HG, SS_LU, ACC_HAM_KNEE_FLEXION, ACC_CALVES, CORE_KIND]),
    L2: F([SP_HG, SSV_SQ, SS_LU, ACC_CALVES, CORE_KIND]),
    'Push-1': F([SP_HPU, SS_VPU, SSV_HPU, ACC_LATERAL_DELTS, ACC_TRICEPS]),
    'Push-2': F([SP_VPU, SS_HPU, SSV_HPU, ACC_LATERAL_DELTS, ACC_TRICEPS]),
    'Pull-1': F([SP_VPL, SS_HPL, SSV_VPL, ACC_REAR_DELTS, ACC_BICEPS]),
    'Pull-2': F([SP_HPL, SS_VPL, SSV_HPL, ACC_REAR_DELTS, ACC_BICEPS]),
    'Legs-1': F([SP_SQ, SS_HG, SS_LU, ACC_HAM_KNEE_FLEXION, ACC_CALVES, CORE_KIND]),
    'Legs-2': F([SP_HG, SSV_SQ, SS_LU, ACC_CALVES, CORE_KIND]),
  }),
  sequences: F({
    2: F(['FB-A', 'FB-B']),
    3: F(['FB-A', 'FB-B', 'FB-C']),
    4: F(['U1', 'L1', 'U2', 'L2']),
    5: F(['U1', 'L1', 'U2', 'L2', 'FB-C']),
  }),
  pushPullLegs: F(['Push-1', 'Pull-1', 'Legs-1', 'Push-2', 'Pull-2', 'Legs-2']),
  upperLowerSix: F(['U1', 'L1', 'U2', 'L2', 'U1-variation', 'L1-variation']),
  fullBodyFallback: F(['FB-A', 'FB-B', 'FB-C', 'FB-A-variation', 'FB-B-variation', 'FB-C-variation']),
  sixDays: 6,
  upperDays: F(['U1', 'U2']),
  pushPatterns: F(['HPU', 'VPU']),
  pullPatterns: F(['HPL', 'VPL']),
  pplDepthMin: 3,
  upperDepthMin: 2,
  variationSuffix: '-variation',
});

/** Optional-addition kinds (F1): templateVolumeAllocatorV3.js 24-25; slotPriorityV3.js 23-26. */
export const OPTIONAL_SLOT_KINDS = F([
  SS_SQ, SS_HPU, SS_HPL, SS_HG, SS_VPU, SS_VPL, SS_LU,
  ACC_HAM_KNEE_FLEXION, ACC_LATERAL_DELTS, ACC_REAR_DELTS, ACC_CALVES, ACC_BICEPS, ACC_TRICEPS, ACC_GLUTES,
  CORE_KIND,
]);

/** weeklyCoverageV3.js 15-16, 30-74, 77-103, 180-231. */
export const COVERAGE = F({
  structuralPatterns: F(['SQ', 'HG', 'LU', 'HPU', 'HPL', 'VPU', 'VPL']),
  keys: F(['SQ', 'HG', 'LU', 'HPU', 'HPL', 'VPU', 'VPL', 'CORE', 'knee', 'hinge', 'push', 'pull', 'hamstring_primary', 'lateral_delts', 'rear_delts']),
  familyKeys: F({ knee: F(['SQ', 'LU']), hinge: F(['HG']), push: F(['HPU', 'VPU']), pull: F(['HPL', 'VPL']) }),
  lowerFamilyKeys: F(['knee', 'hinge']),
  qualifyingRoleByIntent: F({ structural_primary: 'primary', structural_secondary: 'accessory_compound' }),
  coreRole: 'core',
  hamstring: F({ key: 'hamstring_primary', structuralPattern: 'HG', accessoryKind: 'ham_knee_flexion', muscle: 'hamstrings' }),
  deltAccessoryKinds: F(['lateral_delts', 'rear_delts']),
  rearDeltFromPattern: F({ pattern: 'HPL', accessoryKind: 'rear_delts' }),
  executabilityKinds: F([
    SP_SQ, SS_SQ, SP_HG, SS_HG, SP_LU, SS_LU, SP_HPU, SS_HPU,
    SP_HPL, SS_HPL, SP_VPU, SS_VPU, SP_VPL, SS_VPL,
    CORE_KIND, ACC_LATERAL_DELTS, ACC_REAR_DELTS, ACC_HAM_KNEE_FLEXION,
  ]),
  capacityThreshold: 10,
  lowerTarget: F({ standard: 2, reducedOrTwoDays: 1, twoDays: 2 }),
  pushPullTarget: F({ standard: 2, reduced: 1 }),
  structuralTarget: F({ standard: 1, reduced: 0 }),
  squatSubtarget: F({ pattern: 'SQ', minTrainingDays: 3 }),
  coreTarget: F({ reduced: 0, minTrainingDaysForTwo: 3, many: 2, few: 1 }),
  deltTarget: F({ standard: 1, reduced: 0 }),
  hamstringTarget: 1,
  statuses: F({ met: 'met', missing: 'missing', notExecutable: 'not_executable' }),
  reasons: F({
    notExecutable: 'NO_EXECUTABLE_APPROVED_CANDIDATE',
    optionalShort: 'OPTIONAL_IN_SHORT_MODE',
    optionalBelowCapacity: 'OPTIONAL_BELOW_CAPACITY_10',
    met: 'MET_WEEKLY_TARGET',
    below: 'BELOW_WEEKLY_TARGET',
    notAuthored: 'NOT_AUTHORED_FOR_CONTEXT',
    patternReduced: 'PATTERN_NOT_REQUIRED_IN_REDUCED_MODE',
  }),
  coverageModes: F({ standard: 'standard', reduced: 'reduced' }),
});

/** muscleVolumeGroups.js 10-16, 28-79; reviewed delt-head mapping use (72-76). */
export const CONTRIBUTION = F({
  majorGroups: F(['chest', 'back', 'quadriceps', 'hamstrings', 'glutes', 'front_delts', 'side_delts', 'rear_delts']),
  supportingGroups: F(['biceps', 'triceps', 'calves', 'abdominals']),
  deltHeadGroups: F(['front_delts', 'side_delts', 'rear_delts']),
  diagnosticMuscles: F(['abductors', 'adductors', 'forearms', 'lower back', 'neck', 'traps']),
  members: F({
    chest: F(['chest']), back: F(['lats', 'middle back']), quadriceps: F(['quadriceps']), hamstrings: F(['hamstrings']),
    glutes: F(['glutes']), front_delts: F([]), side_delts: F([]), rear_delts: F([]),
    biceps: F(['biceps']), triceps: F(['triceps']), calves: F(['calves']), abdominals: F(['abdominals']),
  }),
  primaryCredit: 1,
  secondaryCredit: 0.5,
  genericShoulderTag: 'shoulders',
  approvedMappingStatus: 'approved',
  warmupSetType: 'warmup',
});

/** volumePrescriptionV3.js 8-19: target minimums per major group. */
export const VOLUME_TARGET_MIN = F({
  majorStandard: 12,
  majorLowered: 8,
  loweredGoal: 'endurance',
  loweredTier: 'beginner',
  deltHeadsBeginner: 4,
  deltHeadsOther: 6,
  beginnerTier: 'beginner',
});

/** equipmentContract.js 47-51, 53-66, 79-85, 137-168, 228-282 (home_kit_v1). */
export const EQUIPMENT = F({
  revision: 'home_kit_v1',
  buckets: F({
    full_gym: F(['bodyweight', 'barbell', 'dumbbell', 'cable', 'machine', 'kettlebell', 'bands', 'plate', 'pullup_bar',
      'exercise_ball', 'foam_roller', 'medicine_ball', 'suspension', 'conditioning_tool', 'sled', 'strongman', 'bench', 'chair']),
    home_full: F(['bodyweight', 'dumbbell', 'bands', 'kettlebell', 'exercise_ball', 'foam_roller', 'door_anchor', 'chair']),
    home_basic: F(['bodyweight', 'bands', 'foam_roller', 'exercise_ball', 'door_anchor', 'chair']),
    bodyweight: F(['bodyweight', 'bands', 'door_anchor', 'chair']),
  }),
  extraTokens: F(['bands', 'pullup_bar', 'door_anchor']),
  doorAnchorToken: 'door_anchor',
  doorAnchorRequires: 'bands',
  exemptToken: 'bodyweight',
});

/** exerciseResolver.v2.js 21, 36-43, 60-80, 217-242, 338-352 (hard gate without injuries). */
export const HARD_ELIGIBILITY = F({
  skillRanks: F({ beginner: 1, intermediate: 2, advanced: 3 }),
  defaultSkillRank: 2,
  libraryOnly: 'library_only',
  eligiblePlanEligibility: 'eligible',
  excludedPolicyStatus: 'excluded',
  heldReviewStatus: 'hold_pending_media',
});

/** slotPriorityV3.js 18, 117-120; A1 Amendment 1 section A. */
export const RULE7 = F({
  deadliftFamilies: F(['fam.deadlift_conventional', 'fam.deadlift_trapbar', 'fam.deadlift_romanian', 'fam.deadlift_sumo']),
  maxDeadliftsPerDay: 1,
  maxSamePatternPerDay: 2,
});

/** sessionDeliveryPolicy.js 4. */
export const DELIVERY = F({ minMainExercises: 2 });

/** Criterion v2: ENDOPAMIN_PROBES m2_p3/tools_p3_v1/s4m_criterion_v2_v1.mjs 16-85 (bands S/M/L). */
export const CRITERION = F({
  bigGroups: F(['chest', 'back', 'quadriceps', 'hamstrings', 'glutes']),
  deltGroups: F(['front_delts', 'side_delts', 'rear_delts']),
  bandSBelowMinutes: 90,
  bandMBelowMinutes: 180,
  stage1Bands: F(['M', 'L']),
  directBands: F(['M', 'L']),
  bandSBigMin: 2,
  bandSPositiveGroups: F(['front_delts', 'rear_delts']),
  bandMBigMin: 4,
  bandMDeltMin: 3,
  reasons: F({
    below2: 'CREDITED_BELOW_2', below3: 'CREDITED_BELOW_3', below4: 'CREDITED_BELOW_4', zero: 'ZERO',
    belowTargetMin: 'BELOW_TARGET_MIN', noDirect: 'NO_DIRECT',
  }),
});

/** A1 section 4 with Amendment 1: m2_A1_eval/evaluators_a1_v1.mjs 12-14, 76-98; p3_compare_v1.mjs 311-323;
 * s4m_evaluate_v1.mjs 47-65 (failed-item keys); sessionBudgetV3.js 31-37 (order conflicts). */
export const A1 = F({
  sessionPrimaryPatterns: F(['SQ', 'LU', 'HG', 'HPU', 'VPU', 'HPL', 'VPL']),
  nonMainLiftKeys: F(['CORE', 'hamstring_primary', 'lateral_delts', 'rear_delts']),
  heavyPatterns: F(['SQ', 'HG']),
  heavyIntent: 'structural_primary',
  calvesKind: 'calves',
  lateralDeltsKind: 'lateral_delts',
  coreKey: 'CORE',
  lateralDeltsKey: 'lateral_delts',
});

/** plan_data v2 (freeze A.1-A.6, design 3.1/3.2): planDataMapperV2.js 22-52, 128-135, 184-223, 283-291. */
export const PLAN_DATA = F({
  schemaVersion: 2,
  source: 'engine_a',
  roles: F(['primary', 'accessory_compound', 'isolation', 'core']),
  measures: F(['reps', 'duration']),
  countingPairs: F([
    F(['bilateral', 'not_applicable']), F(['unilateral', 'per_side']),
    F(['alternating', 'per_side']), F(['alternating', 'total']),
  ]),
  mechanics: F(['compound', 'isolation', 'static', 'undetermined']),
  efforts: F(['target_rir', 'technique_stop']),
  selectedMinutes: F([30, 45, 60, 90]),
  calendarSources: F({ default: 'default', alternative: 'user_alternative', kept: 'user_kept' }),
  fullBodyBases: F(['FB-A', 'FB-B', 'FB-C', 'FB-A-variation', 'FB-B-variation', 'FB-C-variation']),
  fullBodyTitle: 'Full Body',
  titleMergeTable: F([
    F(['Chest', F(['chest'])]),
    F(['Back', F(['back'])]),
    F(['Shoulders', F(['front_delts', 'side_delts', 'rear_delts'])]),
    F(['Quads', F(['quadriceps'])]),
    F(['Hamstrings', F(['hamstrings'])]),
    F(['Glutes', F(['glutes'])]),
    F(['Arms', F(['biceps', 'triceps'])]),
    F(['Calves', F(['calves'])]),
    F(['Core', F(['abdominals'])]),
  ]),
  titleSeparator: ' & ',
  titleLabelLimit: 2,
  requiredExtensionSeconds: 0,
  firstScheduleRevision: 1,
  e7RepsMax: 20,
  e7Endpoint: 'rir_or_ceiling',
});

/** Calendar design v2 section 4 (trainingCalendarV1.js 9-18, 22-31). Monday = 0 .. Sunday = 6. */
export const CALENDAR = F({
  weekdayNames: F(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']),
  preferredWeekdays: F({
    2: F([0, 3]),
    3: F([0, 2, 4]),
    4: F([0, 1, 3, 4]),
    5: F([0, 1, 3, 4, 5]),
    6: F([0, 1, 2, 3, 4, 5]),
  }),
  heavyPatterns: F(['SQ', 'HG']),
  heavyIntent: 'structural_primary',
  dayTypes: F({ training: 'training', rest: 'rest' }),
});
