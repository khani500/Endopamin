import { randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { normalizeEngineProfile } from './_engineProfile.js';
import { createArtifactServingV1 } from '../core/lib/plan/artifactServingV1.js';
import { defaultCalendar } from '../core/lib/plan/trainingCalendarV1.js';
import { mapPlanDataV2 } from '../core/lib/plan/planDataMapperV2.js';
import { validateEngineAPlanV1 } from '../core/lib/plan/c6ValidatorV1.js';
import { loadEngineARelease } from './_engineARelease.js';
import { readClientVersion } from './_appVersion.js';
import { applyCorsHeaders } from './_cors.js';
import { evaluateIpAbuseLimit, evaluateUserMinuteLimit } from './_rateLimit.js';
import { resolveStoreUrl } from './_minVersionRule.js';
import { reportError } from './_sentry.js';
import {
  checkEngineAVersion, checkEntitlementStrict, readBodyCapped, engineRequestDigestV1,
  validateEngineNutrition, resolveServerCoachId, isoMondayUtc,
} from './_engineAGates.js';

export const config = { api: { bodyParser: false } };

const ENDPOINT = 'engine-plan';
const CORS_HEADERS = 'authorization, content-type, x-endopamin-platform, x-endopamin-app-version, x-endopamin-build';
const OWNER_KEYS = ['userId', 'user_id', 'ownerId', 'owner_id', 'uid'];
const EXPECTED_KEYS = ['workoutPlanId', 'contentRevision', 'scheduleRevision'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// workout_plans_provenance_valid (M2): an Engine A plan's content revision is 64 lowercase hex.
const CONTENT_REVISION = /^[0-9a-f]{64}$/;
const PLAN_KINDS = new Set(['current', 'engine_a']);
const ADMISSION_UNAVAILABLE = { outcome: 'admission_unavailable', code: 'ADMISSION_UNAVAILABLE' };
const RPC_UNAVAILABLE = { state: 'unavailable' };
const AVAILABILITY_MESSAGES = new Set([
  'engine_a_control_missing',
  'engine_a_active_release_missing',
  'engine_a_profile_unavailable',
]);
// The other D02 messages are specific to RPCs outside the read pipeline.
const KNOWN_SQL_MESSAGES = new Set([
  ...AVAILABILITY_MESSAGES,
  'plan_route_decision_required',
  'engine_a_save_plan: no route decision for this attempt',
  'engine_a_finalize_attempt: no such attempt',
  'engine_a_m6: admit disposition without attempt',
]);
const READ_OUTCOMES = new Set(['plan', 'none', 'stale']);
const USABILITY_OUTCOMES = new Set(['usability']);

function createAdmin() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  try {
    return createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  } catch {
    return null;
  }
}

async function getOwner(admin, authorization) {
  const token = typeof authorization === 'string' && /^Bearer (\S+)$/.exec(authorization)?.[1];
  if (!token) return null;
  try {
    const { data, error } = await admin.auth.getUser(token);
    const id = data?.user?.id;
    return !error && typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validExpected(value) {
  if (!isObject(value) || Object.keys(value).length !== EXPECTED_KEYS.length
      || !EXPECTED_KEYS.every((key) => Object.hasOwn(value, key))) return false;

  const { workoutPlanId, contentRevision, scheduleRevision } = value;
  return typeof workoutPlanId === 'string' && workoutPlanId.length === 36 && UUID.test(workoutPlanId)
    && typeof contentRevision === 'string' && contentRevision.length > 0 && contentRevision.length <= 128
    && Number.isInteger(scheduleRevision) && scheduleRevision >= 0 && scheduleRevision <= 2147483647;
}

function classifyRpcError(error) {
  if (error?.code === '45417' && AVAILABILITY_MESSAGES.has(error.message)) return RPC_UNAVAILABLE;
  if (error?.code === '45417' || KNOWN_SQL_MESSAGES.has(error?.message)) {
    return { state: 'integrity', error };
  }
  return RPC_UNAVAILABLE;
}

async function callRpc(admin, name, args, outcomes, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
      controller.abort();
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      admin.rpc(name, args).abortSignal(controller.signal),
      timeout,
    ]);
    if (!isObject(response)) return RPC_UNAVAILABLE;
    if (response.error) return classifyRpcError(response.error);
    const { data } = response;
    if (!isObject(data) || !outcomes.has(data.outcome)) return RPC_UNAVAILABLE;
    return { state: 'ok', data };
  } catch (error) {
    return classifyRpcError(error);
  } finally {
    clearTimeout(timer);
  }
}

const SHA256 = CONTENT_REVISION;
const FINGERPRINT = /^v1:[0-9a-f]{64}$/;
const PLANNING_REVISION = /^v[0-9]+:[0-9a-f]{64}$/;
const DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]{1,64}$/;
const RELEASE_ID = /^ea-[0-9]{8}-[0-9]+$/;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const OPERATIONS = ['initial_setup', 'safety_regeneration', 'setup_change', 'next_week', 'feedback_adjustment'];
const GENERATE_KEYS = ['action', 'attemptId', 'operation', 'expectedSafetyFingerprint',
  'expectedActivePlanId', 'expectedActiveRevision', 'nutritionPlan'];
const REVISION_KEYS = ['contentRevision', 'scheduleRevision'];
const PROFILE_KEYS = ['id', 'safety_fingerprint', 'age', 'gender', 'goal', 'experience',
  'location', 'days_per_week', 'session_duration', 'equipment', 'equipment_extras',
  'injuries', 'health_conditions', 'priority_muscle'];
const PROFILE_TEXT = ['gender', 'goal', 'experience', 'location', 'equipment',
  'injuries', 'health_conditions', 'priority_muscle'];
const ACTIVE_KEYS = ['id', 'source', 'contentRevision', 'scheduleRevision', 'weekNumber', 'usable'];
const STORED_KEYS = ['p_operation', 'p_coach_id', 'p_plan_type', 'p_week_start', 'p_week_number',
  'p_activate_on', 'p_plan_data', 'p_nutrition_plan_data'];
const RECEIPT_KEYS = ['attemptId', 'workoutPlanId', 'nutritionPlanId', 'contentRevision', 'scheduleRevision'];
const COACHES = ['aria', 'kane', 'blaze', 'nova', 'zara'];
const CHANGED_FIELDS = {
  C4: ['equipment', 'equipment_extras', 'experience', 'health_conditions', 'injuries'],
  C6r: ['days_per_week', 'goal', 'priority_muscle', 'session_duration'],
};
const ROUTE_REASONS = ['off', 'not_qa', 'delisted', 'not_offered', 'adapter_rejected', 'current_only'];
const REFUSAL_REASONS = ['not_offered', 'adapter_rejected', 'off', 'not_qa', 'delisted',
  'integrity', 'validator', 'release_mismatch', 'nutrition', 'health_clearance'];
const INTEGRITY_CODES = ['PIN_MISMATCH', 'RELEASE_MISMATCH', 'VALIDATOR_REFUSED'];
const NEGATIVE_CODES = ['INPUT_MISSING', 'PRIORITY_MUSCLE', 'INJURY_NOT_NONE', 'HEALTH_NOT_NONE',
  'EQUIPMENT_UNRESOLVED', 'NOT_IN_ROSTER', 'EFFORT_NOT_IN_PLAN_DATA_SCHEMA'];
