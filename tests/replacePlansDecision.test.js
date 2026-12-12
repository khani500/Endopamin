import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import replacePlans, { decisionClientDigest, handleRequest } from '../api/replace-plans.js';
import * as appVersion from '../api/_appVersion.js';
import { reportError, reportMessage } from '../api/_sentry.js';
import { resetUpstash } from './_upstashFake.js';

vi.mock('@upstash/redis', async () => (await import('./_upstashFake.js')).redisModule);
vi.mock('@upstash/ratelimit', async () => (await import('./_upstashFake.js')).ratelimitModule);
vi.mock('../api/_sentry.js', () => ({ reportError: vi.fn(async () => {}), reportMessage: vi.fn(async () => {}) }));

const ID = '11111111-1111-4111-8111-111111111111';
const OWNER = '00000000-0000-4000-8000-000000009701';
const WORKOUT = '22222222-2222-4222-8222-222222222222';
const NUTRITION = '33333333-3333-4333-8333-333333333333';
const ACTIVE = '44444444-4444-4444-8444-444444444444';
const REQUEST = 'current-fixture';
const PLAN_REVISION = 'v1:' + 'a'.repeat(64);
const FINGERPRINT = 'v1:' + 'b'.repeat(64);
const DIGEST = 'c'.repeat(64);
const ARGS_SHA = 'd'.repeat(64);
const NOW = Date.now();
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const DEADLINE = new Date(NOW + 10000).toISOString();
const LEASE = new Date(NOW + 9000).toISOString();
const DETAIL = '2027-01-02T03:04:05.124Z';
const BASE_PROFILE = {
  gender: 'female', age: 30, days_per_week: 6, session_duration: 60, planning_revision: PLAN_REVISION,
};
const RPC = {
  args: 'engine_a_attempt_args_get', record: 'engine_a_record_current_decision',
  claim: 'engine_a_claim_execution', save: 'replace_user_plans_atomic', status: 'engine_a_attempt_status',
};
const CURRENT_KEY = { p_user_id: OWNER, p_attempt_id: ID, p_route: 'current' };
const IDENTITY = { ...CURRENT_KEY, p_digest: DIGEST };
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function days(exercise = { name: 'Squat' }) {
  return DAYS.map((day, index) => index === 6
    ? { day, type: 'rest', focus: 'Rest', exercises: [] }
    : { day, type: 'training', focus: 'Strength', exercises: [{ ...exercise }] });
}

function legacyBody(overrides = {}) {
  return {
    clientAttemptId: ID, coachId: 'aria', planType: 'weekly', weekStart: TODAY, weekNumber: 1,
    activateOn: null, operation: 'initial_setup', expectedSafetyFingerprint: FINGERPRINT,
    workoutPlan: { days: days() }, ...overrides,
  };
}

function body(overrides = {}) {
  return legacyBody({
    planningRevision: PLAN_REVISION, expectedActivePlanId: null, expectedActiveRevision: null,
    nutritionPlan: { calories: 2200 }, ...overrides,
  });
}

const normalized = (value) => JSON.parse(JSON.stringify(value));
const digestOf = (value) => decisionClientDigest(normalized(value));
const ok = (data) => ({ data, error: null });
const sqlError = (code, message) => ({ data: null, error: { code, message, details: null, hint: null }, status: 400 });
const loss = () => ({
  data: null, status: 0, statusText: '', count: null, success: false,
  error: { code: '', message: 'TypeError: fetch failed', details: 'SocketError: other side closed', hint: '' },
});

function argsFor(request, profile = BASE_PROFILE) {
  return {
    p_operation: request.operation,
    p_workout_coach_id: request.coachId,
    p_workout_plan_type: request.planType,
    p_workout_week_start: request.weekStart,
    p_workout_week_number: request.weekNumber,
    p_workout_activate_on: request.activateOn ?? null,
    p_nutrition_plan_data: normalized(request.nutritionPlan ?? null),
    p_expected_safety_fingerprint: request.expectedSafetyFingerprint,
    p_workout_plan_data: {
      coachId: request.coachId, days: normalized(request.workoutPlan.days), gender: profile.gender,
      ...(profile.session_duration == null ? {} : { sessionDuration: profile.session_duration }),
    },
  };
}

function found(request, args, executionsUsed = 0) {
  return {
    outcome: 'found', args: structuredClone(args), argsSha256: ARGS_SHA,
    requestDigest: DIGEST, clientDigest: digestOf(request), executionsUsed,
  };
}

function recorded() {
  return { outcome: 'recorded', repeated: false, requestDigest: DIGEST, deadlineAt: DEADLINE };
}

function claimed(args, execution = 1) {
  return { outcome: 'claimed', leaseToken: args.p_lease_token, execution, leaseUntil: LEASE };
}

function receipt(nutritionPlanId = NUTRITION) {
  return { attemptId: ID, workoutPlanId: WORKOUT, nutritionPlanId, contentRevision: null, scheduleRevision: null };
}

function saved(nutritionPlanId = NUTRITION) {
  return { outcome: 'saved', replayed: true, route: 'current', receipt: receipt(nutritionPlanId) };
}

function successful(nutritionPlanId = NUTRITION) {
  return {
    workout_plan_id: WORKOUT, nutrition_plan_id: nutritionPlanId, replayed: false,
    outcome_code: null, outcome_detail: null,
  };
}

function refused(code, detail = null) {
  return { workout_plan_id: null, nutrition_plan_id: null, replayed: false, outcome_code: code, outcome_detail: detail };
}

function terminal(code = 'OPERATION_REFUSED') {
  const state = code === 'DEADLINE_EXCEEDED' ? 'expired' : 'refused';
  const nextStep = ['STALE_PROFILE', 'STALE_FINGERPRINT', 'STALE_ACTIVE_PLAN'].includes(code) ? 'edit_setup' : 'try_later';
  return { outcome: 'refused', state, code, keptPlan: false, nextStep };
}

