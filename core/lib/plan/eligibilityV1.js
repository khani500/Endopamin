/** Engine A eligibility v1 (sign-off 2, step 1A). Pure; no I/O.
 * Input: ONE normalized adapter result (Server normalizeEngineProfile with
 * equipmentContractRevision 'home_kit_v1'). Output: an offer with the roster id, or a closed code.
 * The id's extras segment is the first-listed representative of the resolved capability, found by
 * the same traversal as the home_kit_v1 matrix (bucket order, then extras masks in ascending order).
 * A valid redundant extra keeps eligibility: equal token sets map to the same id.
 */
import {
  EQUIPMENT_EXTRA_TOKENS, EQUIPMENT_STATUS_OK, validateEquipmentExtras, resolveEquipmentCapability,
} from './equipmentContract.js';
import { ELIGIBILITY_ROSTER_V1 } from './eligibilityRosterV1.js';

export const ELIGIBILITY_V1_REVISION = 'home_kit_v1';
export const ELIGIBILITY_V1_CODES = Object.freeze([
  'ADAPTER_NOT_OK', 'PRIORITY_MUSCLE', 'INJURY_NOT_NONE', 'HEALTH_NOT_NONE',
  'INPUT_MISSING', 'EQUIPMENT_UNRESOLVED', 'NOT_IN_ROSTER', 'EFFORT_NOT_IN_PLAN_DATA_SCHEMA',
]);

/** Stage-1 exclusions (ruling 2026-12-03, C6_DIAG_D2_CAUSE_REPORT_v1): roster ids whose week carries
 * effort 'rir_supplementary', which plan_data does not support yet. They stay in ELIGIBILITY_ROSTER_V1
 * (sign-off 1 provenance, 422) and are not offered. Offered = roster minus these ids (420).
 * STAGE1_EXCLUSIONS_V1_SHA256 = sha256 of the sorted ids joined with "\n". */
export const STAGE1_EXCLUSIONS_V1 = Object.freeze([
  'home_full/advanced/endurance/5/60/extras=none',
  'home_full/advanced/endurance/5/60/extras=pullup_bar',
]);
export const STAGE1_EXCLUSIONS_V1_SHA256 = '8eeaacf414ea9fa4ddb4c307c3b25ecb40df65331caeead5aa1cb9715255293a';

const OPTIONS = Object.freeze({ revision: ELIGIBILITY_V1_REVISION });
const BUCKET_ORDER = Object.freeze(['full_gym', 'home_full', 'home_basic', 'bodyweight']);
const ROSTER = new Set(ELIGIBILITY_ROSTER_V1);
const EXCLUDED = new Set(STAGE1_EXCLUSIONS_V1);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const text = (value) => typeof value === 'string' && value.trim() !== '';
const capabilityKey = (bucket, tokens) => bucket + '|' + JSON.stringify([...tokens].sort());
const sameList = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length
  && left.every((value, index) => value === right[index]);
const no = (code) => ({ offered: false, code });

function buildCapabilities() {
  const capabilities = [];
  for (const bucket of BUCKET_ORDER) {
    const seen = new Set();
    for (let mask = 0; mask < 2 ** EQUIPMENT_EXTRA_TOKENS.length; mask++) {
      const extras = EQUIPMENT_EXTRA_TOKENS.filter((_, index) => mask & (1 << index));
      const checked = validateEquipmentExtras(extras, OPTIONS);
      if (!checked.ok) continue;
      const capability = resolveEquipmentCapability(bucket, checked.value, OPTIONS);
      // A refused capability is left out, so no profile can match it (fail closed).
      if (capability.equipmentStatus !== EQUIPMENT_STATUS_OK) continue;
      const key = capabilityKey(bucket, capability.availableEquipment);
      if (seen.has(key)) continue;
      seen.add(key);
      capabilities.push(Object.freeze({
        bucket, key,
        extras: Object.freeze([...checked.value]),
        availableEquipment: Object.freeze([...capability.availableEquipment]),
        capabilityId: bucket + '/extras=' + (checked.value.join('+') || 'none'),
      }));
    }
  }
  return Object.freeze(capabilities);
}