const DISCLOSURE_KINDS = ['none', 'prefer_not', 'reported', 'unknown'];
const NEXT_STEPS = ['none', 'try_later', 'edit_setup', 'contact_support'];
const STALE_CODES = ['STALE_PROFILE', 'STALE_FINGERPRINT', 'STALE_ACTIVE_PLAN', 'STALE_ENTITLEMENT'];
const REFUSAL_CODES = [...INTEGRITY_CODES, ...STALE_CODES, 'ENGINE_REFUSED', 'NUTRITION_INVALID',
  'OPERATION_NOT_SUPPORTED', 'OPERATION_REFUSED', 'ATTEMPT_CONFLICT', 'DEADLINE_EXCEEDED',
  'SUBSCRIPTION_REQUIRED', 'ROUTE_DECISION_REQUIRED', 'ADMISSION_UNAVAILABLE'];
const RPC = {
  status: 'engine_a_attempt_status', snapshot: 'engine_a_snapshot', resolve: 'engine_a_resolve',
  claim: 'engine_a_claim_execution', args: 'engine_a_attempt_args_get', save: 'engine_a_save_plan',
  usability: 'engine_a_plan_usability',
};
const GENERATE_SQL_AVAILABILITY = {
  engine_a_control_missing: [RPC.resolve, RPC.save],
  engine_a_active_release_missing: [RPC.resolve],
  engine_a_profile_unavailable: [RPC.snapshot, RPC.resolve],
  'engine_a_save_plan: no route decision for this attempt': [RPC.save],
};
const UNAVAILABLE = { status: 503, body: ADMISSION_UNAVAILABLE };
const IN_PROGRESS = { status: 409, body: { outcome: 'in_progress' } };
const RETRY_LATER = { status: 503, body: { outcome: 'retry_later' } };
const SUBSCRIPTION = { status: 402, body: { error: 'An active subscription is required.', code: 'subscription_required' } };
const TRANSPORT_TIMEOUT = Symbol('transport timeout');
// vercel.json maxDuration is 30 s: every generate response is decided inside this
// budget, measured from handler entry, keeping a reserve for the response itself.
export const RESPONSE_BUDGET_MS = 26000;
export const RESPONSE_RESERVE_MS = 1000;
// A required D02/G8 report waits at most this long (the reporter's own Sentry flush bound).
export const REQUIRED_REPORT_MAX_MS = 2000;
// Required reports have their own delivery window, measured from handler entry like the
// response budget: decisions end by RESPONSE_BUDGET_MS, so a required report always gets
// its full window and the response still leaves before the 30 s maxDuration.
export const REQUIRED_REPORT_DEADLINE_MS = 28500;
// M6 resolve step 4 and step 7: the only code/reason pairs an integrity refusal carries.
const INTEGRITY_REASONS = { PIN_MISMATCH: 'integrity', RELEASE_MISMATCH: 'release_mismatch', VALIDATOR_REFUSED: 'validator' };
const INTEGRITY_KINDS = {
  reader_PIN_MISMATCH: 'PIN_MISMATCH', integrity: 'PIN_MISMATCH',
  reader_RELEASE_MISMATCH: 'RELEASE_MISMATCH', validator: 'VALIDATOR_REFUSED',
};
const POLICY_REASONS = ['off', 'not_qa', 'delisted'];
const C4_CODES = ['INJURY_NOT_NONE', 'HEALTH_NOT_NONE', 'NOT_IN_ROSTER', 'EQUIPMENT_UNRESOLVED'];
const C6R_CODES = ['NOT_IN_ROSTER', 'PRIORITY_MUSCLE'];