function response() {
  return {
    statusCode: null, headers: {}, body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

function harness({ request = body(), original = request, replay = false, stored, profile = {}, replies = {},
  legacyRow, clock = () => NOW, readProfile = (_signal, row) => ok(row) } = {}) {
  const calls = [];
  const counts = new Map();
  let executionsUsed = 0;
  let recordedArgs = stored ?? (replay ? argsFor(original) : undefined);
  const profileRow = { ...BASE_PROFILE, ...profile };
  let profileSignal;
  const res = response();

  function reply(name, args, index) {
    if (name === RPC.args) return ok(index === 0 && !replay
      ? { outcome: 'none' } : found(original, recordedArgs, executionsUsed));
    if (name === RPC.record) return ok(recorded());
    if (name === RPC.claim) return ok(claimed(args, index + 1));
    const nutritionId = args?.p_route_decision_id
      ? (args.p_nutrition_plan_data === null ? null : NUTRITION)
      : (recordedArgs?.p_nutrition_plan_data == null ? null : NUTRITION);
    if (name === RPC.status) return ok(saved(nutritionId));
    if (name === RPC.save) return ok([legacyRow ?? successful(nutritionId)]);
    throw new Error('Unexpected RPC ' + name);
  }

  const admin = {
    auth: { async getUser(token) {
      calls.push({ auth: token });
      return { data: { user: { id: OWNER } }, error: null };
    } },
    from(name) {
      const call = { table: name, predicates: [] };
      calls.push(call);
      const query = {
        select(columns) { call.columns = columns; return query; },
        eq(column, value) { call.predicates.push([column, value]); return query; },
        abortSignal(signal) { profileSignal = signal; return query; },
        async maybeSingle() {
          if (name === 'user_entitlements') {
            return ok({ active: true, access_expires_at: null, last_synced_at: new Date(NOW).toISOString() });
          }
          if (name === 'profiles') return readProfile(profileSignal, profileRow);
          if (name === 'workout_plans' || name === 'nutrition_plans') return ok(null);
          throw new Error('Unexpected table ' + name);
        },
      };
      return query;
    },
    rpc(name, args) {
      const index = counts.get(name) ?? 0;
      counts.set(name, index + 1);
      const call = { rpc: name, args: structuredClone(args), signal: null };
      calls.push(call);
      async function execute() {
        if (name === RPC.record) {
          recordedArgs = Object.fromEntries(Object.keys(argsFor(request)).map((key) => [key, args[key]]));
        }
        const handler = replies[name];
        const result = await (handler ? handler(args, index, () => reply(name, args, index), call.signal) : reply(name, args, index));
        if (name === RPC.claim && result.data?.outcome === 'claimed') executionsUsed = result.data.execution;
        return result;
      }
      return {
        abortSignal(signal) { call.signal = signal; return execute(); },
        then(resolve, reject) { return execute().then(resolve, reject); },
      };
    },
  };
  const req = { method: 'POST', body: request, headers: { authorization: 'Bearer fixture-token' } };
  return {
    res, calls, request, run: () => handleRequest(req, res, REQUEST, { admin, now: clock }),
    tables: () => calls.filter((call) => call.table).map((call) => call.table),
    rpc: (name) => calls.filter((call) => call.rpc && (!name || call.rpc === name)),
    names: () => calls.filter((call) => call.rpc).map((call) => call.rpc),
  };
}

async function execute(options) {
  const test = harness(options);
  await test.run();
  return test;
}

function expectMapped(test, status, code) {
  expect(test.res.statusCode).toBe(status);
  expect(test.res.body).toMatchObject({ code, requestId: REQUEST });
}

function expectMalformed(test, writes = 0) {
  expectMapped(test, 500, 'internal_error');
  expect(reportError).toHaveBeenCalledTimes(1);
  expect(test.rpc(RPC.save)).toHaveLength(writes);
  expect(test.tables()).not.toContain('workout_plans');
  expect(test.tables()).not.toContain('nutrition_plans');
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUpstash();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('U1 decision request shape', () => {
  it.each([null, 'not-a-revision'])('rejects invalid own planningRevision %s without legacy fallback', async (planningRevision) => {
    const test = await execute({ request: body({ planningRevision }) });
    expect(test.res.statusCode).toBe(400);
    expect(test.res.body.field).toBe('planningRevision');
    expect(test.names()).toEqual([]);
  });

  it('ignores inherited planningRevision and rejects decision-only fields on legacy requests', async () => {
    const inherited = Object.setPrototypeOf(legacyBody(), { planningRevision: PLAN_REVISION });
    const legacy = await execute({ request: inherited });
    expect(legacy.res.statusCode).toBe(200);
    expect(legacy.names()).toEqual([RPC.save]);
    const invalid = await execute({ request: legacyBody({ expectedActivePlanId: null }) });
    expect(invalid.res.body).toEqual({ error: 'Unknown field', field: 'expectedActivePlanId', requestId: REQUEST });
  });

  it.each(['expectedActivePlanId', 'expectedActiveRevision'])('B7 requires an own %s even when the inherited value is valid', async (field) => {
    const request = body();
    delete request[field];
    Object.setPrototypeOf(request, { [field]: null });
    const rejected = await execute({ request });
    expect(rejected.res.statusCode).toBe(400);
    expect(rejected.res.body.field).toBe(field);
    expect(rejected.tables()).toEqual(['user_entitlements']);
    expect(rejected.names()).toEqual([]);

    resetUpstash();
    const accepted = await execute({ request: { ...request, [field]: null } });
    expect(accepted.res.statusCode).toBe(200);
    expect(accepted.rpc(RPC.record)).toHaveLength(1);
  });

  it('accepts setup_change only on the decision shape', async () => {
    const legacy = await execute({ request: legacyBody({ operation: 'setup_change' }) });
    expectMapped(legacy, 400, 'invalid_operation');
    const decision = await execute({ request: body({ operation: 'setup_change' }) });
    expect(decision.res.statusCode).toBe(200);
    expect(decision.rpc(RPC.record)[0].args.p_operation).toBe('setup_change');
  });

  it.each([
    ['no active plan', null, null],
    ['active plan without revisions', ACTIVE, null],
    ['active plan with revisions', ACTIVE, { contentRevision: DIGEST, scheduleRevision: 2147483647 }],
  ])('accepts %s', async (_name, expectedActivePlanId, expectedActiveRevision) => {
    const test = await execute({ request: body({ expectedActivePlanId, expectedActiveRevision }) });
    expect(test.res.statusCode).toBe(200);
    expect(test.rpc(RPC.record)[0].args).toMatchObject({
      p_expected_no_active_plan: expectedActivePlanId === null, p_expected_plan_id: expectedActivePlanId,
      p_expected_content_revision: expectedActiveRevision?.contentRevision ?? null,
      p_expected_schedule_revision: expectedActiveRevision?.scheduleRevision ?? null,
    });
  });

  it.each([
    ['missing plan id', (value) => delete value.expectedActivePlanId],
    ['missing revision', (value) => delete value.expectedActiveRevision],
    ['invalid id', (value) => { value.expectedActivePlanId = 'no'; }],
    ['revision without plan id', (value) => { value.expectedActiveRevision = { contentRevision: DIGEST, scheduleRevision: 1 }; }],
    ['extra revision field', (value) => Object.assign(value, {
      expectedActivePlanId: ACTIVE, expectedActiveRevision: { contentRevision: DIGEST, scheduleRevision: 1, extra: true },
    })],
    ['revision outside int4', (value) => Object.assign(value, {
      expectedActivePlanId: ACTIVE, expectedActiveRevision: { contentRevision: DIGEST, scheduleRevision: 2147483648 },
    })],
  ])('rejects %s before decision RPCs', async (_name, mutate) => {
    const request = body();
    mutate(request);
    const test = await execute({ request });
    expect(test.res.statusCode).toBe(400);
    expect(test.names()).toEqual([]);
  });
});

describe('U2 finite body normalization', () => {
  it.each([
    ['nutrition top', 'nutritionPlan', '1e400', (x) => ({ nutritionPlan: { kcal: x } })],
    ['nutrition nested', 'nutritionPlan', '1e400', (x) => ({ nutritionPlan: { meal: { kcal: x } } })],
    ['nutrition array', 'nutritionPlan', '1e400', (x) => ({ nutritionPlan: { meals: [x] } })],
    ['workout top', 'workoutPlan', '1e400', (x) => ({ workoutPlan: { days: days(), extra: x } })],
    ['workout reps', 'workoutPlan', '1e400', (x) => ({ workoutPlan: { days: days({ name: 'Squat', reps: x }) } })],
    ['workout array', 'workoutPlan', '1e400', (x) => ({ workoutPlan: { days: days(), extra: [x] } })],
    ['negative overflow', 'nutritionPlan', '-1e400', (x) => ({ nutritionPlan: { kcal: x } })],
  ])('rejects %s with no post-gate access', async (_name, field, token, overrides) => {
    const request = JSON.parse(JSON.stringify(body(overrides('OVERFLOW'))).replaceAll('"OVERFLOW"', token));
    const test = await execute({ request });
    expect(test.res.statusCode).toBe(400);
    expect(test.res.body).toEqual({ code: 'invalid_body', field });
    expect(test.names()).toEqual([]);
    expect(test.tables()).toEqual(['user_entitlements']);
  });

  it('normalizes negative zero and preserves fractions in digest and stored args', async () => {
    const negative = await execute({ request: body({ nutritionPlan: { fraction: 1.5, zero: -0 } }) });
    const positive = await execute({ request: body({ nutritionPlan: { fraction: 1.5, zero: 0 } }) });
    const left = negative.rpc(RPC.record)[0].args;
    const right = positive.rpc(RPC.record)[0].args;
    expect(left).toEqual(right);
    expect(left.p_nutrition_plan_data).toEqual({ fraction: 1.5, zero: 0 });
    expect(Object.is(left.p_nutrition_plan_data.zero, -0)).toBe(false);
  });
});

// This preserves the previous recursive byte encoding for shallow reference fixtures.
function previousCanonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(previousCanonicalJson).join(',') + ']';
  const fields = Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + previousCanonicalJson(value[key]));
  return '{' + fields.join(',') + '}';
}

describe('U3 whole-body canonical digest', () => {
  it.each([
    body(),
    body({ nutritionPlan: { '2': 0, '10': -0, 'a': ['café', 'β', 1.5, null] }, planSchemaVersion: 1 }),
    body({ nutritionPlan: null, workoutPlan: { days: days({ name: ' Squat ', reps: 1.5 }) } }),
  ])('B3 preserves the previous canonical bytes for shallow fixture %#', (fixture) => {
    const expected = createHash('sha256').update(previousCanonicalJson(normalized(fixture)), 'utf8').digest('hex');
    expect(digestOf(fixture)).toBe(expected);
  });

  it.each([
    ['array', '[', ']'], ['object', '{"level":', '}'],
  ])('B3 includes deeply nested %s metadata in the digest and excludes it from cleaned args', async (_kind, open, close) => {
    const placeholder = 'DIGEST_FIXTURE_METADATA';
    const template = body({ workoutPlan: { days: days(), metadata: placeholder } });
    const metadata = open.repeat(4000) + '0' + close.repeat(4000);
    const raw = JSON.stringify(template).replace(JSON.stringify(placeholder), metadata);
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(256 * 1024);
    const expected = createHash('sha256')
      .update(previousCanonicalJson(template).replace(JSON.stringify(placeholder), metadata), 'utf8').digest('hex');
    const test = await execute({ request: JSON.parse(raw) });
    expect(test.res.statusCode).toBe(200);
    expect(test.names().slice(0, 2)).toEqual([RPC.args, RPC.record]);
    const record = test.rpc(RPC.record)[0].args;
    expect(record.p_client_digest).toBe(expected);
    expect(record.p_workout_plan_data).toEqual(argsFor(template).p_workout_plan_data);
  });

  it('B2 includes the request ID when normalization fails before any RPC', async () => {
    const nutritionPlan = { calories: 2200 };
    const toJSON = vi.fn(() => { throw new TypeError('Cannot normalize this fixture'); });
    Object.defineProperty(nutritionPlan, 'toJSON', { value: toJSON });

    const test = await execute({ request: body({ nutritionPlan }) });
    expect(test.res.statusCode).toBe(400);
    expect(test.res.body).toEqual({ code: 'invalid_body', field: 'body', requestId: REQUEST });
    expect(toJSON).toHaveBeenCalledOnce();
    expect(test.names()).toEqual([]);
  });

  const base = body({ expectedActivePlanId: ACTIVE, expectedActiveRevision: { contentRevision: DIGEST, scheduleRevision: 1 },
    nutritionPlan: { z: [1, 2], a: 1 }, planSchemaVersion: 1 });
  const changes = {
    clientAttemptId: ACTIVE, coachId: 'nova', planType: 'monthly', weekStart: '2027-01-01', weekNumber: 2,
    activateOn: TODAY, operation: 'feedback_adjustment', expectedSafetyFingerprint: PLAN_REVISION,
    workoutPlan: { days: [...days()].reverse() }, planningRevision: FINGERPRINT, expectedActivePlanId: WORKOUT,
    expectedActiveRevision: { contentRevision: DIGEST, scheduleRevision: 2 },
    nutritionPlan: { z: [2, 1], a: 1 }, planSchemaVersion: undefined,
  };
  it.each(Object.entries(changes))('binds %s into the client digest', (key, value) => {
    expect(digestOf({ ...base, [key]: value })).not.toBe(digestOf(base));
  });

  it('ignores object key order and preserves array order and UTF-8', async () => {
    const request = body({ nutritionPlan: { z: ['café', 'β'], a: 1 } });
    const reversed = Object.fromEntries(Object.entries(request).reverse());
    reversed.nutritionPlan = { a: 1, z: ['café', 'β'] };
    const first = await execute({ request });
    const second = await execute({ request: reversed });
    const digest = first.rpc(RPC.record)[0].args.p_client_digest;
    expect(digest).toBe(second.rpc(RPC.record)[0].args.p_client_digest);
    expect(digest).not.toBe(digestOf({ ...request, nutritionPlan: { a: 1, z: ['β', 'café'] } }));
    const independentlySorted = (value) => Array.isArray(value) ? value.map(independentlySorted)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, independentlySorted(value[key])]))
        : value;
    expect(digest).toBe(createHash('sha256').update(JSON.stringify(independentlySorted(request)), 'utf8').digest('hex'));
  });
});