/** The home_kit_v1 capabilities, built once at module load (expected: 8). */
export const ELIGIBILITY_V1_CAPABILITIES = buildCapabilities();
const CAPABILITY_BY_KEY = new Map(ELIGIBILITY_V1_CAPABILITIES.map((capability) => [capability.key, capability]));

function resolveRosterProfile(adapterResult) {
  if (!record(adapterResult) || adapterResult.ok !== true || !record(adapterResult.context)) return no('ADAPTER_NOT_OK');
  const context = adapterResult.context;
  if (!Array.isArray(context.priorityMuscles)) return no('INPUT_MISSING');
  if (context.priorityMuscles.length !== 0) return no('PRIORITY_MUSCLE');
  if (!record(adapterResult.injuryState) || adapterResult.injuryState.kind !== 'none') return no('INJURY_NOT_NONE');
  if (!record(adapterResult.healthState) || adapterResult.healthState.kind !== 'none') return no('HEALTH_NOT_NONE');
  const { storedDurationMinutes, daysPerWeek, tier, goal, equipmentBucket, equipmentContext } = context;
  if (!Number.isInteger(storedDurationMinutes) || !Number.isInteger(daysPerWeek)
      || !text(tier) || !text(goal) || !text(equipmentBucket)) return no('INPUT_MISSING');

  // Equipment: both revision stamps, then validated extras, then the exact token set.
  if (context.equipmentContractRevision !== ELIGIBILITY_V1_REVISION || !record(equipmentContext)
      || equipmentContext.equipmentContractRevision !== ELIGIBILITY_V1_REVISION
      || equipmentContext.goal !== goal || !Array.isArray(equipmentContext.availableEquipment)
      || equipmentContext.availableEquipment.some((token) => typeof token !== 'string')) return no('EQUIPMENT_UNRESOLVED');
  const tokens = equipmentContext.availableEquipment;
  const checked = validateEquipmentExtras(tokens.filter((token) => EQUIPMENT_EXTRA_TOKENS.includes(token)), OPTIONS);
  if (!checked.ok) return no('EQUIPMENT_UNRESOLVED');
  const resolved = resolveEquipmentCapability(equipmentBucket, checked.value, OPTIONS);
  if (resolved.equipmentStatus !== EQUIPMENT_STATUS_OK || resolved.equipmentBucket !== equipmentBucket
      || !sameList(resolved.availableEquipment, tokens)) return no('EQUIPMENT_UNRESOLVED');
  const capability = CAPABILITY_BY_KEY.get(capabilityKey(equipmentBucket, resolved.availableEquipment));
  if (!capability || !sameList(capability.availableEquipment, resolved.availableEquipment)) return no('EQUIPMENT_UNRESOLVED');

  const eligibilityId = [equipmentBucket, tier, goal, daysPerWeek, storedDurationMinutes].join('/')
    + '/extras=' + (capability.extras.join('+') || 'none');
  if (!ROSTER.has(eligibilityId)) return no('NOT_IN_ROSTER');
  return { eligibilityId, equipmentBucket, availableEquipment: [...capability.availableEquipment] };
}

/**
 * @param {unknown} adapterResult
 * @returns {{ offered: true, eligibilityId: string, equipmentBucket: string, availableEquipment: string[] }
 *   | { offered: false, code: string }}
 */
export function evaluateEligibilityV1(adapterResult) {
  const profile = resolveRosterProfile(adapterResult);
  if (profile.code) return profile;
  if (EXCLUDED.has(profile.eligibilityId)) return no('EFFORT_NOT_IN_PLAN_DATA_SCHEMA');
  return { offered: true, ...profile };
}

/** Release-only resolution for the stage-1 exclusions, after all earlier gates. */
export function resolveReleaseLineageV1(adapterResult) {
  const profile = resolveRosterProfile(adapterResult);
  if (profile.code) return { ok: false, ...profile };
  if (!EXCLUDED.has(profile.eligibilityId)) {
    return { ok: false, ...no('NOT_STAGE1_EXCLUSION') };
  }
  return { ok: true, offered: false, ...profile };
}