// Canonical JSON value equality: same key sets, arrays in order, numbers by value.
function canonicalEqual(a, b) {
  if (typeof a === 'number' || typeof b === 'number') return typeof a === 'number' && typeof b === 'number' && a === b;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((item, index) => canonicalEqual(item, b[index]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.hasOwn(b, key) && canonicalEqual(a[key], b[key]));
}

// The fetched args row must be the one this admission stored (M6 resolve l.1179-1184).
// A resumed request did not serve, so only the digest-bound fields are compared and
// the stored row stays the authority for coach, plan and week.
function argsMatchAdmission(args, expected) {
  if (args.p_operation !== expected.operation || !canonicalEqual(args.p_nutrition_plan_data, expected.nutrition)) {
    return false;
  }
  if (!expected.fresh) return true;
  return args.p_coach_id === expected.coachId && args.p_plan_type === 'weekly' && args.p_activate_on === null
    && canonicalEqual(args.p_plan_data, expected.planData) && args.p_week_number === expected.weekNumber
    && expected.mondays.includes(args.p_week_start);
}

// Same set of changed fields (both sides are validated as sorted and duplicate-free).
function sameFields(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const left = [...actual].sort();
  const right = [...expected].sort();
  return left.every((field, index) => field === right[index]);
}

// M6 resolve steps 4-10: the outcomes a fresh decision can carry for this request's
// class, serving result, active-plan source and changed fields. Anything else is contradictory.
function freshDecisionAllowed(value, { cls, kind, code, engineActive, nutritionValid, observed, changedFields }) {
  if (value.outcome === 'stale') return true;
  if (value.outcome !== 'admit' && value.outcome !== 'route_current') {
    // G8: these keep their single bounded report in mapRefusal.
    if (value.durable === false && value.code !== 'SUBSCRIPTION_REQUIRED' && !INTEGRITY_CODES.includes(value.code)) return true;
    if (!REFUSAL_CODES.includes(value.code)) return true;
  }
  const refused = (expected) => value.outcome === 'refused' && value.code === expected;
  if (Object.hasOwn(INTEGRITY_KINDS, kind)) return refused(INTEGRITY_KINDS[kind]);
  if (!nutritionValid) return refused('NUTRITION_INVALID') && value.reason === 'nutrition' && value.durable === true;
  if (cls >= 4 && engineActive) return value.outcome === 'unsupported';
  if (value.outcome === 'unsupported') return false;
  if (refused('RELEASE_MISMATCH')) return observed;
  if (refused('ENGINE_REFUSED') && value.reason === 'health_clearance') {
    return cls === 2 && engineActive && kind === 'not_offered' && C4_CODES.includes(code);
  }
  if (refused('SUBSCRIPTION_REQUIRED')) return true;
  // M6 l.1197-1203: these matrix rows issue the continuation before the generic
  // refusal row (l.1204), so an eligible request can end only in that continuation.
  const continuable = engineActive && kind === 'not_offered' && changedFields.length > 0;
  const c4Eligible = cls === 2 && continuable && C4_CODES.includes(code);
  const c6rEligible = cls === 3 && continuable && C6R_CODES.includes(code);
  if (value.outcome === 'route_current' && value.continuation !== null) {
    const eligible = value.continuation === 'C4' ? c4Eligible : value.continuation === 'C6r' && c6rEligible;
    return eligible && sameFields(value.changedFields, changedFields);
  }
  if (c4Eligible || c6rEligible) return false;
  if (value.outcome === 'admit') return cls <= 3 && kind === 'offered';
  if (value.outcome === 'route_current') {
    if (engineActive) return false;
    if (value.reason === 'current_only') return cls === 5 && kind === 'not_served';
    if (cls > 3) return false;
    return POLICY_REASONS.includes(value.reason) ? kind === 'offered' : value.reason === kind;
  }
  if (refused('ENGINE_REFUSED')) {
    if (cls < 2 || cls > 3 || !engineActive) return false;
    if (POLICY_REASONS.includes(value.reason)) return kind === 'offered';
    return ['not_offered', 'adapter_rejected'].includes(kind) && value.reason === kind;
  }
  return false;
}

// postgrest-js 2.105.4 (PostgrestBuilder.then): a failed fetch resolves as
// { error: { message: '<Name>: <message>', details, hint, code: '' }, data: null, status: 0 }.
function exactKeys(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function positiveInteger(value) {
  return Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

function nullableText(value) {
  return value === null || typeof value === 'string';
}

function timestamp(value) {
  const match = typeof value === 'string' && TIMESTAMP.exec(value);
  if (!match || match[0] !== value || !Number.isFinite(Date.parse(value))) return false;
  const day = new Date(match[1] + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === match[1];
}

function revision(value) {
  return matches(value.contentRevision, SHA256) && positiveInteger(value.scheduleRevision);
}

function finiteNumbers(value) {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'number' && !Number.isFinite(item)) return false;
    if (item !== null && typeof item === 'object') {
      for (const child of Object.values(item)) pending.push(child);
    }
  }
  return true;
}

function bodyProblem(body) {
  const keys = Object.keys(body);
  const invalidKey = keys.find((key) => !GENERATE_KEYS.includes(key))
    ?? GENERATE_KEYS.find((key) => !Object.hasOwn(body, key));
  if (invalidKey !== undefined) return invalidKey;
  const nonfinite = keys.find((key) => !finiteNumbers(body[key]));
  if (nonfinite !== undefined) return nonfinite;
  if (!matches(body.attemptId, UUID)) return 'attemptId';
  if (!OPERATIONS.includes(body.operation)) return 'operation';
  if (!matches(body.expectedSafetyFingerprint, FINGERPRINT)) return 'expectedSafetyFingerprint';
  if (body.expectedActivePlanId !== null && !matches(body.expectedActivePlanId, UUID)) return 'expectedActivePlanId';
  const expected = body.expectedActiveRevision;
  if (expected !== null && (body.expectedActivePlanId === null || !exactKeys(expected, REVISION_KEYS)
    || !revision(expected))) return 'expectedActiveRevision';
  if (!validNutrition(body.nutritionPlan)) return 'nutritionPlan';
  return null;
}

function validNutrition(value) {
  return value === null || !validateEngineNutrition(value).error;
}

function validChangedFields(value, family) {
  return Array.isArray(value) && value.every((field, index) =>
    family.includes(field) && (index === 0 || value[index - 1] < field));
}

function validSnapshot(value, userId) {
  if (!exactKeys(value, ['outcome', 'row', 'planningRevision', 'coachPersona', 'class',
    'classifiedOperation', 'changedFields', 'activePlan']) || value.outcome !== 'snapshot'
    || !matches(value.planningRevision, PLANNING_REVISION) || !nullableText(value.coachPersona)
    || !Number.isInteger(value.class) || OPERATIONS[value.class - 1] !== value.classifiedOperation
    || !OPERATIONS.includes(value.classifiedOperation)
    || !validChangedFields(value.changedFields, value.class === 2 ? CHANGED_FIELDS.C4
      : value.class === 3 ? CHANGED_FIELDS.C6r : [])) return false;
  const { row, activePlan } = value;
  if (!exactKeys(row, PROFILE_KEYS) || row.id !== userId || !matches(row.id, UUID)
    || !matches(row.safety_fingerprint, FINGERPRINT)
    || !PROFILE_TEXT.every((key) => nullableText(row[key]))
    || !['age', 'days_per_week', 'session_duration'].every((key) => row[key] === null || Number.isInteger(row[key]))
    || !(row.equipment_extras === null || (Array.isArray(row.equipment_extras)
      && row.equipment_extras.every((item) => typeof item === 'string')))) return false;
  if (activePlan === null) return value.class === 1 || (value.class === 2 && value.changedFields.length === 0);
  return value.class !== 1 && exactKeys(activePlan, ACTIVE_KEYS) && matches(activePlan.id, UUID)
    && ['engine_a', 'legacy', 'current'].includes(activePlan.source)
    && (value.class !== 4 || activePlan.source === 'engine_a')
    && (activePlan.source === 'engine_a' ? revision(activePlan)
      : activePlan.contentRevision === null && activePlan.scheduleRevision === null)
    && (activePlan.weekNumber === null || positiveInteger(activePlan.weekNumber))
    && typeof activePlan.usable === 'boolean';
}

function staleCode(body, snapshot) {
  const { activePlan, classifiedOperation } = snapshot;
  const currentNextWeek = body.operation === 'next_week' && snapshot.class === 5 && activePlan?.source !== 'engine_a';
  if (body.operation !== classifiedOperation && !currentNextWeek) return 'STALE_PROFILE';
  if (body.expectedSafetyFingerprint !== snapshot.row.safety_fingerprint) return 'STALE_FINGERPRINT';
  if (body.expectedActivePlanId !== (activePlan?.id ?? null)
    || (body.expectedActiveRevision?.contentRevision ?? null) !== (activePlan?.contentRevision ?? null)
    || (body.expectedActiveRevision?.scheduleRevision ?? null) !== (activePlan?.scheduleRevision ?? null)) {
    return 'STALE_ACTIVE_PLAN';
  }
  return null;
}

function validReceipt(receipt, attemptId) {
  return exactKeys(receipt, RECEIPT_KEYS) && receipt.attemptId === attemptId
    && matches(receipt.workoutPlanId, UUID)
    && (receipt.nutritionPlanId === null || matches(receipt.nutritionPlanId, UUID))
    && matches(receipt.contentRevision, SHA256) && receipt.scheduleRevision === 1;
}

function validAuthorization(value, attemptId, fresh) {
  if (value.continuationAttemptId !== attemptId || !timestamp(value.authorizationExpiresAt)) return false;
  const keys = ['outcome', 'continuationAttemptId', 'authorizationExpiresAt', fresh ? 'durable' : 'consumed'];
  if (!fresh && value.consumed === true) return exactKeys(value, keys);
  if ((fresh ? value.durable !== true : value.consumed !== false)
    || !exactKeys(value, [...keys, 'reason', 'continuation', 'changedFields'])
    || !ROUTE_REASONS.includes(value.reason)) return false;
  if (value.continuation === null) return value.changedFields === null;
  return typeof value.continuation === 'string' && Object.hasOwn(CHANGED_FIELDS, value.continuation)
    && value.reason === 'not_offered'
    && validChangedFields(value.changedFields, CHANGED_FIELDS[value.continuation])
    && value.changedFields.length > 0;
}

function validPlanAdvice(value) {
  return typeof value.keptPlan === 'boolean' && NEXT_STEPS.includes(value.nextStep)
    && (REFUSAL_CODES.includes(value.code) ? value.nextStep === nextStep(value.code, value.reason, value.keptPlan)
      : value.keptPlan === (value.nextStep === 'none'));
}

function validRefusal(value, freshAllowed) {
  const keys = ['outcome', 'code'];
  if (!matches(value.code, /^[A-Z][A-Z_]{0,63}$/)) return false;
  if (Object.hasOwn(value, 'durable')) {
    if (!freshAllowed || typeof value.durable !== 'boolean') return false;
    if (value.durable === false && !INTEGRITY_CODES.includes(value.code)) {
      if (value.outcome !== 'refused') return false;
      // Entitlement has no sink diagnostic. A well-formed integrity envelope carrying
      // another code is also handled by the unexpected-code rule.
      return exactKeys(value, [...keys, 'durable'])
        || (value.code !== 'SUBSCRIPTION_REQUIRED'
          && exactKeys(value, [...keys, 'durable', 'reason', 'sinkSqlstate', 'keptPlan', 'nextStep'])
          && REFUSAL_REASONS.includes(value.reason) && matches(value.sinkSqlstate, /^[0-9A-Z]{5}$/)
          && typeof value.keptPlan === 'boolean' && NEXT_STEPS.includes(value.nextStep));
    }
    const evidence = [...keys, 'durable', 'keptPlan', 'nextStep'];
    if (value.outcome === 'unsupported') {
      return value.code === 'OPERATION_NOT_SUPPORTED' && value.durable && exactKeys(value, evidence)
        && validPlanAdvice(value);
    }
    if (!REFUSAL_REASONS.includes(value.reason) || !validPlanAdvice(value)) return false;
    if (INTEGRITY_CODES.includes(value.code)) {
      return value.reason === INTEGRITY_REASONS[value.code] && exactKeys(value, [...evidence, 'reason', 'sinkSqlstate'])
        && (value.durable ? value.sinkSqlstate === null : matches(value.sinkSqlstate, /^[0-9A-Z]{5}$/));
    }
    return exactKeys(value, [...evidence, 'reason']);
  }
  if (value.outcome === 'unsupported' && value.code !== 'OPERATION_NOT_SUPPORTED') return false;
  if (Object.hasOwn(value, 'state')) {
    return value.outcome === 'refused' && ['refused', 'expired'].includes(value.state)
      && (value.state !== 'expired' || value.code === 'DEADLINE_EXCEEDED')
      && exactKeys(value, [...keys, 'state', 'keptPlan', 'nextStep']) && validPlanAdvice(value);
  }
  if (Object.hasOwn(value, 'reason')) {
    return (value.outcome === 'unsupported' ? value.reason === null : REFUSAL_REASONS.includes(value.reason))
      && (!INTEGRITY_CODES.includes(value.code) || value.reason === INTEGRITY_REASONS[value.code])
      && exactKeys(value, [...keys, 'reason', 'keptPlan', 'nextStep']) && validPlanAdvice(value);
  }
  if (value.outcome !== 'refused') return false;
  if (value.code === 'ROUTE_DECISION_REQUIRED') {
    return exactKeys(value, [...keys, 'nextStep']) && value.nextStep === 'try_later';
  }
  return exactKeys(value, keys) && (!REFUSAL_CODES.includes(value.code)
    || ['ATTEMPT_CONFLICT', 'SUBSCRIPTION_REQUIRED'].includes(value.code));
}

function validStatus(value, attemptId, resolve = false) {
  if (!isObject(value)) return false;
  switch (value.outcome) {
    case 'none':
    case 'in_progress':
    case 'drained':
      return exactKeys(value, ['outcome']);
    case 'saved':
      return exactKeys(value, ['outcome', 'route', 'replayed', 'receipt']) && value.route === 'engine_a'
        && value.replayed === true && validReceipt(value.receipt, attemptId);
    case 'admitted':
      return exactKeys(value, ['outcome', 'route', 'deadlineAt']) && value.route === 'engine_a'
        && timestamp(value.deadlineAt);
    case 'admit':
      return resolve && exactKeys(value, ['outcome', 'attemptId', 'deadlineAt', 'durable'])
        && value.attemptId === attemptId && timestamp(value.deadlineAt) && value.durable === true;
    case 'route_current':
      return validAuthorization(value, attemptId, resolve && Object.hasOwn(value, 'durable'));
    case 'stale':
      return resolve && exactKeys(value, ['outcome', 'code']) && matches(value.code, /^[A-Z][A-Z_]{0,63}$/);
    case 'refused':
    case 'unsupported':
      return validRefusal(value, resolve);
    default:
      return false;
  }
}

function validClaim(value, token) {
  if (!isObject(value)) return false;
  switch (value.outcome) {
    case 'claimed':
      return exactKeys(value, ['outcome', 'leaseToken', 'execution', 'leaseUntil'])
        && value.leaseToken === token && [1, 2].includes(value.execution) && timestamp(value.leaseUntil);
    case 'terminal':
      return exactKeys(value, ['outcome', 'state', 'code'])
        && ((['committed', 'in_progress_unknown'].includes(value.state) && value.code === null)
          || (value.state === 'expired' && value.code === 'DEADLINE_EXCEEDED')
          || (value.state === 'refused' && matches(value.code, /^[A-Z][A-Z_]{0,63}$/)));
    case 'refused':
      return exactKeys(value, ['outcome', 'code']) && value.code === 'ATTEMPT_CONFLICT';
    case 'in_progress':
    case 'drained':
      return exactKeys(value, ['outcome']);
    default:
      return false;
  }
}

function validStoredArgs(value, digest, execution, operation) {
  if (!exactKeys(value, ['outcome', 'args', 'argsSha256', 'requestDigest', 'clientDigest', 'executionsUsed'])
    || value.outcome !== 'found' || value.requestDigest !== digest || value.clientDigest !== null
    || !matches(value.argsSha256, SHA256) || value.executionsUsed !== execution) return false;
  const args = value.args;
  return exactKeys(args, STORED_KEYS) && args.p_operation === operation && OPERATIONS.slice(0, 3).includes(operation)
    && COACHES.includes(args.p_coach_id) && args.p_plan_type === 'weekly'
    && matches(args.p_week_start, /^\d{4}-\d{2}-\d{2}$/) && isoMondayUtc(args.p_week_start) === args.p_week_start
    && positiveInteger(args.p_week_number) && args.p_activate_on === null
    && isObject(args.p_plan_data) && matches(args.p_plan_data.contentRevision, SHA256) && finiteNumbers(args.p_plan_data)
    && validNutrition(args.p_nutrition_plan_data);
}

function validSave(row, attemptId, args) {
  if (!exactKeys(row, ['outcome', 'code', 'detail', 'receipt', 'replayed'])) return false;
  if (row.outcome === 'saved') {
    return row.code === null && row.detail === null && typeof row.replayed === 'boolean'
      && validReceipt(row.receipt, attemptId) && row.receipt.contentRevision === args.p_plan_data.contentRevision
      && (row.receipt.nutritionPlanId === null) === (args.p_nutrition_plan_data === null);
  }
  if (row.receipt !== null || row.replayed !== false) return false;
  if (row.outcome === 'in_progress') return row.code === null && row.detail === null;
  if (row.outcome === 'attempt_conflict') return row.code === 'ATTEMPT_CONFLICT' && row.detail === null;
  return row.outcome === 'refused' && matches(row.code, /^[A-Z][A-Z_]{0,63}$/)
    && (row.detail === null || (row.code === 'OPERATION_REFUSED' && timestamp(row.detail)));
}

async function withAbort(timeoutMs, invoke) {
  const controller = new AbortController();
  let timer;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(TRANSPORT_TIMEOUT);
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([invoke(controller.signal), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

function generateRpcError(name, error) {
  if (error?.code === '45417' && GENERATE_SQL_AVAILABILITY[error.message]?.includes?.(name)) {
    return { state: 'unavailable' };
  }
  if (error?.code === '45417' || KNOWN_SQL_MESSAGES.has(error?.message)) return { state: 'integrity' };
  // Only the client's network-loss envelope and an abort or timeout are a lost call;
  // an error without a recognised code is malformed and fails closed.
  if (typeof error?.code === 'string' && error.code.length > 0) return { state: 'unavailable' };
  return { state: 'malformed' };
}

// The client's envelope for a failed fetch: the same predicate as replace-plans.
function isFetchLoss(result) {
  const { error } = result;
  return result.status === 0 && result.data === null
    && (!Object.hasOwn(result, 'success') || result.success === false)
    && exactKeys(error, ['message', 'details', 'hint', 'code']) && error.code === ''
    && typeof error.details === 'string' && typeof error.hint === 'string'
    && matches(error.message, /^(TypeError|AbortError|FetchError): [\s\S]*$/);
}

function isThrownLoss(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function newLeaseToken() {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function nextStep(code, reason, keptPlan) {
  if (keptPlan) return 'none';
  if (code === 'VALIDATOR_REFUSED') return 'contact_support';
  if (code === 'ENGINE_REFUSED' && !['off', 'not_qa', 'delisted'].includes(reason)) return 'edit_setup';
  if (STALE_CODES.includes(code) && code !== 'STALE_ENTITLEMENT') return 'edit_setup';
  return 'try_later';
}

function refusalWire(code, unsupported) {
  if (STALE_CODES.includes(code)) return { status: 409, outcome: 'stale', event: 'stale' };
  switch (code) {
    case 'PIN_MISMATCH':
    case 'VALIDATOR_REFUSED':
    case 'ENGINE_REFUSED':
    case 'NUTRITION_INVALID':
      return { status: 200, outcome: 'refused', event: 'refuse' };
    case 'RELEASE_MISMATCH':
      return { status: 200, outcome: 'refused', event: 'release_mismatch' };
    case 'OPERATION_NOT_SUPPORTED':
      return unsupported ? { status: 200, outcome: 'unsupported', event: 'unsupported' }
        : { status: 200, outcome: 'refused', event: 'refuse' };
    case 'OPERATION_REFUSED':
      return { status: 409, outcome: 'refused', event: 'refuse' };
    case 'ATTEMPT_CONFLICT':
      return { status: 409, outcome: 'attempt_conflict', event: 'refuse' };
    case 'DEADLINE_EXCEEDED':
      return { status: 503, outcome: 'retry_later', event: 'deadline' };
    default:
      return null;
  }
}

async function servingDecision(snapshot, evidence, { loadRelease, createComposer, normalizeProfile }) {
  const engineActive = snapshot.activePlan?.source === 'engine_a';
  if (snapshot.class >= 4 && engineActive) return { kind: 'not_served' };
  let release;
  try {
    release = await loadRelease();
  } catch (error) {
    if (['PIN_MISMATCH', 'RELEASE_MISMATCH'].includes(error?.code)) return { kind: 'reader_' + error.code };
    return null;
  }
  if (!matches(release?.releaseId, RELEASE_ID) || !matches(release.manifestSha256, SHA256)
    || !(release.verifiedIndex instanceof Map) || typeof release.readArtifact !== 'function') return null;
  evidence.releaseId = release.releaseId;
  evidence.manifestSha256 = release.manifestSha256;
  if (snapshot.class === 5) return { kind: 'not_served' };

  const { row, planningRevision } = snapshot;
  try {
    const adapter = normalizeProfile(row, { equipmentContractRevision: 'home_kit_v1' });
    if (adapter?.ok === false) {
      evidence.injuryKind = 'invalid';
      evidence.healthKind = 'invalid';
      return { kind: 'adapter_rejected' };
    }
    if (adapter?.ok !== true || !DISCLOSURE_KINDS.includes(adapter.injuryState?.kind)
      || !DISCLOSURE_KINDS.includes(adapter.healthState?.kind)) return null;
    evidence.injuryKind = adapter.injuryState.kind;
    evidence.healthKind = adapter.healthState.kind;
    const seen = [];
    const serve = createComposer({
      adapter: { normalizeEngineProfile: normalizeProfile },
      verifiedIndex: release.verifiedIndex,
      readArtifact(entry, id) {
        seen.push(id);
        return release.readArtifact(entry, id);
      },
      mapper: mapPlanDataV2,
      calendar: defaultCalendar,
      validator: validateEngineAPlanV1,
    });
    const result = await serve({ row, planningRevision });
    if (result?.offered === false && NEGATIVE_CODES.includes(result.code)) return { kind: 'not_offered', code: result.code };
    if (result?.ok === false && result.code === 'PIN_MISMATCH') return { kind: 'integrity' };
    if (result?.ok === false && result.code === 'VALIDATOR_REFUSED') return { kind: 'validator' };
    if (result?.ok !== true || result.planningRevision !== planningRevision || seen.length !== 1
      || !matches(seen[0], /^[\x21-\x7e]{1,300}$/)
      || !isObject(result.payload) || !matches(result.payload.contentRevision, SHA256)
      || !finiteNumbers(result.payload)) return null;
    evidence.eligibilityId = seen[0];
    return { kind: 'offered', payload: JSON.parse(JSON.stringify(result.payload)) };
  } catch {
    return null;
  }
}

async function generatePlan({
  admin, userId, body, requestId, deploymentId, now, report, logDecision,
  loadRelease, createComposer, normalizeProfile, rpcTimeoutMs, statusTimeoutMs, saveTimeoutMs, budgetEndsAt, reportDeadlineEndsAt,
}) {
  const evidence = {
    requestId, deploymentId: matches(deploymentId, DEPLOYMENT_ID) ? deploymentId : null,
    releaseId: null, eligibilityId: null, operation: null, injuryKind: null, healthKind: null,
    reason: null, durable: false, event: null, code: null,
  };

  const remaining = () => budgetEndsAt - now().getTime();
  const budgeted = (timeout) => Math.min(timeout, remaining() - RESPONSE_RESERVE_MS);
  const saveFits = () => remaining() >= saveTimeoutMs + statusTimeoutMs + RESPONSE_RESERVE_MS;

  function startReport(step, reason) {
    try {
      return Promise.resolve(report(new Error(reason), { route: ENDPOINT, step, requestId })).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  // Telemetry (decision log, decision insert): fire and forget.
  function reportTelemetry(step, reason) {
    startReport(step, reason);
  }

  // Required D02/G8 reports: one bounded completion before the response is sent, so
  // the invocation is not frozen during the reporter's flush. The window does not depend
  // on the response budget left: it is capped at REQUIRED_REPORT_MAX_MS and ends at the
  // delivery deadline. It never throws and never changes the decided response.
  async function reportRequired(step, reason) {
    const delivery = startReport(step, reason);
    const wait = Math.min(REQUIRED_REPORT_MAX_MS, Math.max(0, reportDeadlineEndsAt - now().getTime()));
    if (!(wait > 0)) return;
    let timer;
    try {
      await Promise.race([delivery, new Promise((resolve) => { timer = setTimeout(resolve, wait); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function rpc(name, args) {
    const timeout = budgeted(name === RPC.status ? statusTimeoutMs : name === RPC.save ? saveTimeoutMs : rpcTimeoutMs);
    if (!(timeout > 0)) return { state: 'timeout' };
    try {
      const result = await withAbort(timeout, (signal) => admin.rpc(name, args).abortSignal(signal));
      if (result === TRANSPORT_TIMEOUT) return { state: 'timeout' };
      if (!isObject(result) || !Object.hasOwn(result, 'data') || !Object.hasOwn(result, 'error')) {
        return { state: 'malformed' };
      }
      if (isFetchLoss(result)) return { state: 'lost' };
      const success = result.error === null;
      const minimumStatus = success ? 200 : 300;
      const maximumStatus = success ? 299 : 599;
      if ((Object.hasOwn(result, 'success') && result.success !== success)
        || (Object.hasOwn(result, 'status') && (!Number.isInteger(result.status)
          || result.status < minimumStatus || result.status > maximumStatus))
        || (!success && result.data !== null)) {
        return { state: 'malformed' };
      }
      if (!success) return generateRpcError(name, result.error);
      if (name === RPC.save && (result.data === null || (Array.isArray(result.data) && result.data.length === 0))) {
        return { state: 'lost' };
      }
      return { state: 'ok', data: result.data };
    } catch (error) {
      if (isThrownLoss(error)) return { state: 'lost' };
      // A thrown error counts as a SQL answer only with a recognised code or message.
      if (error?.code === '45417' || KNOWN_SQL_MESSAGES.has(error?.message)) return generateRpcError(name, error);
      return { state: 'malformed' };
    }
  }

  async function rpcFailure(result, name, reconciling = false) {
    if (result.state === 'integrity' || result.state === 'malformed') {
      await reportRequired(name, 'engine_a_rpc_' + result.state);
      return { status: 500, body: { outcome: 'internal_error' } };
    }
    if (name === RPC.status && (result.state === 'timeout' || (reconciling && result.state === 'lost'))) {
      return IN_PROGRESS;
    }
    return UNAVAILABLE;
  }

  async function planAdvice(code, reason) {
    const result = await rpc(RPC.usability, { p_user_id: userId });
    if (result.state === 'integrity' || result.state === 'malformed') {
      return { failure: await rpcFailure(result, RPC.usability) };
    }
    if (result.state !== 'ok') return { keptPlan: false, nextStep: 'try_later' };
    const value = result.data;
    if (!exactKeys(value, ['outcome', 'kind', 'usable']) || value.outcome !== 'usability'
      || !['engine_a', 'current', 'none'].includes(value.kind) || typeof value.usable !== 'boolean'
      || (value.kind === 'none' && value.usable)) return { failure: UNAVAILABLE };
    return { keptPlan: value.usable, nextStep: nextStep(code, reason, value.usable) };
  }

  async function mapRefusal(value, source, savedAttempt = false) {
    const { code } = value;
    if ((value.durable === false && code !== 'SUBSCRIPTION_REQUIRED' && !INTEGRITY_CODES.includes(code))
      || (value.outcome === 'stale' && !STALE_CODES.includes(code))) {
      await reportRequired(source, 'engine_a_unmapped_code');
      return UNAVAILABLE;
    }
    if (code === 'SUBSCRIPTION_REQUIRED') return SUBSCRIPTION;
    // An expired, unconsumed current-route authorization (M6 status_body l.657-658) is
    // terminal for this attempt id: the client must start over with a new one.
    if (code === 'ROUTE_DECISION_REQUIRED' && [RPC.status, RPC.resolve].includes(source)
      && exactKeys(value, ['outcome', 'code', 'nextStep']) && value.outcome === 'refused' && value.nextStep === 'try_later') {
      evidence.durable = true;
      return { status: 409, body: { outcome: 'refused', code, nextStep: 'try_later' } };
    }
    if (code === 'ROUTE_DECISION_REQUIRED' || code === 'ADMISSION_UNAVAILABLE') return UNAVAILABLE;
    const wire = refusalWire(code, value.outcome === 'unsupported');
    if (!wire) {
      await reportRequired(source, 'engine_a_unmapped_code');
      return UNAVAILABLE;
    }

    const body = { outcome: wire.outcome, code };
    if (wire.outcome !== 'attempt_conflict') {
      const advice = Object.hasOwn(value, 'keptPlan')
        ? { keptPlan: value.keptPlan, nextStep: value.nextStep }
        : await planAdvice(code, value.reason);
      if (advice.failure) return advice.failure;
      Object.assign(body, advice);
    }
    if (code === 'OPERATION_REFUSED' && value.detail != null) body.nextAvailableAt = value.detail;
    evidence.reason = value.reason ?? null;
    evidence.durable = value.durable ?? (savedAttempt || Object.hasOwn(value, 'state') || Object.hasOwn(value, 'reason'));
    evidence.event = wire.event;
    evidence.code = code;
    return { status: wire.status, body };
  }

  let identity;
  async function status(reconciling = false) {
    const result = await rpc(RPC.status, identity);
    if (result.state !== 'ok') return { failure: await rpcFailure(result, RPC.status, reconciling) };
    if (!validStatus(result.data, identity.p_attempt_id)) return { failure: UNAVAILABLE };
    return result;
  }

  async function mapStatus(value, source, provisionalSave) {
    if (provisionalSave && value.outcome !== 'saved' && value.outcome !== 'in_progress'
      && !(value.outcome === 'refused' && value.code === 'SUBSCRIPTION_REQUIRED')) return UNAVAILABLE;
    switch (value.outcome) {
      case 'saved': {
        if (provisionalSave && !RECEIPT_KEYS.every((key) => value.receipt[key] === provisionalSave.receipt[key])) {
          return UNAVAILABLE;
        }
        const replayed = provisionalSave?.replayed ?? true;
        evidence.durable = true;
        evidence.event = replayed ? 'replay' : 'commit';
        return { status: 200, body: { outcome: 'saved', receipt: value.receipt, replayed } };
      }
      case 'route_current': {
        const { durable, ...authorization } = value;
        evidence.durable = true;
        evidence.event = 'route_current';
        evidence.reason = authorization.reason ?? null;
        return { status: 200, body: authorization };
      }
      case 'in_progress':
        return IN_PROGRESS;
      case 'refused':
      case 'unsupported':
      case 'stale':
        return mapRefusal(value, source);
      default:
        return UNAVAILABLE;
    }
  }

  async function execute(admission, expected) {
    if (!OPERATIONS.slice(0, 3).includes(body.operation)) return UNAVAILABLE;
    evidence.durable = true;
    const token = newLeaseToken();
    let firstArgsSha;
    let firstArgs;
    for (let pass = 0; pass < 2; pass += 1) {
      // A save starts only when its own timeout and the confirming status fit the budget.
      if (!saveFits()) return pass === 0 ? RETRY_LATER : IN_PROGRESS;
      const result = await rpc(RPC.claim, { ...identity, p_lease_token: token });
      if (result.state !== 'ok') return rpcFailure(result, RPC.claim);
      const claim = result.data;
      if (!validClaim(claim, token)) return UNAVAILABLE;
      if (claim.outcome === 'in_progress') return IN_PROGRESS;
      if (claim.outcome === 'refused') return mapRefusal(claim, RPC.claim);
      if (claim.outcome === 'terminal') {
        const confirmed = await status(true);
        if (confirmed.failure) return confirmed.failure;
        const value = confirmed.data;
        if (value.outcome === 'drained') return UNAVAILABLE;
        if (claim.state === 'committed') {
          if (value.outcome !== 'saved' && !(value.outcome === 'refused' && value.code === 'SUBSCRIPTION_REQUIRED')) {
            return UNAVAILABLE;
          }
        } else if (claim.state === 'in_progress_unknown') {
          if (value.outcome !== 'in_progress') return UNAVAILABLE;
        } else if (value.outcome !== 'refused' || value.code !== claim.code || value.state !== claim.state) {
          return UNAVAILABLE;
        }
        return mapStatus(value, RPC.status);
      }
      if (claim.outcome !== 'claimed' || Date.parse(claim.leaseUntil) > Date.parse(admission.deadlineAt)
        || (pass === 1 && claim.execution !== 2)) return UNAVAILABLE;

      const { p_digest, ...key } = identity;
      const fetched = await rpc(RPC.args, key);
      if (fetched.state !== 'ok') return rpcFailure(fetched, RPC.args);
      const stored = fetched.data;
      if (exactKeys(stored, ['outcome', 'code']) && stored.outcome === 'refused' && stored.code === 'ATTEMPT_CONFLICT') {
        return mapRefusal(stored, RPC.args);
      }
      // next_week can resolve to feedback_adjustment only on the current path, so an
      // Engine A execution must still have the operation bound by this request.
      if (!validStoredArgs(stored, p_digest, claim.execution, body.operation)
        || !argsMatchAdmission(stored.args, expected)) return UNAVAILABLE;
      if (pass === 1 && (stored.argsSha256 !== firstArgsSha || !canonicalEqual(stored.args, firstArgs))) {
        return UNAVAILABLE;
      }
      firstArgsSha = stored.argsSha256;
      firstArgs = stored.args;
      if (!saveFits()) return pass === 0 ? RETRY_LATER : IN_PROGRESS;
      const save = await rpc(RPC.save, {
        p_user_id: key.p_user_id, p_attempt_id: key.p_attempt_id, p_request_digest: p_digest, ...stored.args,
      });
      if (save.state === 'ok') {
        if (!Array.isArray(save.data) || save.data.length !== 1
          || !validSave(save.data[0], body.attemptId, stored.args)) return UNAVAILABLE;
        const row = save.data[0];
        if (row.outcome === 'in_progress') return IN_PROGRESS;
        if (row.outcome !== 'saved') return mapRefusal(row, RPC.save, row.outcome === 'refused');
        const confirmed = await status(true);
        return confirmed.failure ?? mapStatus(confirmed.data, RPC.status, row);
      }
      if (!['lost', 'timeout'].includes(save.state)) return rpcFailure(save, RPC.save);
      const recovered = await status(true);
      if (recovered.failure) return recovered.failure;
      const found = recovered.data;
      // A recovered receipt must describe the args this request sent.
      if (found.outcome === 'saved' && (found.receipt.contentRevision !== stored.args.p_plan_data.contentRevision
        || (found.receipt.nutritionPlanId === null) !== (stored.args.p_nutrition_plan_data === null))) {
        return UNAVAILABLE;
      }
      if (found.outcome !== 'admitted') {
        return found.outcome === 'route_current' || found.code === 'ROUTE_DECISION_REQUIRED'
          ? UNAVAILABLE : mapStatus(found, RPC.status);
      }
      if (recovered.data.deadlineAt !== admission.deadlineAt) return UNAVAILABLE;
      if (now().getTime() > Date.parse(admission.deadlineAt)) return IN_PROGRESS;
      if (pass === 1 || claim.execution === 2) return RETRY_LATER;
    }
    return RETRY_LATER;
  }

  async function decide() {
    if (evidence.deploymentId === null) return UNAVAILABLE;
    const entitlementTimeout = budgeted(rpcTimeoutMs);
    if (!(entitlementTimeout > 0)) return RETRY_LATER;
    const entitlement = await checkEntitlementStrict({ admin, userId, timeoutMs: entitlementTimeout, now });
    if (!entitlement.allowed) return SUBSCRIPTION;
    const { active, accessExpiresAt, lastSyncedAt } = entitlement.triple;
    if (active !== true || (accessExpiresAt !== null && !timestamp(accessExpiresAt)) || !timestamp(lastSyncedAt)) {
      return SUBSCRIPTION;
    }
    const field = bodyProblem(body);
    if (field !== null) return { status: 400, body: { code: 'invalid_body', field } };
    let nutritionPlan;
    try {
      nutritionPlan = JSON.parse(JSON.stringify(body.nutritionPlan));
    } catch {
      return { status: 400, body: { code: 'invalid_body', field: 'nutritionPlan' } };
    }

    const digest = engineRequestDigestV1({ ...body, nutritionPlan });
    identity = { p_user_id: userId, p_attempt_id: body.attemptId, p_route: 'engine_a', p_digest: digest };
    evidence.operation = body.operation;
    const before = await status();
    if (before.failure) return before.failure;
    // Resume: no re-serve. The digest binds the operation and nutrition; the stored
    // args row is the authority for coach, plan and week.
    const resumed = { fresh: false, operation: body.operation, nutrition: nutritionPlan };
    if (before.data.outcome === 'admitted') return execute(before.data, resumed);
    if (before.data.outcome !== 'none') return mapStatus(before.data, RPC.status);

    const result = await rpc(RPC.snapshot, { p_user_id: userId, p_declared_operation: body.operation });
    if (result.state !== 'ok') return rpcFailure(result, RPC.snapshot);
    const snapshot = result.data;
    if (!validSnapshot(snapshot, userId)) return UNAVAILABLE;
    const stale = staleCode(body, snapshot);
    if (stale) return mapRefusal({ outcome: 'stale', code: stale }, RPC.snapshot);

    evidence.operation = snapshot.classifiedOperation;
    const serving = await servingDecision(snapshot, evidence, { loadRelease, createComposer, normalizeProfile });
    if (!serving) return UNAVAILABLE;
    const offered = serving.kind === 'offered';
    const coachId = offered ? resolveServerCoachId(snapshot.coachPersona) : null;
    if (offered && !COACHES.includes(coachId)) return UNAVAILABLE;
    const nutritionValid = snapshot.class > 2 || nutritionPlan !== null;
    const resolveStarted = now();
    const decision = await rpc(RPC.resolve, {
      p_user_id: userId,
      p_attempt_id: body.attemptId,
      p_request_digest: digest,
      p_class: snapshot.class,
      p_operation: snapshot.classifiedOperation,
      p_planning_revision: snapshot.planningRevision,
      p_safety_fingerprint: body.expectedSafetyFingerprint,
      p_expected_no_active_plan: body.expectedActivePlanId === null,
      p_expected_plan_id: body.expectedActivePlanId,
      p_expected_content_revision: body.expectedActiveRevision?.contentRevision ?? null,
      p_expected_schedule_revision: body.expectedActiveRevision?.scheduleRevision ?? null,
      p_serving_class: serving.kind,
      p_eligibility_id: evidence.eligibilityId,
      p_eligibility_code: serving.code ?? null,
      p_observed_release_id: evidence.releaseId,
      p_observed_manifest_sha256: evidence.manifestSha256 ?? null,
      p_nutrition_valid: nutritionValid,
      p_injury_kind: evidence.injuryKind,
      p_health_kind: evidence.healthKind,
      p_entitlement_active: active,
      p_entitlement_expires_at: accessExpiresAt,
      p_entitlement_synced_at: lastSyncedAt,
      p_deployment_id: deploymentId,
      p_request_id: requestId,
      p_save_args: offered ? {
        operation: snapshot.classifiedOperation,
        coach_id: coachId,
        plan_type: 'weekly',
        activate_on: null,
        plan_data: serving.payload,
        nutrition_plan_data: nutritionPlan,
      } : null,
    });
    const resolveEnded = now();
    if (decision.state !== 'ok') return rpcFailure(decision, RPC.resolve);
    const value = decision.data;
    if (!validStatus(value, body.attemptId, true)) return UNAVAILABLE;
    if (value.outcome === 'admit' && (!offered || (snapshot.class < 3 && nutritionPlan === null))) {
      return UNAVAILABLE;
    }
    // Status-shaped duplicate answers (M6 resolve step 2) carry no durable flag.
    const fresh = value.outcome === 'admit' || value.outcome === 'stale' || Object.hasOwn(value, 'durable');
    if (fresh && !freshDecisionAllowed(value, {
      cls: snapshot.class, kind: serving.kind, code: serving.code ?? null,
      engineActive: snapshot.activePlan?.source === 'engine_a', nutritionValid, observed: evidence.releaseId !== null,
      changedFields: snapshot.changedFields,
    })) return UNAVAILABLE;
    if (value.outcome === 'admit') {
      return execute(value, {
        fresh: true,
        operation: snapshot.classifiedOperation,
        nutrition: nutritionPlan,
        coachId,
        planData: serving.payload,
        // M6 resolve l.1181-1182: the week starts on the UTC Monday of attempt creation.
        weekNumber: snapshot.class === 1 ? 1 : snapshot.activePlan?.weekNumber ?? 1,
        mondays: [isoMondayUtc(resolveStarted), isoMondayUtc(resolveEnded)],
      });
    }
    if (value.outcome === 'admitted') return execute(value, resumed);
    // A competing request can complete the attempt between status and resolve.
    if (value.outcome === 'saved') {
      const confirmed = await status(true);
      return confirmed.failure ?? mapStatus(confirmed.data, RPC.status, value);
    }
    return mapStatus(value, RPC.resolve);
  }

  const response = await decide();
  try {
    logDecision('engine_plan.decision', {
      requestId,
      deploymentId: evidence.deploymentId,
      releaseId: evidence.releaseId,
      ...(evidence.manifestSha256 === undefined ? {} : { manifestSha256: evidence.manifestSha256 }),
      outcome: response.body.outcome ?? (response.status === 402 ? 'refused' : 'invalid_body'),
      code: response.body.code ?? null,
      reason: evidence.reason,
      durable: evidence.durable,
    });
  } catch {
    reportTelemetry('decision_log', 'engine_a_decision_log_failed');
  }
  // The response is decided: the audit insert gets only the budget left above the reserve.
  const insertTimeout = budgeted(rpcTimeoutMs);
  if (evidence.event !== null && !(insertTimeout > 0)) {
    reportTelemetry('decision_insert', 'engine_a_decision_insert_skipped');
  } else if (evidence.event !== null) {
    try {
      const result = await withAbort(insertTimeout, (signal) =>
        admin.from('engine_a_decisions').insert({
          user_id: userId,
          attempt_id: body.attemptId,
          event: evidence.event,
          code: evidence.code,
          release_id: evidence.releaseId,
          eligibility_id: evidence.eligibilityId,
          operation: evidence.operation,
          injury_kind: evidence.injuryKind,
          health_kind: evidence.healthKind,
        }).abortSignal(signal));
      if (!isObject(result) || result.error != null) throw new Error('Insert failed');
    } catch {
      reportTelemetry('decision_insert', 'engine_a_decision_insert_failed');
    }
  }
  return response;
}

export function createHandler({
  admin,
  evaluateIpAbuseLimit: checkIpLimit = evaluateIpAbuseLimit,
  evaluateUserMinuteLimit: checkUserLimit = evaluateUserMinuteLimit,
  minConfig,
  reportError: report = reportError,
  rpcTimeoutMs = 2500,
  statusTimeoutMs = 3000,
  saveTimeoutMs = 8000,
  deploymentId = process.env.VERCEL_DEPLOYMENT_ID,
  loadEngineARelease: loadRelease = loadEngineARelease,
  createArtifactServingV1: createComposer = createArtifactServingV1,
  normalizeEngineProfile: normalizeProfile = normalizeEngineProfile,
  now = () => new Date(),
  responseBudgetMs = RESPONSE_BUDGET_MS,
  requiredReportDeadlineMs = REQUIRED_REPORT_DEADLINE_MS,
  logDecision = (event, entry) => console.info(JSON.stringify({ event, ...entry })),
} = {}) {
  return async function handler(req, res) {
    const startedAt = now().getTime();
    const budgetEndsAt = startedAt + responseBudgetMs;
    const reportDeadlineEndsAt = startedAt + requiredReportDeadlineMs;
    const requestId = randomBytes(4).toString('hex');

    function send(status, body) {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ ...body, requestId }));
    }

    function sendRateLimit(retryAfter) {
      res.setHeader('Retry-After', String(retryAfter));
      return send(429, { error: "You're sending requests a little too fast. Please wait a moment and try again.", code: 'rate_limited' });
    }

    // Same bound as a required generate report; a reporter failure cannot change the response.
    async function sendIntegrityError(error, rpc) {
      const delivery = Promise.resolve().then(() => report(error, { route: ENDPOINT, step: rpc, requestId }))
        .catch(() => {});
      const wait = Math.min(REQUIRED_REPORT_MAX_MS, reportDeadlineEndsAt - now().getTime());
      if (wait > 0) {
        let timer;
        try {
          await Promise.race([delivery, new Promise((resolve) => { timer = setTimeout(resolve, wait); })]);
        } finally {
          clearTimeout(timer);
        }
      }
      return send(500, { outcome: 'internal_error' });
    }

    applyCorsHeaders(req, res, { headers: CORS_HEADERS });
    if (req.method === 'OPTIONS') return send(204, {});
    if (req.method !== 'POST') return send(405, { code: 'method_not_allowed' });

    const version = checkEngineAVersion(req, { config: minConfig });
    if (version.decision === 'update_required') {
      return send(426, {
        outcome: 'update_required', code: 'UPDATE_REQUIRED', storeUrl: resolveStoreUrl(null, readClientVersion(req).platform),
      });
    }
    if (version.decision !== 'allow') return send(503, ADMISSION_UNAVAILABLE);

    const ipLimit = await checkIpLimit(req, { endpoint: ENDPOINT, requestId });
    if (ipLimit.state === 'limited') return sendRateLimit(ipLimit.retryAfter);

    const parsed = await readBodyCapped(req, { maxBytes: 16384 });
    if (!parsed.ok) {
      return parsed.reason === 'too_large'
        ? send(413, { code: 'body_too_large' })
        : send(400, { code: parsed.reason });
    }
    const body = parsed.value;

    const client = admin === undefined ? createAdmin() : admin;
    if (!client) return send(503, ADMISSION_UNAVAILABLE);
    const userId = await getOwner(client, req.headers.authorization);
    if (!userId) return send(401, { code: 'unauthorized' });
    if (OWNER_KEYS.some((key) => Object.hasOwn(body, key))) return send(400, { code: 'invalid_body' });

    const userLimit = await checkUserLimit({ endpoint: ENDPOINT, userId, requestId });
    if (userLimit.state === 'limited') return sendRateLimit(userLimit.retryAfter);
    if (userLimit.state !== 'allowed') {
      res.setHeader('Retry-After', '30');
      return send(503, { outcome: 'retry_later' });
    }

    switch (body.action) {
      case 'read': {
        const { expected } = body;
        if (Object.keys(body).some((key) => key !== 'action' && key !== 'expected')
            || (Object.hasOwn(body, 'expected') && !validExpected(expected))) {
          return send(400, { code: 'invalid_body' });
        }

        const rpc = 'engine_a_get_active_plan';
        const result = await callRpc(client, rpc, {
          p_user_id: userId,
          p_plan_id: expected?.workoutPlanId ?? null,
          p_content_revision: expected?.contentRevision ?? null,
          p_schedule_revision: expected?.scheduleRevision ?? null,
        }, READ_OUTCOMES, rpcTimeoutMs);
        if (result.state === 'integrity') return sendIntegrityError(result.error, rpc);
        if (result.state !== 'ok') return send(503, ADMISSION_UNAVAILABLE);

        const { outcome, plan, workoutPlanId, contentRevision, scheduleRevision } = result.data;
        if (outcome !== 'plan') return send(200, { outcome });
        // A success the governed RPC cannot emit is an unavailable read, never a payload.
        if (!isObject(plan)
            || typeof workoutPlanId !== 'string' || !UUID.test(workoutPlanId)
            || typeof contentRevision !== 'string' || !CONTENT_REVISION.test(contentRevision)
            || !Number.isInteger(scheduleRevision) || scheduleRevision < 1 || scheduleRevision > 2147483647
            || (expected !== undefined && (workoutPlanId !== expected.workoutPlanId
              || contentRevision !== expected.contentRevision
              || scheduleRevision !== expected.scheduleRevision))) {
          return send(503, ADMISSION_UNAVAILABLE);
        }
        return send(200, { outcome, plan, workoutPlanId, contentRevision, scheduleRevision });
      }

      case 'propose_schedule':
      case 'confirm_schedule': {
        if (Object.keys(body).length !== 1) return send(400, { code: 'invalid_body' });
        const rpc = 'engine_a_plan_usability';
        const result = await callRpc(client, rpc, { p_user_id: userId }, USABILITY_OUTCOMES, rpcTimeoutMs);
        if (result.state === 'integrity') return sendIntegrityError(result.error, rpc);
        const keptPlan = result.state === 'ok' && PLAN_KINDS.has(result.data.kind) && result.data.usable === true;
        return send(200, {
          outcome: 'refused', code: 'OPERATION_NOT_SUPPORTED', keptPlan, nextStep: keptPlan ? 'none' : 'try_later',
        });
      }

      case 'generate': {
        const response = await generatePlan({
          admin: client, userId, body, requestId, deploymentId, now, report, logDecision,
          loadRelease, createComposer, normalizeProfile, rpcTimeoutMs, statusTimeoutMs, saveTimeoutMs, budgetEndsAt, reportDeadlineEndsAt,
        });
        return send(response.status, response.body);
      }
      default:
        return send(400, { code: 'invalid_action' });
    }
  };
}

export default createHandler();
