/** Engine A serving composition v1 (sign-off 2, step 1B). Pure; no I/O.
 * Takes ONE normalized adapter result, derives eligibility from it itself, and only then calls the
 * engine with the PA1-shaped input built from that same adapter result. No separate eligibility
 * input is accepted. Publication metadata is passed through, never verified here (release layer, D3).
 * Only verdict 'deliver' is accepted; the engine's legacy fallback is never read or returned.
 */
import { engineWeekV3 } from './engineWeekV3.js';
import { evaluateEligibilityV1, resolveReleaseLineageV1, ELIGIBILITY_V1_REVISION } from './eligibilityV1.js';

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const reasonCodes = (reasons) => (Array.isArray(reasons) ? reasons : [])
  .filter((reason) => record(reason) && typeof reason.code === 'string').map((reason) => reason.code);
const refused = (reasons) => ({ ok: false, code: 'ENGINE_REFUSED', reasons });

/** PA1 engine input (F4) from an adapter result and its eligibility; health is 'none' (Codex Q2). */
function engineInputFor(context, eligibility, publicationMetadata) {
  return {
    context: {
      daysPerWeek: context.daysPerWeek,
      // The stored value; the engine normalizes 90 to 75 itself.
      durationMinutes: context.storedDurationMinutes,
      tier: context.tier,
      goal: context.goal,
      equipmentContext: { availableEquipment: [...eligibility.availableEquipment], goal: context.goal,
        equipmentContractRevision: ELIGIBILITY_V1_REVISION },
      equipmentBucket: eligibility.equipmentBucket,
      priorityMuscles: [],
      equipmentContractRevision: ELIGIBILITY_V1_REVISION,
    },
    injuryState: { kind: 'none' },
    healthState: { kind: 'none' },
    publicationMetadata,
  };
}

function createComposer(engine, resolve, formatDelivered) {
  if (typeof engine !== 'function') throw new TypeError('engine must be a function');
  return function compose(input) {
    const envelope = record(input) ? input : {};
    const { adapterResult, publicationMetadata } = envelope;
    const eligibility = resolve(adapterResult);
    if (eligibility.code) return { ok: false, code: eligibility.code };
    const context = adapterResult.context;
    let result;
    try {
      result = engine(engineInputFor(context, eligibility, publicationMetadata));
    } catch {
      return refused([]);
    }
    if (!record(result) || result.verdict !== 'deliver' || !record(result.week) || !Array.isArray(result.week.days)) {
      return refused(record(result) ? reasonCodes(result.reasons) : []);
    }
    // Lineage gate (design v2 section 2/13): a delivered week must carry the engine's slot-priority proof.
    if (typeof result.week.slotPriorityRequired !== 'string' || result.week.slotPriorityRequired === ''
        || !record(result.week.slotPriority)) {
      return refused(['SLOT_PRIORITY_PROOF_MISSING']);
    }
    return formatDelivered({
      eligibilityId: eligibility.eligibilityId,
      equipmentBucket: eligibility.equipmentBucket,
      availableEquipment: [...eligibility.availableEquipment],
      storedDurationMinutes: context.storedDurationMinutes,
      week: result.week,
      coverage: result.coverage,
      limitations: result.limitations,
      templateLimitations: result.templateLimitations,
      notes: result.notes,
      engineVersion: result.engineVersion,
    }, result.verdict);
  };
}

/** Binds serving composition to an engine function. */
export function createServingComposerV1(engine) {
  return createComposer(engine, evaluateEligibilityV1, (delivered) => ({ ok: true, ...delivered }));
}

/** composeServingWeekV1({ adapterResult, publicationMetadata }). */
export const composeServingWeekV1 = createServingComposerV1(engineWeekV3);

/** Binds release-only lineage composition to the same engine and delivery gates. */
export function createReleaseLineageComposerV1(engine) {
  return createComposer(engine, resolveReleaseLineageV1, (delivered, verdict) => ({
    ok: true, kind: 'release_lineage_v1', lineage: { verdict, ...delivered },
  }));
}

/** composeReleaseLineageV1({ adapterResult, publicationMetadata }). */
export const composeReleaseLineageV1 = createReleaseLineageComposerV1(engineWeekV3);