describe('U4 replay lookup runs before profiles', () => {
  it('replays matching input without profile reads, stamping, or record', async () => {
    const request = body();
    const stored = argsFor(request, { gender: 'male', session_duration: 90 });
    const test = await execute({ request, replay: true, stored, profile: { gender: null, days_per_week: 1 } });
    expect(test.res.statusCode).toBe(200);
    expect(test.tables()).toEqual(['user_entitlements']);
    expect(test.names()).toEqual([RPC.args, RPC.claim, RPC.args, RPC.save, RPC.status]);
    expect(test.rpc(RPC.save)[0].args.p_workout_plan_data).toEqual(stored.p_workout_plan_data);
    expect(test.rpc(RPC.args)[0].args).toEqual(CURRENT_KEY);
  });

  it('rejects changed digest before any other RPC', async () => {
    const original = body();
    const test = await execute({ original, request: { ...original, planSchemaVersion: 1 }, replay: true });
    expectMapped(test, 409, 'ATTEMPT_CONFLICT');
    expect(test.names()).toEqual([RPC.args]);
    expect(test.tables()).toEqual(['user_entitlements']);
  });

  it.each([
    [{ outcome: 'refused', code: 'ATTEMPT_CONFLICT' }, 'ATTEMPT_CONFLICT'],
    [{ outcome: 'drained' }, 'route_decision_required'],
  ])('maps initial lookup %j without a profile read', async (value, code) => {
    const test = await execute({ replies: { [RPC.args]: () => ok(value) } });
    expectMapped(test, 409, code);
    expect(test.names()).toEqual([RPC.args]);
    expect(test.tables()).toEqual(['user_entitlements']);
  });
});

describe('U5 fresh profile and legacy checks', () => {
  it('reads the exact five profile columns once after a none lookup', async () => {
    const test = await execute();
    expect(test.res.statusCode).toBe(200);
    expect(test.calls.filter((call) => call.table === 'profiles')).toEqual([{
      table: 'profiles', predicates: [['id', OWNER]], columns: 'gender, age, days_per_week, session_duration, planning_revision',
    }]);
    expect(test.calls.map((call) => call.rpc ?? call.table ?? 'auth').slice(0, 5))
      .toEqual(['auth', 'user_entitlements', RPC.args, 'profiles', RPC.record]);
  });

  it('rejects a revision mismatch before record, claim or writer', async () => {
    const test = await execute({ profile: { planning_revision: FINGERPRINT } });
    expectMapped(test, 409, 'plan_inputs_changed');
    expect(test.names()).toEqual([RPC.args]);
    expect(test.tables()).toEqual(['user_entitlements', 'profiles']);
  });

  it.each([
    ['missing gender', { gender: null }], ['underage', { age: 17 }],
    ['missing age', { age: null }], ['unavailable training days', { days_per_week: null }],
    ['wrong training count', { days_per_week: 5 }],
  ])('keeps the legacy response for %s', async (_name, profile) => {
    const legacy = await execute({ request: legacyBody(), profile });
    resetUpstash();
    const decision = await execute({ profile });
    expect(decision.res.statusCode).toBe(422);
    expect(decision.res.body).toEqual(legacy.res.body);
    expect(decision.res.headers).toEqual(legacy.res.headers);
    expect(decision.names()).toEqual([RPC.args]);
  });
});

const OUTCOMES = [
  ['OPERATION_REFUSED', 409, 'plan_operation_not_allowed'],
  ['OPERATION_NOT_SUPPORTED', 409, 'plan_operation_not_allowed'],
  ['STALE_FINGERPRINT', 409, 'safety_profile_changed'],
  ['STALE_PROFILE', 409, 'plan_inputs_changed'],
  ['STALE_ACTIVE_PLAN', 409, 'plan_inputs_changed'],
  ['STALE_ENTITLEMENT', 409, 'entitlement_changed'],
  ['SUBSCRIPTION_REQUIRED', 402, 'subscription_required'],
  ['ROUTE_DECISION_REQUIRED', 409, 'route_decision_required'],
  ['RELEASE_MISMATCH', 409, 'route_decision_required'],
  ['ATTEMPT_CONFLICT', 409, 'ATTEMPT_CONFLICT'],
  ['NUTRITION_INVALID', 400, 'invalid_nutrition'],
  ['DEADLINE_EXCEEDED', 503, 'retry_later'],
  ['IN_PROGRESS', 409, 'in_progress'],
];

describe('U6 record contract', () => {
  it('sends exactly 17 explicit normalized and stamped arguments', async () => {
    const request = body({ activateOn: undefined, nutritionPlan: undefined });
    const test = await execute({ request });
    expect(test.res.statusCode).toBe(200);
    const { args } = test.rpc(RPC.record)[0];
    expect(Object.keys(args)).toHaveLength(17);
    expect(args).toEqual({
      p_user_id: OWNER, p_attempt_id: ID, ...argsFor(request), p_planning_revision: PLAN_REVISION,
      p_expected_no_active_plan: true, p_expected_plan_id: null, p_expected_content_revision: null,
      p_expected_schedule_revision: null, p_client_digest: digestOf(request),
    });
  });

  it.each([
    ['ATTEMPT_CONFLICT', 409, 'ATTEMPT_CONFLICT'],
    ['ROUTE_DECISION_REQUIRED', 409, 'route_decision_required'],
    ['SUBSCRIPTION_REQUIRED', 402, 'subscription_required'],
    ['STALE_ENTITLEMENT', 409, 'entitlement_changed'],
  ])('B1 maps the allowed record refusal %s', async (code, status, wireCode) => {
    const test = await execute({ replies: { [RPC.record]: () => ok({ outcome: 'refused', code }) } });
    expectMapped(test, status, wireCode);
    expect(test.names()).toEqual([RPC.args, RPC.record]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it('B1 rejects OPERATION_REFUSED as a record reply', async () => {
    const test = await execute({ replies: {
      [RPC.record]: () => ok({ outcome: 'refused', code: 'OPERATION_REFUSED' }),
    } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args, RPC.record]);
  });

  it.each(['STALE_PROFILE', 'STALE_FINGERPRINT', 'STALE_ACTIVE_PLAN', null])
  ('keeps the stale diagnostic or drain out of the wire body (%s)', async (stale) => {
    const value = stale === null ? { outcome: 'drained' } : { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', stale };
    const test = await execute({ replies: { [RPC.record]: () => ok(value) } });
    expectMapped(test, 409, 'route_decision_required');
    expect(Object.keys(test.res.body).sort()).toEqual(['code', 'error', 'requestId']);
    expect(test.names()).toEqual([RPC.args, RPC.record]);
  });

  it.each([
    ['missing key', { outcome: 'recorded', repeated: false, deadlineAt: DEADLINE }],
    ['extra key', { ...recorded(), leak: true }], ['bad digest', { ...recorded(), requestDigest: 'bad' }],
    ['bad deadline', { ...recorded(), deadlineAt: '2026-02-30T12:00:00Z' }],
    ['stray stale diagnostic', { outcome: 'refused', code: 'STALE_PROFILE', stale: 'STALE_PROFILE' }],
    ['invalid stale diagnostic', { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', stale: 'unknown' }],
  ])('reports malformed record reply with %s once and stops', async (_name, value) => {
    const test = await execute({ replies: { [RPC.record]: () => ok(value) } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args, RPC.record]);
  });

  it('repeats exactly the losing record call', async () => {
    const test = await execute({ replies: {
      [RPC.record]: (_args, index) => index === 0 ? loss() : ok({ ...recorded(), repeated: true }),
    } });
    expect(test.res.statusCode).toBe(200);
    expect(test.rpc(RPC.record).map((call) => call.args)).toEqual([test.rpc(RPC.record)[0].args, test.rpc(RPC.record)[0].args]);
    expect(test.rpc(RPC.claim)).toHaveLength(1);
  });
});

describe('U7 claim protocol', () => {
  it.each([
    [{ outcome: 'in_progress' }, 'in_progress'],
    [{ outcome: 'drained' }, 'route_decision_required'],
    [{ outcome: 'refused', code: 'ATTEMPT_CONFLICT' }, 'ATTEMPT_CONFLICT'],
  ])('stops after claim outcome %j', async (value, code) => {
    const test = await execute({ replies: { [RPC.claim]: () => ok(value) } });
    expectMapped(test, 409, code);
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim]);
  });

  it.each([
    ['committed', null, saved(), 200, undefined],
    ['refused', 'OPERATION_REFUSED', terminal(), 409, 'plan_operation_not_allowed'],
    ['expired', 'DEADLINE_EXCEEDED', terminal('DEADLINE_EXCEEDED'), 503, 'retry_later'],
    ['in_progress_unknown', null, { outcome: 'in_progress' }, 409, 'in_progress'],
  ])('confirms terminal %s through status with no wrapper', async (state, code, value, status, wireCode) => {
    const test = await execute({ replay: true, replies: {
      [RPC.claim]: () => ok({ outcome: 'terminal', state, code }), [RPC.status]: () => ok(value),
    } });
    expect(test.res.statusCode).toBe(status);
    if (wireCode) expectMapped(test, status, wireCode);
    expect(test.names()).toEqual([RPC.args, RPC.claim, RPC.status]);
  });

  it('accepts the lapsed-lease retry on pass one and makes no further claim', async () => {
    const test = await execute({ replay: true, replies: {
      [RPC.args]: (_args, index, next) => index === 0 ? ok({ ...next().data, executionsUsed: 1 }) : next(),
      [RPC.claim]: (args) => ok(claimed(args, 2)), [RPC.save]: loss,
      [RPC.status]: () => ok({ outcome: 'admitted', route: 'current', deadlineAt: DEADLINE }),
    } });
    expectMapped(test, 503, 'retry_later');
    expect(test.names()).toEqual([RPC.args, RPC.claim, RPC.args, RPC.save, RPC.status]);
  });

  it.each([
    ['wrong token', { leaseToken: ACTIVE }], ['execution three', { execution: 3 }],
    ['lease after deadline', { leaseUntil: new Date(NOW + 10001).toISOString() }],
  ])('reports a claim with %s', async (_name, value) => {
    const test = await execute({ replies: { [RPC.claim]: (args) => ok({ ...claimed(args), ...value }) } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim]);
  });

  it.each([1, 2])('B4 rejects a first replay grant that repeats lookup execution %s', async (execution) => {
    const test = await execute({ replay: true, replies: {
      [RPC.args]: (_args, index, next) => index === 0 ? ok({ ...next().data, executionsUsed: execution }) : next(),
      [RPC.claim]: (args) => ok(claimed(args, execution)),
    } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args, RPC.claim]);
  });

  it.each([
    '2026-12-11T24:00:00Z',
    '2026-02-30T23:00:00.012345+05:30',
  ].flatMap((invalid) => [
    ['record deadline', invalid, { [RPC.record]: () => ok({ ...recorded(), deadlineAt: invalid }) },
      [RPC.args, RPC.record], 0],
    ['claim lease', invalid, { [RPC.claim]: (args) => ok({ ...claimed(args), leaseUntil: invalid }) },
      [RPC.args, RPC.record, RPC.claim], 0],
    ['admitted status deadline', invalid, {
      [RPC.save]: loss, [RPC.status]: () => ok({ outcome: 'admitted', route: 'current', deadlineAt: invalid }),
    }, [RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save, RPC.status], 1],
  ]))('B4 rejects %s with invalid timestamp %s', async (_field, _value, replies, calls, writes) => {
    const test = await execute({ replies });
    expectMalformed(test, writes);
    expect(test.names()).toEqual(calls);
  });

  it.each(['1', '123456'])('B4 accepts offset deadlines and leases with fractional digits %s', async (fraction) => {
    const offset = (milliseconds) => new Date(milliseconds + 330 * 60000).toISOString().slice(0, 19)
      + '.' + fraction + '+05:30';
    const deadlineAt = offset(NOW + 20000);
    const leaseUntil = offset(NOW + 9000);
    const test = await execute({ replies: {
      [RPC.record]: () => ok({ ...recorded(), deadlineAt }),
      [RPC.claim]: (args, index) => ok({ ...claimed(args, index + 1), leaseUntil }),
      [RPC.save]: (_args, index, next) => index === 0 ? loss() : next(),
      [RPC.status]: (_args, index, next) => index === 0 ? ok({ outcome: 'admitted', route: 'current', deadlineAt }) : next(),
    } });
    expect(test.res.statusCode).toBe(200);
    expect(test.rpc(RPC.save)).toHaveLength(2);
    expect(test.rpc(RPC.status)).toHaveLength(2);
  });

  it('rejects execution one on the second pass', async () => {
    const test = await execute({ replies: {
      [RPC.claim]: (args) => ok(claimed(args, 1)), [RPC.save]: loss,
      [RPC.status]: () => ok({ outcome: 'admitted', route: 'current', deadlineAt: DEADLINE }),
    } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.claim)).toHaveLength(2);
  });

  it.each([
    ['different code', terminal('STALE_PROFILE')], ['different state', terminal('DEADLINE_EXCEEDED')],
    ['missing status', { outcome: 'none' }], ['wrong view', { outcome: 'route_current' }],
  ])('rejects terminal status with %s', async (_name, state) => {
    const test = await execute({ replay: true, replies: {
      [RPC.claim]: () => ok({ outcome: 'terminal', state: 'refused', code: 'OPERATION_REFUSED' }),
      [RPC.status]: () => ok(state),
    } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args, RPC.claim, RPC.status]);
  });
});

const SUBSTITUTIONS = [
  ['coach', 'p_workout_coach_id', 'kane'], ['plan type', 'p_workout_plan_type', 'monthly'],
  ['week start', 'p_workout_week_start', '2027-01-01'], ['week number', 'p_workout_week_number', 2],
  ['activate on', 'p_workout_activate_on', TODAY], ['safety fingerprint', 'p_expected_safety_fingerprint', PLAN_REVISION],
  ['operation', 'p_operation', 'feedback_adjustment'], ['nutrition value', 'p_nutrition_plan_data', { calories: 2201 }],
  ['nutrition null', 'p_nutrition_plan_data', null],
  ['plan day', 'p_workout_plan_data', (plan) => ({ ...plan, days: [{ ...plan.days[0], focus: 'Other' }, ...plan.days.slice(1)] })],
  ['plan coach', 'p_workout_plan_data', (plan) => ({ ...plan, coachId: 'kane' })],
];
function substitute(data, key, value) {
  data.args[key] = typeof value === 'function' ? value(data.args[key]) : value;
  return ok(data);
}

describe('U8 fresh stored argument binding', () => {
  it.each([
    ['M21', 'execution count', { executionsUsed: 2 }],
    ['M22', 'request digest', { requestDigest: 'e'.repeat(64) }],
    ['M23', 'client digest', { clientDigest: 'f'.repeat(64) }],
  ])('%s rejects a mismatched fetched %s before the wrapper', async (_id, _field, change) => {
    const test = await execute({ replies: {
      [RPC.args]: (_args, index, next) => {
        const result = next();
        return index === 1 ? ok({ ...result.data, ...change }) : result;
      },
    } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim, RPC.args]);
  });

  it.each([...SUBSTITUTIONS, ['stamped gender', 'p_workout_plan_data', (plan) => ({ ...plan, gender: 'male' })]])
  ('rejects substituted %s under the same digests', async (_name, key, value) => {
    const test = await execute({ replies: { [RPC.args]: (_args, index, next) => {
      const result = next();
      return index === 0 ? result : substitute(result.data, key, value);
    } } });
    expectMalformed(test);
  });
});

describe('U9 replay stored argument binding', () => {
  it('M06 rejects a lookup with a substituted week number before claiming', async () => {
    const test = await execute({ replay: true, replies: {
      [RPC.args]: (_args, index, next) => {
        const result = next();
        return index === 0 ? substitute(result.data, 'p_workout_week_number', 2) : result;
      },
    } });
    expectMalformed(test);
    expect(test.names()).toEqual([RPC.args]);
  });

  it.each([
    ['lookup', 0, [RPC.args]],
    ['execution fetch', 1, [RPC.args, RPC.claim, RPC.args]],
  ])('M20 rejects a changed workout day at the %s before the wrapper', async (_stage, targetIndex, log) => {
    const test = await execute({ replay: true, replies: {
      [RPC.args]: (_args, index, next) => {
        const result = next();
        if (index === targetIndex) result.data.args.p_workout_plan_data.days[0].focus = 'Other';
        return result;
      },
    } });
    expectMalformed(test);
    expect(test.names()).toEqual(log);
  });

  it.each(SUBSTITUTIONS)('rejects substituted body-bound %s', async (_name, key, value) => {
    const test = await execute({ replay: true, replies: { [RPC.args]: (_args, index, next) => {
      const result = next();
      return index === 0 ? result : substitute(result.data, key, value);
    } } });
    expectMalformed(test);
  });

  it.each([['gender', 'unknown'], ['sessionDuration', 31]])('rejects stamped %s outside its domain', async (field, value) => {
    const test = await execute({ replay: true, replies: { [RPC.args]: (_args, _index, next) => {
      const result = next();
      return substitute(result.data, 'p_workout_plan_data', (plan) => ({ ...plan, [field]: value }));
    } } });
    expectMalformed(test);
  });

  it('matches cleaned body values and forwards the stored nine byte-for-byte', async () => {
    const request = body({ workoutPlan: { days: days({ name: ' Squat ', futureField: 'dropped' }) } });
    const stored = argsFor(body(), { gender: 'male', session_duration: null });
    const test = await execute({ request, replay: true, stored });
    expect(test.res.statusCode).toBe(200);
    const { p_user_id, p_client_attempt_id, p_route_decision_id, ...forwarded } = test.rpc(RPC.save)[0].args;
    expect([p_user_id, p_client_attempt_id, p_route_decision_id]).toEqual([OWNER, ID, ID]);
    expect(JSON.stringify(forwarded)).toBe(JSON.stringify(stored));
  });
});

describe('U10 exact wrapper signature', () => {
  it('forwards the stored nine plus precisely three IDs and explicit nulls', async () => {
    const request = body({ activateOn: null, nutritionPlan: null });
    const test = await execute({ request });
    expect(test.res.statusCode).toBe(200);
    const wrapper = test.rpc(RPC.save)[0];
    expect(Object.keys(wrapper.args)).toHaveLength(12);
    expect(wrapper.args).toEqual({ p_user_id: OWNER, p_client_attempt_id: ID, p_route_decision_id: ID, ...argsFor(request) });
    expect(wrapper.signal).toBeInstanceOf(AbortSignal);
    expect(test.rpc(RPC.status)[0].args).toEqual(IDENTITY);
  });
});

describe('U11 wrapper result and receipt integrity', () => {
  it.each(OUTCOMES)('maps wrapper row %s', async (code, status, wireCode) => {
    const test = await execute({ replies: { [RPC.save]: () => ok([refused(code)]) } });
    expectMapped(test, status, wireCode);
    expect(test.rpc(RPC.status)).toHaveLength(0);
    if (status === 503) expect(test.res.headers['Retry-After']).toBe('30');
  });

  it('returns the exact cooldown detail only on its delivered refusal', async () => {
    const test = await execute({ replies: { [RPC.save]: () => ok([refused('OPERATION_REFUSED', DETAIL)]) } });
    expectMapped(test, 409, 'plan_adjustment_cooldown');
    expect(test.res.body.nextAvailableAt).toBe(DETAIL);
  });

  it.each([
    ['invalid cooldown timestamp', refused('OPERATION_REFUSED', '2027-02-30T03:04:05Z')],
    ['detail on another code', refused('STALE_ACTIVE_PLAN', DETAIL)],
    ['unknown code', refused('ADMISSION_UNAVAILABLE')],
    ['success with a code', { ...successful(), outcome_code: 'STALE_PROFILE' }],
    ['missing row key', { workout_plan_id: WORKOUT, nutrition_plan_id: NUTRITION, replayed: false, outcome_code: null }],
  ])('fails closed for a row with %s', async (_name, row) => {
    const test = await execute({ replies: { [RPC.save]: () => ok([row]) } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.status)).toHaveLength(0);
  });

  it('returns only the legacy success fields after confirming the receipt', async () => {
    const test = await execute();
    expect(test.res.statusCode).toBe(200);
    expect(test.res.body).toEqual({ workoutPlanId: WORKOUT, nutritionPlanId: NUTRITION, replayed: false });
  });

  it.each([
    ['attemptId', ACTIVE], ['workoutPlanId', ACTIVE], ['nutritionPlanId', ACTIVE],
    ['contentRevision', DIGEST], ['scheduleRevision', 1],
  ])('rejects a confirming receipt with changed %s', async (field, value) => {
    const test = await execute({ replies: { [RPC.status]: () => {
      const confirmation = saved();
      confirmation.receipt[field] = value;
      return ok(confirmation);
    } } });
    expectMalformed(test, 1);
  });

  it('rejects a workout row with a nutrition id when stored nutrition is null', async () => {
    const test = await execute({ request: body({ nutritionPlan: null }), replies: {
      [RPC.save]: () => ok([successful()]),
    } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.status)).toHaveLength(0);
  });
});

const ERRORS = [
  ['45417', 'engine_a_control_missing', 503, 'retry_later'],
  ['45417', 'plan_route_decision_required', 409, 'route_decision_required'],
  ['45417', 'engine_a_finalize_attempt: no such attempt', 500, 'internal_error'],
  ['45417', 'engine_a_m6: admit disposition without attempt', 500, 'internal_error'],
  ['45417', 'unknown detail', 500, 'internal_error'],
  ['22023', 'engine_a_control_missing', 500, 'internal_error'],
  ['45404', 'plan_owner_not_found', 401, '45404'],
];

describe('U12 SQL and transport error classification', () => {
  it.each([
    [RPC.record, [RPC.args, RPC.record], 0],
    [RPC.save, [RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save], 1],
  ])('B1 fails closed on HTTP 200 invalid JSON returned through the installed SDK at %s', async (rpc, calls, writes) => {
    const fetch = vi.fn(async () => new Response('{"incomplete":', { status: 200 }));
    const sdk = createClient('http://127.0.0.1:1', 'local-test-service-key', {
      auth: { autoRefreshToken: false, persistSession: false }, global: { fetch },
    });
    const test = await execute({ replies: {
      [rpc]: (args, _index, _next, signal) => sdk.rpc(rpc, args).abortSignal(signal),
    } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expectMalformed(test, writes);
    expect(test.names()).toEqual(calls);
  });

  it.each([
    { status: 0 }, { status: 503 }, { success: false },
  ].flatMap((metadata) => [
    [RPC.args, metadata, [RPC.args], 0],
    [RPC.record, metadata, [RPC.args, RPC.record], 0],
    [RPC.claim, metadata, [RPC.args, RPC.record, RPC.claim], 0],
    [RPC.save, metadata, [RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save], 1],
    [RPC.status, metadata, [RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save, RPC.status], 1],
  ]))('B1 rejects contradictory success metadata at %s (%j)', async (rpc, metadata, calls, writes) => {
    const test = await execute({ replies: { [rpc]: (_args, _index, next) => ({ ...next(), ...metadata }) } });
    expectMalformed(test, writes);
    expect(test.names()).toEqual(calls);
  });

  it('B1 rejects a SQL error reported as successful', async () => {
    const test = await execute({ replies: {
      [RPC.save]: () => ({ ...sqlError('45417', 'engine_a_control_missing'), success: true, status: 200 }),
    } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.status)).toHaveLength(0);
  });

  it('B1 rejects a network-loss envelope that claims success', async () => {
    const test = await execute({ replies: { [RPC.save]: () => ({ ...loss(), success: true }) } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.status)).toHaveLength(0);
  });

  it.each(['abort', 'governed timeout'])('B1 recovers the committed wrapper receipt after %s', async (kind) => {
    vi.useFakeTimers();
    const test = harness({ replies: {
      [RPC.save]: () => {
        if (kind === 'abort') throw new DOMException('Aborted', 'AbortError');
        return new Promise(() => {});
      },
    } });
    const pending = test.run();
    await vi.advanceTimersByTimeAsync(8000);
    await pending;
    expect(test.res.statusCode).toBe(200);
    expect(test.res.body.replayed).toBe(true);
    expect(test.names().slice(-2)).toEqual([RPC.save, RPC.status]);
  });

  it.each([
    [RPC.claim, 0, [RPC.args, RPC.record, RPC.claim], 0],
    [RPC.args, 1, [RPC.args, RPC.record, RPC.claim, RPC.args], 0],
    [RPC.status, 0, [RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save, RPC.status], 1],
  ])('M34 treats missing control from %s as an internal error', async (rpc, targetIndex, log, writes) => {
    const test = await execute({ replies: {
      [rpc]: (_args, index, next) => index === targetIndex
        ? sqlError('45417', 'engine_a_control_missing')
        : next(),
    } });
    expectMalformed(test, writes);
    expect(test.names()).toEqual(log);
  });

  it.each([
    ['extra key', (error) => ({ ...error, extra: true })],
    ['missing hint', ({ hint: _hint, ...error }) => error],
    ['non-empty code', (error) => ({ ...error, code: 'XX000' })],
  ])('M37 rejects a status-zero error with %s without polling status', async (_case, change) => {
    const result = loss();
    const test = await execute({ replies: {
      [RPC.save]: () => ({ ...result, error: change(result.error) }),
    } });
    expectMalformed(test, 1);
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save]);
  });

  it('M38 rejects simultaneous non-null data and a SQL error without polling status', async () => {
    const test = await execute({ replies: {
      [RPC.save]: () => ({ ...sqlError('45417', 'engine_a_control_missing'), data: [successful()] }),
    } });
    expectMalformed(test, 1);
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save]);
  });

  it.each([RPC.record, RPC.save].flatMap((rpc) => ERRORS.map((values) => [rpc, ...values])))
  ('at %s maps %s / %s on the exact pair', async (rpc, code, message, status, wireCode) => {
    const test = await execute({ replies: { [rpc]: () => sqlError(code, message) } });
    expectMapped(test, status, wireCode);
    expect(JSON.stringify(test.res.body)).not.toContain(message);
    expect(reportError).toHaveBeenCalledTimes(status === 500 ? 1 : 0);
    expect(test.rpc(RPC.status)).toHaveLength(0);
    if (status === 503) expect(test.res.headers['Retry-After']).toBe('30');
  });

  it.each([{ message: 'TypeError: fetch failed' }, false, { code: '', message: 'unrecognized', details: '', hint: '' }])
  ('fails closed for a non-loss error field %j', async (error) => {
    const test = await execute({ replies: { [RPC.save]: () => ({ data: null, error, status: 0 }) } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.status)).toHaveLength(0);
  });

  it('recovers a real SDK network failure envelope via governed status', async () => {
    const test = await execute({ replies: { [RPC.save]: loss } });
    expect(test.res.body).toEqual({ workoutPlanId: WORKOUT, nutritionPlanId: NUTRITION, replayed: true });
    expect(test.names().slice(-2)).toEqual([RPC.save, RPC.status]);
  });
});

describe('U13 governed lost-wrapper recovery', () => {
  it('M33 keeps one claim and wrapper call when recovered admission is past its deadline', async () => {
    let time = NOW;
    const test = await execute({ clock: () => time, replies: {
      [RPC.save]: loss,
      [RPC.status]: () => {
        time = Date.parse(DEADLINE) + 1;
        return ok({ outcome: 'admitted', route: 'current', deadlineAt: DEADLINE });
      },
    } });
    expectMapped(test, 409, 'in_progress');
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save, RPC.status]);
  });

  it.each([
    ['missing nutrition ID', { calories: 2200 }, null],
    ['unexpected nutrition ID', null, NUTRITION],
  ])('M42 rejects a recovered saved receipt with %s', async (_case, nutritionPlan, nutritionPlanId) => {
    const test = await execute({ request: body({ nutritionPlan }), replies: {
      [RPC.save]: loss,
      [RPC.status]: () => ok(saved(nutritionPlanId)),
    } });
    expectMalformed(test, 1);
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save, RPC.status]);
  });

  it('recovers a committed receipt and reports replayed true', async () => {
    const test = await execute({ replies: { [RPC.save]: loss } });
    expect(test.res.statusCode).toBe(200);
    expect(test.res.body.replayed).toBe(true);
    expect(test.rpc(RPC.claim)).toHaveLength(1);
  });

  it.each([false, true])('reuses one token and identical stored args for the only retry (second loss %s)', async (twice) => {
    const test = await execute({ replies: {
      [RPC.save]: (_args, index, next) => index === 0 || twice ? loss() : next(),
      [RPC.status]: (_args, index, next) => index === 0 || twice
        ? ok({ outcome: 'admitted', route: 'current', deadlineAt: DEADLINE }) : next(),
    } });
    expect(test.res.statusCode).toBe(twice ? 503 : 200);
    expect(test.rpc(RPC.claim)).toHaveLength(2);
    expect(test.rpc(RPC.claim)[0].args).toEqual(test.rpc(RPC.claim)[1].args);
    expect(test.rpc(RPC.claim)[0].args.p_lease_token)
      .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(test.rpc(RPC.save)).toHaveLength(2);
    expect(test.rpc(RPC.save)[0].args).toEqual(test.rpc(RPC.save)[1].args);
  });

  it.each(['args', 'argsSha256'])('stops before the retry writer if stored %s changes', async (field) => {
    const test = await execute({ replies: {
      [RPC.save]: loss,
      [RPC.status]: () => ok({ outcome: 'admitted', route: 'current', deadlineAt: DEADLINE }),
      [RPC.args]: (_args, index, next) => {
        const result = next();
        if (index === 2) {
          if (field === 'args') result.data.args.p_workout_week_number += 1;
          else result.data.argsSha256 = 'f'.repeat(64);
        }
        return result;
      },
    } });
    expectMalformed(test, 1);
    expect(test.rpc(RPC.claim)).toHaveLength(2);
  });

  it('returns the code-only cooldown refusal and performs no further claims or writes', async () => {
    const test = await execute({ replies: {
      [RPC.save]: loss, [RPC.status]: () => ok(terminal()),
    } });
    expectMapped(test, 409, 'plan_operation_not_allowed');
    expect(test.res.body).not.toHaveProperty('nextAvailableAt');
    expect(test.names()).toEqual([RPC.args, RPC.record, RPC.claim, RPC.args, RPC.save, RPC.status]);
  });
});

describe('U14 no legacy attempt reconciliation', () => {
  it.each(['fresh', 'replay', 'refused', 'lost', 'malformed'])('runs %s with only allowed table reads', async (branch) => {
    const replies = {
      refused: { [RPC.save]: () => ok([refused('STALE_PROFILE')]) },
      lost: { [RPC.save]: loss },
      malformed: { [RPC.save]: () => ok([]) },
    };
    const test = await execute({ replay: branch === 'replay', replies: replies[branch] });
    expect(test.tables()).toEqual(branch === 'replay' ? ['user_entitlements'] : ['user_entitlements', 'profiles']);
    expect(test.rpc(RPC.save)[0].args.p_route_decision_id).toBe(ID);
  });
});

describe('U15 handler deadline and required reporting', () => {
  it.each([[0, 2500], [24900, 100]])('B2 aborts a stalled profile read after %s ms elapsed plus %s ms of query time', async (elapsed, duration) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const readProfile = vi.fn(() => new Promise(() => {}));
    const test = harness({ clock: Date.now, readProfile, replies: {
      [RPC.args]: (_args, _index, next) => {
        vi.setSystemTime(NOW + elapsed);
        return next();
      },
    } });
    const pending = test.run();
    await vi.advanceTimersByTimeAsync(0);
    const [signal] = readProfile.mock.calls[0];
    await vi.advanceTimersByTimeAsync(duration - 1);
    expect(signal.aborted).toBe(false);
    expect(test.res.statusCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(signal.aborted).toBe(true);
    expect(Date.now() - NOW).toBe(elapsed + duration);
    expect(test.res.statusCode).toBe(500);
    expect(test.res.body).toEqual({ error: 'Could not read profile', requestId: REQUEST });
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(test.names()).toEqual([RPC.args]);
    expect(test.tables()).toEqual(['user_entitlements', 'profiles']);
  });

  it.each([
    ['workout structure', { request: body({ workoutPlan: { days: [...days()].reverse() } }) }, []],
    ['profile training count', { profile: { days_per_week: 5 } }, [RPC.args]],
  ])('B2 responds to decision %s while warning telemetry is pending', async (_field, options, calls) => {
    vi.useFakeTimers();
    let complete;
    vi.mocked(reportMessage).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const test = harness(options);
    const pending = test.run();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(test.res.statusCode).toBe(422);
      expect(test.res.body).toMatchObject({ requestId: REQUEST, code: 'plan_structure_invalid' });
      expect(test.names()).toEqual(calls);
      expect(reportMessage).toHaveBeenCalledTimes(1);
    } finally {
      complete?.();
      await pending;
    }
  });

  it('B2 retains the legacy wait for structure warning telemetry', async () => {
    vi.useFakeTimers();
    let complete;
    vi.mocked(reportMessage).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const test = harness({ request: legacyBody({ workoutPlan: { days: [...days()].reverse() } }) });
    const pending = test.run();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(reportMessage).toHaveBeenCalledTimes(1);
      expect(test.res.statusCode).toBeNull();
    } finally {
      complete?.();
      await pending;
    }
    expect(test.res.statusCode).toBe(422);
  });

  it('B2 charges minimum-version time against the deployed handler budget', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const minVersion = vi.spyOn(appVersion, 'enforceMinimumVersion').mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 24900));
      return false;
    });
    vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:1');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'local-test-service-key');
    const calls = [];
    let lookupSignal;
    vi.stubGlobal('fetch', async (url, { signal } = {}) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/auth/v1/user') return Response.json({ id: OWNER });
      if (path === '/rest/v1/user_entitlements') {
        return Response.json({ active: true, access_expires_at: null, last_synced_at: new Date(NOW).toISOString() });
      }
      if (path === '/rest/v1/rpc/' + RPC.args) {
        lookupSignal = signal;
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      throw new Error('Unexpected local fetch ' + path);
    });
    const res = response();
    const pending = replacePlans({ method: 'POST', headers: { authorization: 'Bearer fixture-token' }, body: body() }, res);
    try {
      await vi.advanceTimersByTimeAsync(24999);
      expect(res.statusCode).toBeNull();
      expect(lookupSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(res.statusCode).toBe(503);
      expect(res.body).toMatchObject({ requestId: expect.any(String), code: 'retry_later' });
      expect(res.headers['Retry-After']).toBe('30');
      expect(lookupSignal.aborted).toBe(true);
      expect(calls).toEqual(['/auth/v1/user', '/rest/v1/user_entitlements', '/rest/v1/rpc/' + RPC.args]);
    } finally {
      minVersion.mockRestore();
      await vi.runOnlyPendingTimersAsync();
      await pending;
    }
  });

  it('M40 aborts the lookup after 100 ms when that is the remaining budget minus reserve', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const clock = vi.fn(() => Date.now() + 24900).mockReturnValueOnce(NOW);
    const test = harness({ clock, replies: {
      [RPC.args]: () => new Promise(() => {}),
    } });
    const pending = test.run();
    await vi.advanceTimersByTimeAsync(0);
    const [lookup] = test.rpc(RPC.args);
    const abortTimes = [];
    lookup.signal.addEventListener('abort', () => abortTimes.push(Date.now() - NOW), { once: true });

    await vi.advanceTimersByTimeAsync(99);
    expect(lookup.signal.aborted).toBe(false);
    expect(test.res.statusCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(lookup.signal.aborted).toBe(true);
    expect(abortTimes).toEqual([100]);
    await pending;
    expectMapped(test, 503, 'retry_later');
    expect(test.names()).toEqual([RPC.args]);
  });

  it('skips a wrapper when its timeout and the status reserve no longer fit', async () => {
    let time = NOW;
    const test = await execute({ clock: () => time, replies: {
      [RPC.args]: (_args, index, next) => {
        if (index === 1) time += 14001;
        return next();
      },
    } });
    expectMapped(test, 503, 'retry_later');
    expect(test.res.headers['Retry-After']).toBe('30');
    expect(test.rpc(RPC.claim)).toHaveLength(1);
    expect(test.rpc(RPC.save)).toHaveLength(0);
  });

  it('bounds a slow required report to the 28.5 second response deadline', async () => {
    vi.useFakeTimers();
    let time = NOW;
    vi.mocked(reportError).mockImplementationOnce(() => new Promise(() => {}));
    const test = harness({ clock: () => time, replies: {
      [RPC.record]: () => {
        time += 28400;
        return ok({ outcome: 'recorded' });
      },
    } });
    const pending = test.run();
    await vi.advanceTimersByTimeAsync(99);
    expect(test.res.statusCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expectMapped(test, 500, 'internal_error');
    expect(reportError).toHaveBeenCalledTimes(1);
  });
});

// The wire order below is pinned independently of the handler's object builders.
function legacyRpcSnapshot(profile = BASE_PROFILE, exercise = { name: 'Squat' }) {
  return JSON.stringify({
    p_user_id: OWNER, p_client_attempt_id: ID, p_workout_coach_id: 'aria', p_workout_plan_type: 'weekly',
    p_workout_week_start: TODAY, p_workout_week_number: 1, p_workout_activate_on: null,
    p_workout_plan_data: { coachId: 'aria', days: days(exercise), gender: profile.gender,
      ...(profile.session_duration == null ? {} : { sessionDuration: profile.session_duration }) },
    p_nutrition_plan_data: null, p_expected_safety_fingerprint: FINGERPRINT, p_operation: 'initial_setup',
  });
}

const LEGACY_SUCCESS = JSON.stringify({ workoutPlanId: WORKOUT, nutritionPlanId: null, replayed: false });

describe('U16 legacy wire snapshot', () => {
  it.each([
    ['ordinary save', legacyBody(), {}, 200, LEGACY_SUCCESS, legacyRpcSnapshot()],
    ['versioned save', legacyBody({ planSchemaVersion: 1 }), {}, 200, LEGACY_SUCCESS, legacyRpcSnapshot()],
    ['no stamped duration', legacyBody(), { session_duration: null }, 200, LEGACY_SUCCESS,
      legacyRpcSnapshot({ ...BASE_PROFILE, session_duration: null })],
    ['stored gender', legacyBody(), { gender: 'male' }, 200, LEGACY_SUCCESS, legacyRpcSnapshot({ ...BASE_PROFILE, gender: 'male' })],
    ['valid exercise id', legacyBody({ workoutPlan: { days: days({ name: 'Squat', exerciseId: 'fx_1' }) } }), {},
      200, LEGACY_SUCCESS, legacyRpcSnapshot(BASE_PROFILE, { name: 'Squat', exerciseId: 'fx_1' })],
    ['unknown top-level field', legacyBody({ expectedActivePlanId: null }), {}, 400,
      '{"error":"Unknown field","field":"expectedActivePlanId","requestId":"current-fixture"}', null],
    ['unknown operation', legacyBody({ operation: 'setup_change' }), {}, 400,
      '{"error":"Must be one of: initial_setup, feedback_adjustment, safety_regeneration","field":"operation","code":"invalid_operation","requestId":"current-fixture"}', null],
    ['invalid fingerprint', legacyBody({ expectedSafetyFingerprint: 'bad' }), {}, 400,
      '{"error":"Must match ^v1:[0-9a-f]{64}$","field":"expectedSafetyFingerprint","code":"invalid_safety_fingerprint","requestId":"current-fixture"}', null],
    ['underage', legacyBody(), { age: 17 }, 422,
      '{"error":"Profile validation failed","code":"age_ineligible","requestId":"current-fixture","fields":{"age":"underage"}}', null],
    ['missing gender', legacyBody(), { gender: null }, 422,
      '{"error":"Profile gender is not set; complete your profile before generating a plan","requestId":"current-fixture"}', null],
  ])('matches the pinned status, bytes, headers and RPC arguments for %s', async (_name, request, profile, status, wire, args) => {
    const test = await execute({ request, profile });
    expect(test.res.statusCode).toBe(status);
    expect(JSON.stringify(test.res.body)).toBe(wire);
    expect(JSON.stringify(test.res.headers)).toBe('{"X-RateLimit-Limit":"5","X-RateLimit-Remaining":"4"}');
    expect(test.rpc().map((call) => [call.rpc, JSON.stringify(call.args)])).toEqual(args ? [[RPC.save, args]] : []);
  });
});
