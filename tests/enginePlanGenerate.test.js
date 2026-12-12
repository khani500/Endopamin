import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createClient } from '@supabase/supabase-js';
import { expect, test, vi } from 'vitest';
import {
  createHandler, RESPONSE_BUDGET_MS, RESPONSE_RESERVE_MS, REQUIRED_REPORT_MAX_MS, REQUIRED_REPORT_DEADLINE_MS,
} from '../api/engine-plan.js';
import { normalizeEngineProfile } from '../api/_engineProfile.js';
import { createArtifactServingV1 } from '../core/lib/plan/artifactServingV1.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ATTEMPT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PLAN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NUTRITION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RELEASE = 'ea-20261206-1';
const DEPLOYMENT = 'dpl_Test123';
const MANIFEST = 'a'.repeat(64);
const REVISION = 'b'.repeat(64);
const PLANNING = 'v1:' + 'c'.repeat(64);
const FINGERPRINT = 'v1:' + 'd'.repeat(64);
const ARGS_SHA = 'e'.repeat(64);
const NOW = '2026-12-14T00:00:00.000Z';
const DEADLINE = '2026-12-14T00:00:10.000Z';
const LEASE = '2026-12-14T00:00:09.000Z';
const AUTHORIZATION = '2026-12-14T00:15:00.000Z';
const COOLDOWN = '2026-12-17T18:09:02.123Z';
const ARTIFACT_ID = 'bodyweight/advanced/endurance/5/60/extras=none';
const PULLUP_ID = 'bodyweight/advanced/endurance/5/60/extras=pullup_bar';
const releaseUrl = new URL('../release/engine_a/' + RELEASE + '/', import.meta.url);
const MIN_CONFIG = {
  enforce: true, rejectMissing: true, ios: { version: '2.0.0', build: 100 }, android: { versionCode: 101 },
};
const HEADERS = {
  authorization: 'Bearer owner-token', 'content-type': 'application/json',
  'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.0.0', 'x-endopamin-build': '100',
};
const RPC = {
  status: 'engine_a_attempt_status', snapshot: 'engine_a_snapshot', resolve: 'engine_a_resolve',
  claim: 'engine_a_claim_execution', args: 'engine_a_attempt_args_get', save: 'engine_a_save_plan',
  usability: 'engine_a_plan_usability',
};
const UNAVAILABLE = { outcome: 'admission_unavailable', code: 'ADMISSION_UNAVAILABLE' };
const PREFIX = ['ip', 'auth', 'user', 'entitlement', RPC.status];
const FRESH = [...PREFIX, RPC.snapshot, 'reader', 'adapter', 'composer', 'artifact', RPC.resolve];
const ADMITTED = [...FRESH, RPC.claim, RPC.args];
const RESUMED = [...PREFIX, RPC.claim, RPC.args];
const ENTITLEMENT = { active: true, access_expires_at: null, last_synced_at: NOW };
const BASE_BODY = {
  action: 'generate', attemptId: ATTEMPT, operation: 'initial_setup',
  expectedSafetyFingerprint: FINGERPRINT, expectedActivePlanId: null,
  expectedActiveRevision: null, nutritionPlan: { macros: [1.5, { a: 1, b: 0 }] },
};
const PROFILE = {
  id: OWNER, safety_fingerprint: FINGERPRINT, age: 30, gender: 'male', goal: 'endurance',
  experience: 'advanced', location: 'home', days_per_week: 5, session_duration: 60,
  equipment: 'bodyweight', equipment_extras: [], injuries: 'none', health_conditions: '["none"]',
  priority_muscle: null,
};
const ACTIVE = {
  id: PLAN_ID, source: 'engine_a', contentRevision: REVISION, scheduleRevision: 7, weekNumber: 5, usable: false,
};
const CURRENT = { ...ACTIVE, source: 'current', contentRevision: null, scheduleRevision: null, usable: true };
const BASE_SNAPSHOT = {
  outcome: 'snapshot', row: PROFILE, planningRevision: PLANNING, coachPersona: ' rex ',
  class: 1, classifiedOperation: 'initial_setup', changedFields: [], activePlan: null,
};
const PLAN = { contentRevision: REVISION, days: [] };
const ok = (data) => ({ data, error: null });
const sqlError = (code, message) => ({ data: null, error: { code, message } });
const admitted = { outcome: 'admitted', route: 'engine_a', deadlineAt: DEADLINE };
const freshAdmission = { outcome: 'admit', attemptId: ATTEMPT, deadlineAt: DEADLINE, durable: true };
const receipt = {
  attemptId: ATTEMPT, workoutPlanId: PLAN_ID, nutritionPlanId: NUTRITION_ID,
  contentRevision: REVISION, scheduleRevision: 1,
};
const savedStatus = { outcome: 'saved', route: 'engine_a', receipt, replayed: true };
const savedRow = { outcome: 'saved', code: null, detail: null, receipt, replayed: false };
const refusedRow = (code, detail = null) => ({ outcome: 'refused', code, detail, receipt: null, replayed: false });
const unsupported = {
  outcome: 'unsupported', code: 'OPERATION_NOT_SUPPORTED', durable: true, keptPlan: false, nextStep: 'try_later',
};
const authFields = {
  outcome: 'route_current', reason: 'off', continuationAttemptId: ATTEMPT,
  authorizationExpiresAt: AUTHORIZATION, continuation: null, changedFields: null,
};
const storedArgs = (operation = BASE_BODY.operation, nutrition = BASE_BODY.nutritionPlan) => ({
  p_operation: operation, p_coach_id: 'kane', p_plan_type: 'weekly', p_week_start: '2026-12-14',
  p_week_number: 1, p_activate_on: null, p_plan_data: PLAN, p_nutrition_plan_data: nutrition,
});
const integrity = (code, reason, durable = false) => ({
  outcome: 'refused', code, reason, durable, sinkSqlstate: durable ? null : '23514',
  keptPlan: false, nextStep: code === 'VALIDATOR_REFUSED' ? 'contact_support' : 'try_later',
});

function harness({
  responses = {}, entitlement = ENTITLEMENT, entitlementRead, deploymentId = DEPLOYMENT, clock = NOW,
  useRealComposer = false, compose, adapt = normalizeEngineProfile, releaseChanges = {}, loadFailure,
  ipLimit = { state: 'allowed' }, userLimit = { state: 'allowed' }, insertError, insertResponse, timeoutOverrides,
} = {}) {
  const calls = [];
  const signals = [];
  const counts = {};
  let requestDigest;
  let executionsUsed;
  const report = vi.fn();
  const evidence = vi.fn();
  const decisionInsert = vi.fn(() => ({
    abortSignal(signal) {
      expect(signal).toBeInstanceOf(AbortSignal);
      if (insertResponse) return insertResponse(signal);
      return { error: insertError ?? null };
    },
  }));
  const defaults = {
    [RPC.status]: (_args, call) => call === 1 ? { outcome: 'none' } : savedStatus,
    [RPC.snapshot]: () => BASE_SNAPSHOT,
    [RPC.resolve]: () => freshAdmission,
    [RPC.claim]: (args, call) => ({ outcome: 'claimed', leaseToken: args.p_lease_token, execution: call, leaseUntil: LEASE }),
    [RPC.args]: () => ({
      outcome: 'found', args: storedArgs(), argsSha256: ARGS_SHA,
      requestDigest, clientDigest: null, executionsUsed,
    }),
    [RPC.save]: () => [savedRow],
    [RPC.usability]: () => ({ outcome: 'usability', kind: 'engine_a', usable: false }),
  };
  const rpc = vi.fn((name, args) => ({
    abortSignal(signal) {
      calls.push(name);
      signals.push([name, signal]);
      counts[name] = (counts[name] ?? 0) + 1;
      if (name === RPC.status) requestDigest = args.p_digest;
      const override = responses[name];
      if (override) {
        const response = override(args, counts[name], defaults[name], signal);
        if (name === RPC.claim) executionsUsed = response?.data?.execution;
        return response;
      }
      const result = defaults[name](args, counts[name]);
      if (name === RPC.claim) executionsUsed = result.execution;
      return ok(result);
    },
  }));
  const from = vi.fn((table) => {
    if (table === 'engine_a_decisions') return { insert: decisionInsert };
    expect(table).toBe('user_entitlements');
    calls.push('entitlement');
    return {
      select(columns) {
        expect(columns).toBe('active, access_expires_at, last_synced_at');
        return { eq: (_key, _id) => ({ maybeSingle: entitlementRead ?? (() => ok(entitlement)) }) };
      },
    };
  });
  const load = vi.fn(async () => {
    calls.push('reader');
    if (loadFailure) throw loadFailure;
    const entries = useRealComposer ? JSON.parse(readFileSync(new URL('INDEX.json', releaseUrl), 'utf8')).entries : {};
    return {
      releaseId: RELEASE, manifestSha256: MANIFEST, verifiedIndex: new Map(Object.entries(entries)),
      async readArtifact(entry) {
        calls.push('artifact');
        return useRealComposer ? readFileSync(new URL(entry.file, releaseUrl)) : new Uint8Array();
      },
      ...releaseChanges,
    };
  });
  const adapter = vi.fn((row, options) => {
    calls.push('adapter');
    return adapt(row, options);
  });
  const composer = vi.fn((dependencies) => {
    calls.push('composer');
    if (useRealComposer && !compose) return createArtifactServingV1(dependencies);
    if (compose) return compose(dependencies);
    return async (snapshot) => {
      expect(Object.keys(snapshot).sort()).toEqual(['planningRevision', 'row']);
      await dependencies.readArtifact({}, ARTIFACT_ID);
      return { ok: true, payload: PLAN, planningRevision: snapshot.planningRevision };
    };
  });
  const handler = createHandler({
    admin: { auth: { getUser: vi.fn((token) => {
      calls.push('auth');
      return ok({ user: { id: token === 'other-token' ? OTHER_OWNER : OWNER } });
    }) }, rpc, from },
    minConfig: MIN_CONFIG,
    evaluateIpAbuseLimit: () => { calls.push('ip'); return ipLimit; },
    evaluateUserMinuteLimit: () => { calls.push('user'); return userLimit; },
    deploymentId, now: () => new Date(clock), reportError: report, logDecision: evidence,
    loadEngineARelease: load, createArtifactServingV1: composer, normalizeEngineProfile: adapter,
    ...timeoutOverrides,
  });

  async function send(body = BASE_BODY, { headers = HEADERS, method = 'POST' } = {}) {
    const input = typeof body === 'string' ? body : JSON.stringify(body);
    const req = Readable.from([Buffer.from(input)]);
    req.method = method;
    req.headers = headers;
    Object.defineProperty(req, 'body', { get() { throw new Error('Unexpected parsed body access'); } });
    const res = { setHeader: vi.fn(), end: vi.fn() };
    await handler(req, res);
    const { requestId, ...wire } = JSON.parse(res.end.mock.calls[0][0]);
    expect(requestId).toMatch(/^[0-9a-f]{8}$/);
    return { status: res.statusCode, wire, requestId, headers: res.setHeader.mock.calls };
  }

  const named = (name) => rpc.mock.calls.filter(([key]) => key === name).map(([, args]) => args);
  return { send, calls, named, signals, report, evidence, decisionInsert, load, adapter, composer };
}

function expectUnavailable(response) {
  expect(response).toMatchObject({ status: 503, wire: UNAVAILABLE });
  expect(response.wire).toEqual(UNAVAILABLE);
}

test('generate runs authority in order, sends exact named arguments, and confirms the immutable receipt', async () => {
  const h = harness();
  const { requestId, status, wire } = await h.send();
  expect({ status, wire }).toEqual({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  const identity = h.named(RPC.status)[0];
  expect(identity).toEqual({
    p_user_id: OWNER, p_attempt_id: ATTEMPT, p_route: 'engine_a', p_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(h.named(RPC.status)).toEqual([identity, identity]);
  expect(h.named(RPC.snapshot)).toEqual([{ p_user_id: OWNER, p_declared_operation: 'initial_setup' }]);
  expect(h.named(RPC.resolve)).toEqual([{
    p_user_id: OWNER, p_attempt_id: ATTEMPT, p_request_digest: identity.p_digest, p_class: 1,
    p_operation: 'initial_setup', p_planning_revision: PLANNING, p_safety_fingerprint: FINGERPRINT,
    p_expected_no_active_plan: true, p_expected_plan_id: null, p_expected_content_revision: null,
    p_expected_schedule_revision: null, p_serving_class: 'offered', p_eligibility_id: ARTIFACT_ID,
    p_eligibility_code: null, p_observed_release_id: RELEASE, p_observed_manifest_sha256: MANIFEST,
    p_nutrition_valid: true, p_injury_kind: 'none', p_health_kind: 'none', p_entitlement_active: true,
    p_entitlement_expires_at: null, p_entitlement_synced_at: NOW, p_deployment_id: DEPLOYMENT, p_request_id: requestId,
    p_save_args: {
      operation: 'initial_setup', coach_id: 'kane', plan_type: 'weekly', activate_on: null,
      plan_data: PLAN, nutrition_plan_data: BASE_BODY.nutritionPlan,
    },
  }]);
  expect(h.named(RPC.claim)).toEqual([{ ...identity,
    p_lease_token: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  }]);
  const { p_digest, ...key } = identity;
  expect(h.named(RPC.args)).toEqual([key]);
  expect(h.named(RPC.save)).toEqual([{
    p_user_id: OWNER, p_attempt_id: ATTEMPT, p_request_digest: p_digest, ...storedArgs(),
  }]);
  expect(h.signals.every(([, signal]) => signal instanceof AbortSignal)).toBe(true);
  expect(h.evidence).toHaveBeenCalledExactlyOnceWith('engine_plan.decision', {
    requestId, deploymentId: DEPLOYMENT, releaseId: RELEASE, manifestSha256: MANIFEST,
    outcome: 'saved', code: null, reason: null, durable: true,
  });
  expect(h.decisionInsert.mock.calls[0][0]).toEqual({
    user_id: OWNER, attempt_id: ATTEMPT, event: 'commit', code: null, release_id: RELEASE,
    eligibility_id: ARTIFACT_ID, operation: 'initial_setup', injury_kind: 'none', health_kind: 'none',
  });
});

test.each([null, '', 'dpl_', 'wrong_42', 'dpl_' + 'a'.repeat(65), 'dpl_Bad-1', 'dpl_Valid\n'])(
  'deployment %j stops before any entitlement or RPC call', async (deploymentId) => {
    const h = harness({ deploymentId });
    expectUnavailable(await h.send());
    expect(h.calls).toEqual(['ip', 'auth', 'user']);
    expect(h.decisionInsert).not.toHaveBeenCalled();
  },
);

test.each([
  ['missing', null], ['inactive', { ...ENTITLEMENT, active: false }],
  ['expired', { ...ENTITLEMENT, access_expires_at: NOW }],
  ['no sync', { ...ENTITLEMENT, last_synced_at: null }],
  ['bad sync', { ...ENTITLEMENT, last_synced_at: 'never' }],
])('strict entitlement stops on %s', async (_label, entitlement) => {
  const h = harness({ entitlement });
  expect(await h.send()).toMatchObject({ status: 402, wire: { code: 'subscription_required' } });
  expect(h.calls).toEqual(PREFIX.slice(0, -1));
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  ['read failure', () => sqlError('08006', 'unavailable')],
  ['read timeout', () => new Promise(() => {})],
])('strict entitlement stops on %s', async (_label, entitlementRead) => {
  const h = harness({ entitlementRead, timeoutOverrides: { rpcTimeoutMs: 5 } });
  expect(await h.send()).toMatchObject({ status: 402, wire: { code: 'subscription_required' } });
  expect(h.calls).toEqual(PREFIX.slice(0, -1));
});

test.each([
  ['preflight', { method: 'OPTIONS' }, {}, []],
  ['method', { method: 'GET' }, {}, []],
  ['version', { headers: { ...HEADERS, 'x-endopamin-build': '99' } }, {}, []],
  ['IP limit', {}, { ipLimit: { state: 'limited', retryAfter: 4 } }, ['ip']],
  ['auth', { headers: { ...HEADERS, authorization: '' } }, {}, ['ip']],
  ['user limit', {}, { userLimit: { state: 'limited', retryAfter: 4 } }, ['ip', 'auth', 'user']],
  ['user limit outage', {}, { userLimit: { state: 'unavailable' } }, ['ip', 'auth', 'user']],
])('generate stops at the shared %s gate', async (label, request, options, expectedCalls) => {
  const h = harness(options);
  const result = await h.send(BASE_BODY, request);
  expect(result.status).toBe({
    preflight: 204, method: 405, version: 426, 'IP limit': 429, auth: 401, 'user limit': 429, 'user limit outage': 503,
  }[label]);
  expect(h.calls).toEqual(expectedCalls);
});

test.each(Object.keys(BASE_BODY).filter((field) => field !== 'action'))(
  'generate rejects missing %s before admission RPCs', async (field) => {
    const { [field]: omitted, ...body } = BASE_BODY;
    const h = harness();
    expect(await h.send(body)).toMatchObject({ status: 400, wire: { code: 'invalid_body', field } });
    expect(h.calls).toEqual(PREFIX.slice(0, -1));
  },
);

test.each([
  ['extra', { extra: true }], ['attemptId', { attemptId: ATTEMPT.toUpperCase() }],
  ['attemptId', { attemptId: 'uuid' }], ['operation', { operation: 'other' }],
  ['expectedSafetyFingerprint', { expectedSafetyFingerprint: 'v1:abc' }],
  ['expectedSafetyFingerprint', { expectedSafetyFingerprint: FINGERPRINT + '\n' }],
  ['expectedActivePlanId', { expectedActivePlanId: 1 }],
  ['expectedActiveRevision', { expectedActiveRevision: { contentRevision: REVISION, scheduleRevision: 1 } }],
  ['expectedActiveRevision', { expectedActivePlanId: PLAN_ID, expectedActiveRevision: { contentRevision: REVISION } }],
  ...[0, 2147483648, 1.2, '1'].map((scheduleRevision) => ['expectedActiveRevision', {
    expectedActivePlanId: PLAN_ID, expectedActiveRevision: { contentRevision: REVISION, scheduleRevision },
  }]),
  ['expectedActiveRevision', { expectedActivePlanId: PLAN_ID,
    expectedActiveRevision: { contentRevision: REVISION.toUpperCase(), scheduleRevision: 1 } }],
  ['expectedActiveRevision', { expectedActivePlanId: PLAN_ID,
    expectedActiveRevision: { contentRevision: REVISION, scheduleRevision: 1, extra: null } }],
  ...[[], {}, { resolution: null }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [i, 0]))]
    .map((nutritionPlan) => ['nutritionPlan', { nutritionPlan }]),
])('generate rejects invalid %s before admission RPCs', async (field, change) => {
  const h = harness();
  expect(await h.send({ ...BASE_BODY, ...change })).toMatchObject({ status: 400, wire: { code: 'invalid_body', field } });
  expect(h.calls).toEqual(PREFIX.slice(0, -1));
});

test.each([
  ['nutritionPlan', '{"k":1e400}'],
  ['nutritionPlan', '{"k":{"n":-1e400}}'],
  ['nutritionPlan', '{"k":[1e400]}'],
  ['expectedActiveRevision', '{"contentRevision":"' + REVISION + '","scheduleRevision":1e400}'],
])('finite-number walk rejects %s including nested values', async (field, json) => {
  const h = harness();
  const body = JSON.stringify({ ...BASE_BODY, [field]: '__RAW__' }).replace('"__RAW__"', json);
  expect(await h.send(body)).toMatchObject({ status: 400, wire: { code: 'invalid_body', field } });
  expect(h.calls).toEqual(PREFIX.slice(0, -1));
});

test('digest ignores attemptId and object order, retains array order, and hashes normalized finite numbers', async () => {
  async function digest(body, numberText) {
    const h = harness({ responses: { [RPC.status]: () => ok({ outcome: 'in_progress' }) } });
    const raw = JSON.stringify(body).replace('"NUMBER"', numberText);
    await h.send(raw);
    return h.named(RPC.status)[0].p_digest;
  }
  const sample = { ...BASE_BODY, nutritionPlan: { a: 'NUMBER', nested: [{ b: 2, c: 3 }, 'x'] } };
  const base = await digest(sample, '1.5');
  expect(await digest({ ...sample, attemptId: OTHER_ATTEMPT,
    nutritionPlan: { nested: [{ c: 3, b: 2 }, 'x'], a: 'NUMBER' } }, '1.50')).toBe(base);
  expect(await digest({ ...sample, nutritionPlan: { a: 'NUMBER', nested: ['x', { b: 2, c: 3 }] } }, '1.5')).not.toBe(base);
  expect(await digest(sample, '-0')).toBe(await digest(sample, '0'));
  expect(await digest(sample, '1')).not.toBe(await digest(sample, '2'));
  for (const change of [
    { operation: 'setup_change' }, { expectedSafetyFingerprint: 'v1:' + REVISION },
    { expectedActivePlanId: PLAN_ID },
  ]) expect(await digest({ ...sample, ...change }, '1.5')).not.toBe(base);
  const legacy = await digest({ ...sample, expectedActivePlanId: PLAN_ID }, '1.5');
  expect(await digest({ ...sample, expectedActivePlanId: PLAN_ID,
    expectedActiveRevision: { contentRevision: REVISION, scheduleRevision: 1 } }, '1.5')).not.toBe(legacy);
});

test('negative zero reaches resolve normalized and fractional nutrition is retained', async () => {
  const h = harness({ responses: { [RPC.resolve]: () => ok({ outcome: 'route_current', ...authFields, durable: true }) } });
  const body = JSON.stringify({ ...BASE_BODY, nutritionPlan: { values: ['ZERO', 1.5] } }).replace('"ZERO"', '-0');
  expect((await h.send(body)).status).toBe(200);
  const values = h.named(RPC.resolve)[0].p_save_args.nutrition_plan_data.values;
  expect(Object.is(values[0], 0)).toBe(true);
  expect(values[1]).toBe(1.5);
});

function bodyFor(operation, activePlan, nutritionPlan = null) {
  return {
    ...BASE_BODY, operation, nutritionPlan,
    expectedActivePlanId: activePlan?.id ?? null,
    expectedActiveRevision: activePlan?.contentRevision == null ? null : {
      contentRevision: activePlan.contentRevision, scheduleRevision: activePlan.scheduleRevision,
    },
  };
}

test.each([
  ['class 4', 4, 'next_week', 'next_week', ACTIVE, unsupported, false],
  ['class 5 Engine A', 5, 'feedback_adjustment', 'feedback_adjustment', ACTIVE, unsupported, false],
  ['D06 class 5 current', 5, 'feedback_adjustment', 'next_week', CURRENT,
    { ...authFields, reason: 'current_only', durable: true }, true],
])('%s resolves with no composer and the required observed pair', async (
  _label, cls, classifiedOperation, operation, activePlan, decision, reader,
) => {
  const h = harness({ responses: {
    [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, class: cls, classifiedOperation, activePlan }),
    [RPC.resolve]: () => ok(decision),
  } });
  const response = await h.send(bodyFor(operation, activePlan));
  expect(response.status).toBe(200);
  expect(response.wire.outcome).toBe(decision.outcome);
  if (decision.outcome === 'unsupported') {
    expect(response.wire).toEqual({
      outcome: 'unsupported', code: 'OPERATION_NOT_SUPPORTED', keptPlan: false, nextStep: 'try_later',
    });
  }
  expect(h.calls).toEqual([...PREFIX, RPC.snapshot, ...(reader ? ['reader'] : []), RPC.resolve]);
  expect(h.named(RPC.resolve)[0]).toMatchObject({
    p_class: cls, p_operation: classifiedOperation, p_serving_class: 'not_served',
    p_observed_release_id: reader ? RELEASE : null, p_observed_manifest_sha256: reader ? MANIFEST : null,
    p_save_args: null, p_injury_kind: null, p_health_kind: null,
  });
});

test.each([
  ['sorted C6r fields', ['days_per_week', 'goal', 'priority_muscle', 'session_duration'], true],
  ['sorted fields including a C4 field', ['days_per_week', 'goal', 'health_conditions', 'priority_muscle'], false],
])('fresh C6r authorization with %s', async (_label, changedFields, accepted) => {
  const c6rFields = ['days_per_week', 'goal', 'priority_muscle', 'session_duration'];
  const authorization = { ...authFields, reason: 'not_offered', continuation: 'C6r', changedFields };
  const h = harness({
    compose: () => async () => ({ offered: false, code: 'PRIORITY_MUSCLE' }),
    responses: {
      [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, class: 3, classifiedOperation: 'setup_change',
        changedFields: c6rFields, activePlan: ACTIVE }),
      [RPC.resolve]: () => ok({ ...authorization, durable: true }),
    },
  });
  const response = await h.send(bodyFor('setup_change', ACTIVE));
  if (accepted) {
    expect(response.status).toBe(200);
    expect(response.wire).toEqual(authorization);
  } else {
    expectUnavailable(response);
  }
  expect(h.named(RPC.resolve)).toEqual([expect.objectContaining({
    p_serving_class: 'not_offered', p_class: 3, p_eligibility_code: 'PRIORITY_MUSCLE',
  })]);
  expect(h.calls).toEqual([...PREFIX, RPC.snapshot, 'reader', 'adapter', 'composer', RPC.resolve]);
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  ['declaration', { operation: 'next_week' }, 'STALE_PROFILE'],
  ['fingerprint', { expectedSafetyFingerprint: 'v1:' + REVISION }, 'STALE_FINGERPRINT'],
  ['active id', { expectedActivePlanId: PLAN_ID }, 'STALE_ACTIVE_PLAN'],
])('%s pre-check returns the stale code before loading the reader', async (_label, change, code) => {
  const h = harness();
  expect(await h.send({ ...BASE_BODY, ...change })).toMatchObject({
    status: 409, wire: { outcome: 'stale', code, keptPlan: false, nextStep: 'edit_setup' },
  });
  expect(h.calls).toEqual([...PREFIX, RPC.snapshot, RPC.usability]);
});

test.each([
  [1, 'initial_setup', null, false],
  [2, 'safety_regeneration', ACTIVE, false],
  [3, 'setup_change', { ...CURRENT, source: 'legacy' }, true],
  [3, 'setup_change', CURRENT, true],
])('class %s sends the expected tuple and nutrition rule for %s', async (cls, operation, activePlan, valid) => {
  const refusal = { outcome: 'refused', code: 'NUTRITION_INVALID', reason: 'nutrition',
    durable: true, keptPlan: false, nextStep: 'try_later' };
  const h = harness({ responses: {
    [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, class: cls, classifiedOperation: operation, activePlan }),
    [RPC.resolve]: () => ok(valid ? { ...authFields, durable: true } : refusal),
  } });
  expect((await h.send(bodyFor(operation, activePlan))).status).toBe(200);
  expect(h.named(RPC.resolve)[0]).toMatchObject({
    p_class: cls, p_operation: operation, p_nutrition_valid: valid,
    p_expected_no_active_plan: activePlan === null, p_expected_plan_id: activePlan?.id ?? null,
    p_expected_content_revision: activePlan?.contentRevision ?? null,
    p_expected_schedule_revision: activePlan?.scheduleRevision ?? null,
    p_save_args: { nutrition_plan_data: null },
  });
  expect(h.named(RPC.claim)).toEqual([]);
});

test.each([
  ['adapter_rejected', { adapt: () => ({ ok: false }) }],
  ['not_offered', { compose: () => async () => ({ offered: false, code: 'NOT_IN_ROSTER' }) }],
])('a fresh admission is rejected for serving class %s', async (servingClass, options) => {
  const h = harness({ ...options, responses: { [RPC.resolve]: () => ok(freshAdmission) } });
  expectUnavailable(await h.send());
  expect(h.named(RPC.resolve)).toEqual([expect.objectContaining({
    p_class: 1, p_serving_class: servingClass, p_nutrition_valid: true,
  })]);
  for (const name of [RPC.claim, RPC.args, RPC.save]) expect(h.named(name)).toEqual([]);
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  [1, 'initial_setup', null],
  [2, 'safety_regeneration', ACTIVE],
])('a fresh admission is rejected for offered class %s without nutrition', async (cls, operation, activePlan) => {
  const h = harness({ responses: {
    [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, class: cls, classifiedOperation: operation, activePlan }),
    [RPC.resolve]: () => ok(freshAdmission),
  } });
  expectUnavailable(await h.send(bodyFor(operation, activePlan, null)));
  expect(h.named(RPC.resolve)).toEqual([expect.objectContaining({
    p_class: cls, p_serving_class: 'offered', p_nutrition_valid: false,
    p_save_args: expect.objectContaining({ nutrition_plan_data: null }),
  })]);
  expect(h.calls).toEqual(FRESH);
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  // M6 resolve emits each integrity code only for its own serving result (steps 4 and 7).
  ['PIN_MISMATCH', 'integrity', 'PIN_MISMATCH'],
  ['RELEASE_MISMATCH', 'release_mismatch', null],
  ['VALIDATOR_REFUSED', 'validator', 'VALIDATOR_REFUSED'],
])('B13v4 retains a typed nondurable %s integrity refusal', async (code, reason, composerCode) => {
  const h = harness({
    compose: composerCode === null ? undefined : () => async () => ({ ok: false, code: composerCode }),
    responses: { [RPC.resolve]: () => ok(integrity(code, reason)) },
  });
  expect(await h.send()).toMatchObject({
    status: 200,
    wire: { outcome: 'refused', code, keptPlan: false, nextStep: integrity(code, reason).nextStep },
  });
  expect(h.calls).toEqual(composerCode === null ? FRESH
    : [...PREFIX, RPC.snapshot, 'reader', 'adapter', 'composer', RPC.resolve]);
  expect(h.evidence).toHaveBeenCalledWith('engine_plan.decision', expect.objectContaining({ code, reason, durable: false }));
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  [RPC.resolve, { outcome: 'refused', code: 'SUBSCRIPTION_REQUIRED', durable: false }, FRESH],
  [RPC.status, { outcome: 'refused', code: 'SUBSCRIPTION_REQUIRED' }, PREFIX],
])('%s entitlement refusal stays HTTP 402 with no execution or report', async (rpc, data, order) => {
  const h = harness({ responses: { [rpc]: () => ok(data) } });
  expect(await h.send()).toMatchObject({ status: 402, wire: { code: 'subscription_required' } });
  expect(h.calls).toEqual(order);
  for (const name of [RPC.claim, RPC.args, RPC.save]) expect(h.named(name)).toEqual([]);
  expect(h.report).not.toHaveBeenCalled();
});

test('resolve preserves STALE_ENTITLEMENT as HTTP 409', async () => {
  const h = harness({ responses: { [RPC.resolve]: () => ok({ outcome: 'stale', code: 'STALE_ENTITLEMENT' }) } });
  expect(await h.send()).toMatchObject({
    status: 409, wire: { outcome: 'stale', code: 'STALE_ENTITLEMENT', keptPlan: false, nextStep: 'try_later' },
  });
  expect(h.calls).toEqual([...FRESH, RPC.usability]);
  expect(h.report).not.toHaveBeenCalled();
});

test('an unexpected nondurable code fails closed with one bounded report', async () => {
  const h = harness({ responses: { [RPC.resolve]: () => ok({ outcome: 'refused', code: 'ENGINE_REFUSED', durable: false }) } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual(FRESH);
  expect(h.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'engine_a_unmapped_code' }),
    expect.objectContaining({ step: RPC.resolve }),
  );
});

test.each([
  ['PIN_MISMATCH', 'reader_PIN_MISMATCH'],
  ['RELEASE_MISMATCH', 'reader_RELEASE_MISMATCH'],
])('reader %s resolves without attribution to an unverified release', async (code, kind) => {
  const h = harness({
    loadFailure: Object.assign(new Error('internal reader details'), { code }),
    responses: { [RPC.resolve]: () => ok(integrity(code, code === 'RELEASE_MISMATCH' ? 'release_mismatch' : 'integrity', true)) },
  });
  expect((await h.send()).wire.code).toBe(code);
  expect(h.calls).toEqual([...PREFIX, RPC.snapshot, 'reader', RPC.resolve]);
  expect(h.named(RPC.resolve)[0]).toMatchObject({
    p_serving_class: kind, p_save_args: null, p_observed_release_id: null, p_observed_manifest_sha256: null,
  });
  expect(h.evidence.mock.calls[0][1]).not.toHaveProperty('manifestSha256');
});

test('an unavailable reader and an adapter throw stop before resolve', async () => {
  const reader = harness({ loadFailure: Object.assign(new Error(), { code: 'ADMISSION_UNAVAILABLE' }) });
  expectUnavailable(await reader.send());
  expect(reader.calls).toEqual([...PREFIX, RPC.snapshot, 'reader']);
  const adapter = harness({ adapt() { throw new Error('adapter failure'); } });
  expectUnavailable(await adapter.send());
  expect(adapter.calls).toEqual([...PREFIX, RPC.snapshot, 'reader', 'adapter']);
});

test.each([
  ['invalid stored health', { health_conditions: '["unknown"]' }],
  ['invalid accepted-token mix', { health_conditions: '["none","breathing"]' }],
  ['invalid accepted-token duplicate', { health_conditions: '["breathing","breathing"]' }],
])('adapter rejects %s before an artifact can be offered', async (_label, rowChanges) => {
  const h = harness({ useRealComposer: true, responses: {
    [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, row: { ...PROFILE, ...rowChanges } }),
    [RPC.resolve]: () => ok({ ...authFields, reason: 'adapter_rejected', durable: true }),
  } });
  expect((await h.send()).status).toBe(200);
  expect(h.composer).not.toHaveBeenCalled();
  expect(h.named(RPC.resolve)[0]).toMatchObject({
    p_serving_class: 'adapter_rejected', p_eligibility_id: null, p_eligibility_code: null, p_save_args: null,
    p_injury_kind: 'invalid', p_health_kind: 'invalid',
  });
});

test('a blocked health disclosure reaches resolve as an eligibility refusal using the real composer', async () => {
  const safety = { ...BASE_SNAPSHOT, class: 2, classifiedOperation: 'safety_regeneration',
    changedFields: ['health_conditions', 'injuries'], activePlan: ACTIVE,
    row: { ...PROFILE, injuries: 'shoulder injury', health_conditions: '["heart_bp_chest"]' } };
  const h = harness({ useRealComposer: true, responses: {
    [RPC.snapshot]: () => ok(safety),
    [RPC.resolve]: () => ok({ outcome: 'refused', code: 'ENGINE_REFUSED', reason: 'health_clearance',
      keptPlan: false, nextStep: 'edit_setup', durable: true }),
  } });
  expect(await h.send(bodyFor('safety_regeneration', ACTIVE, BASE_BODY.nutritionPlan))).toMatchObject({
    status: 200, wire: { outcome: 'refused', code: 'ENGINE_REFUSED', keptPlan: false, nextStep: 'edit_setup' },
  });
  expect(h.named(RPC.resolve)[0]).toMatchObject({
    p_serving_class: 'not_offered', p_eligibility_code: 'INJURY_NOT_NONE', p_save_args: null,
    p_injury_kind: 'reported', p_health_kind: 'reported',
  });
  expect(h.decisionInsert.mock.calls[0][0]).not.toHaveProperty('health_conditions');
  expect(JSON.stringify(h.decisionInsert.mock.calls)).not.toContain('shoulder injury');
});

test('real pinned artifact bytes serve with the exact composer dependencies', async () => {
  const h = harness({ useRealComposer: true, responses: { [RPC.resolve]: () => ok({ ...authFields, durable: true }) } });
  expect((await h.send()).status).toBe(200);
  const [dependencies] = h.composer.mock.calls[0];
  expect(Object.keys(dependencies).sort()).toEqual(['adapter', 'calendar', 'mapper', 'readArtifact', 'validator', 'verifiedIndex']);
  expect(Object.keys(dependencies.adapter)).toEqual(['normalizeEngineProfile']);
  expect(h.named(RPC.resolve)[0]).toMatchObject({
    p_eligibility_id: ARTIFACT_ID, p_serving_class: 'offered', p_save_args: {
      plan_data: { contentRevision: expect.stringMatching(/^[a-f0-9]{64}$/), days: expect.any(Array) },
    },
  });
});

test.each([
  ['pin mismatch', (deps) => createArtifactServingV1({ ...deps, readArtifact: () => new Uint8Array([1]) }), 'integrity'],
  ['validator refusal', (deps) => createArtifactServingV1({ ...deps, validator: () => ({ ok: false }) }), 'validator'],
  ['adapter inconsistency', (deps) => createArtifactServingV1({ ...deps, adapter: { normalizeEngineProfile() { throw new Error(); } } }), null],
  ['invalid composer input', (deps) => (snapshot) => createArtifactServingV1(deps)({ ...snapshot, extra: true }), null],
  ['wrong revision', (deps) => async (snapshot) => ({
    ...await createArtifactServingV1(deps)(snapshot), planningRevision: 'v1:' + REVISION,
  }), null],
])('real composer %s takes its E9 branch', async (_label, compose, kind) => {
  const code = kind === 'validator' ? 'VALIDATOR_REFUSED' : 'PIN_MISMATCH';
  const h = harness({ useRealComposer: true, compose, responses: {
    [RPC.resolve]: () => ok(integrity(code, kind === 'validator' ? 'validator' : 'integrity', true)),
  } });
  const response = await h.send();
  if (kind === null) {
    expectUnavailable(response);
    expect(h.named(RPC.resolve)).toEqual([]);
  } else {
    expect(response.wire.code).toBe(code);
    expect(h.named(RPC.resolve)[0]).toMatchObject({ p_serving_class: kind, p_save_args: null });
  }
});

test.each([0, 2])('an offered result with %s recorder IDs stops before resolve', async (count) => {
  const h = harness({ compose: (dependencies) => async (snapshot) => {
    for (let index = 0; index < count; index += 1) await dependencies.readArtifact({}, ARTIFACT_ID);
    return { ok: true, payload: PLAN, planningRevision: snapshot.planningRevision };
  } });
  expectUnavailable(await h.send());
  expect(h.named(RPC.resolve)).toEqual([]);
  expect(h.report).not.toHaveBeenCalled();
});

test('concurrent real composers retain their own recorded ID', async () => {
  let unblock;
  const rendezvous = new Promise((resolve) => { unblock = resolve; });
  let arrived = 0;
  const h = harness({ useRealComposer: true, compose: (deps) => createArtifactServingV1({
    ...deps, async readArtifact(entry, id) {
      arrived += 1;
      if (arrived === 2) unblock();
      await rendezvous;
      return deps.readArtifact(entry, id);
    },
  }), responses: {
    [RPC.status]: () => ok({ outcome: 'none' }),
    [RPC.snapshot]: ({ p_user_id: id }) => ok({ ...BASE_SNAPSHOT, row: {
      ...PROFILE, id, equipment_extras: id === OWNER ? [] : ['pullup_bar'],
    } }),
    [RPC.resolve]: ({ p_attempt_id: attempt }) => ok({ ...authFields, continuationAttemptId: attempt, durable: true }),
  } });
  const responses = await Promise.all([
    h.send(), h.send({ ...BASE_BODY, attemptId: OTHER_ATTEMPT }, { headers: { ...HEADERS, authorization: 'Bearer other-token' } }),
  ]);
  expect(responses.map(({ status }) => status)).toEqual([200, 200]);
  expect(Object.fromEntries(h.named(RPC.resolve).map((args) => [args.p_attempt_id, args.p_eligibility_id]))).toEqual({
    [ATTEMPT]: ARTIFACT_ID, [OTHER_ATTEMPT]: PULLUP_ID,
  });
});

test.each([
  ['committed', savedStatus, 200, { outcome: 'saved', receipt, replayed: true }],
  ['unconsumed', { ...authFields, consumed: false }, 200, { ...authFields, consumed: false }],
  ['consumed', { outcome: 'route_current', consumed: true, continuationAttemptId: ATTEMPT,
    authorizationExpiresAt: AUTHORIZATION }, 200, {
    outcome: 'route_current', consumed: true, continuationAttemptId: ATTEMPT, authorizationExpiresAt: AUTHORIZATION,
  }],
  ['continuation', { ...authFields, reason: 'not_offered', consumed: false, continuation: 'C4',
    changedFields: ['health_conditions'] }, 200, {
    ...authFields, reason: 'not_offered', consumed: false, continuation: 'C4', changedFields: ['health_conditions'],
  }],
  ['in progress', { outcome: 'in_progress' }, 409, { outcome: 'in_progress' }],
  ['conflicting digest or route', { outcome: 'refused', code: 'ATTEMPT_CONFLICT' }, 409,
    { outcome: 'attempt_conflict', code: 'ATTEMPT_CONFLICT' }],
  ['expired authorization', { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', nextStep: 'try_later' }, 409,
    { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', nextStep: 'try_later' }],
  ['recorded unsupported', { outcome: 'unsupported', code: 'OPERATION_NOT_SUPPORTED', reason: null, keptPlan: true,
    nextStep: 'none' }, 200, { outcome: 'unsupported', code: 'OPERATION_NOT_SUPPORTED', keptPlan: true, nextStep: 'none' }],
])('status %s returns its exact wire shape before snapshot, reader or claim', async (_label, value, status, wire) => {
  const h = harness({ responses: { [RPC.status]: () => ok(value) } });
  expect(await h.send()).toMatchObject({ status, wire });
  expect(h.calls).toEqual(PREFIX);
});

test('an interrupted admission executes stored args without touching snapshot, reader or composer', async () => {
  const h = harness({ loadFailure: new Error('unavailable'), responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? admitted : savedStatus),
  } });
  expect(await h.send()).toMatchObject({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
  expect(h.calls).toEqual([...RESUMED, RPC.save, RPC.status]);
  expect(h.composer).not.toHaveBeenCalled();
});

test.each([
  ['refused', 'OPERATION_REFUSED', { outcome: 'refused', code: 'OPERATION_REFUSED', state: 'refused',
    keptPlan: true, nextStep: 'none' }, 409],
  ['committed', null, savedStatus, 200],
  ['expired', 'DEADLINE_EXCEEDED', { outcome: 'refused', code: 'DEADLINE_EXCEEDED', state: 'expired',
    keptPlan: false, nextStep: 'try_later' }, 503],
  ['in_progress_unknown', null, { outcome: 'in_progress' }, 409],
])('terminal claim %s reconciles through status without fetching args or saving', async (state, code, final, status) => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? admitted : final),
    [RPC.claim]: () => ok({ outcome: 'terminal', state, code }),
  } });
  expect((await h.send()).status).toBe(status);
  expect(h.calls).toEqual([...PREFIX, RPC.claim, RPC.status]);
});

// postgrest-js 2.105.4 resolves a failed fetch with this envelope (PostgrestBuilder.then).
const fetchFailure = (name, message, hint = '') => ({
  success: false, data: null, count: null, status: 0, statusText: '',
  error: { message: `${name}: ${message}`, details: `${name}: ${message}\n\nCaused by: Error: socket hang up (ECONNRESET)`, hint, code: '' },
});

test.each(['null', 'empty table', 'network', 'network without success', 'fetch error', 'client abort', 'thrown abort', 'timeout'])('lost save via %s retries with the same token and args once', async (loss) => {
  const h = harness({ timeoutOverrides: { saveTimeoutMs: 5 }, responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : call === 2 ? admitted : savedStatus),
    [RPC.save]: (_args, call) => {
      if (call === 2) return ok([savedRow]);
      if (loss === 'network') return fetchFailure('TypeError', 'fetch failed');
      if (loss === 'network without success') {
        const { success, ...reply } = fetchFailure('TypeError', 'fetch failed');
        return reply;
      }
      if (loss === 'fetch error') return fetchFailure('FetchError', 'fetch failed');
      if (loss === 'client abort') {
        return fetchFailure('AbortError', 'This operation was aborted', 'Request was aborted (timeout or manual cancellation)');
      }
      if (loss === 'thrown abort') throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
      if (loss === 'timeout') return new Promise(() => {});
      return ok(loss === 'null' ? null : []);
    },
  } });
  expect((await h.send()).status).toBe(200);
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status, RPC.claim, RPC.args, RPC.save, RPC.status]);
  expect(h.named(RPC.claim)[0]).toEqual(h.named(RPC.claim)[1]);
  expect(h.named(RPC.save)[0]).toEqual(h.named(RPC.save)[1]);
  if (loss === 'timeout') expect(h.signals.find(([name]) => name === RPC.save)[1].aborted).toBe(true);
});

test.each([
  ['changed argsSha256', (found) => ({ ...found, argsSha256: 'f'.repeat(64) })],
  ['same argsSha256 with a changed week number', (found) => ({ ...found, args: { ...found.args, p_week_number: 2 } })],
])('a retry rejects %s before a second save', async (_label, change) => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : call === 2 ? admitted : savedStatus),
    [RPC.args]: (_args, call, normal) => {
      const found = normal();
      return ok(call === 1 ? found : change(found));
    },
    [RPC.save]: (_args, call) => ok(call === 1 ? [] : [savedRow]),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status, RPC.claim, RPC.args]);
  expect(h.named(RPC.claim)).toHaveLength(2);
  expect(h.named(RPC.claim)[1]).toEqual(h.named(RPC.claim)[0]);
  expect(h.named(RPC.save)).toHaveLength(1);
  expect(h.report).not.toHaveBeenCalled();
});

test('two lost saves never spend a third claim even when status stays admitted', async () => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : admitted),
    [RPC.save]: () => ok([]),
  } });
  expect(await h.send()).toMatchObject({ status: 503, wire: { outcome: 'retry_later' } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status, RPC.claim, RPC.args, RPC.save, RPC.status]);
});

test('lost save followed by a committed status returns the receipt without a retry', async () => {
  const h = harness({ responses: { [RPC.save]: () => ok([]) } });
  expect(await h.send()).toMatchObject({ status: 200, wire: { outcome: 'saved', receipt, replayed: true } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
});

test('a lost save after the deadline never claims a retry', async () => {
  const h = harness({ clock: '2026-12-14T00:00:11.000Z', responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : admitted),
    [RPC.save]: () => ok([]),
  } });
  expect(await h.send()).toMatchObject({ status: 409, wire: { outcome: 'in_progress' } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
});

test('status denial after a successful write never exposes its provisional receipt', async () => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : { outcome: 'refused', code: 'SUBSCRIPTION_REQUIRED' }),
  } });
  const reply = await h.send();
  expect(reply).toMatchObject({ status: 402, wire: { code: 'subscription_required' } });
  expect(reply.wire).not.toHaveProperty('receipt');
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
});

test.each([
  ['locked lease', () => ok({ outcome: 'in_progress' }), 409],
  ['route conflict', () => ok({ outcome: 'refused', code: 'ATTEMPT_CONFLICT' }), 409],
  ['drained', () => ok({ outcome: 'drained' }), 503],
])('a claim %s stops before args and save', async (_label, claim, status) => {
  const h = harness({ responses: { [RPC.status]: () => ok(admitted), [RPC.claim]: claim } });
  expect((await h.send()).status).toBe(status);
  expect(h.calls).toEqual([...PREFIX, RPC.claim]);
});

test.each([
  ['OPERATION_REFUSED', COOLDOWN, 409, 'refused', 'try_later'],
  ['OPERATION_REFUSED', null, 409, 'refused', 'try_later'],
  ['OPERATION_NOT_SUPPORTED', null, 200, 'refused', 'try_later'],
  ['VALIDATOR_REFUSED', null, 200, 'refused', 'contact_support'],
  ['PIN_MISMATCH', null, 200, 'refused', 'try_later'],
  ['RELEASE_MISMATCH', null, 200, 'refused', 'try_later'],
  ['ENGINE_REFUSED', null, 200, 'refused', 'edit_setup'],
  ['NUTRITION_INVALID', null, 200, 'refused', 'try_later'],
  ['STALE_PROFILE', null, 409, 'stale', 'edit_setup'],
  ['STALE_FINGERPRINT', null, 409, 'stale', 'edit_setup'],
  ['STALE_ACTIVE_PLAN', null, 409, 'stale', 'edit_setup'],
  ['STALE_ENTITLEMENT', null, 409, 'stale', 'try_later'],
  ['DEADLINE_EXCEEDED', null, 503, 'retry_later', 'try_later'],
])('save %s detail %s maps the E13 wire row', async (code, detail, status, outcome, nextStep) => {
  const h = harness({ responses: { [RPC.save]: () => ok([refusedRow(code, detail)]) } });
  const reply = await h.send();
  expect(reply.status).toBe(status);
  expect(reply.wire).toEqual({
    outcome, code, keptPlan: false, nextStep, ...(detail === null ? {} : { nextAvailableAt: detail }),
  });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.usability]);
});

test.each([
  ['ADMISSION_UNAVAILABLE', 503, UNAVAILABLE],
  ['ROUTE_DECISION_REQUIRED', 503, UNAVAILABLE],
  ['SUBSCRIPTION_REQUIRED', 402, { code: 'subscription_required' }],
])('save %s requires no usability or retry calls', async (code, status, wire) => {
  const h = harness({ responses: { [RPC.save]: () => ok([refusedRow(code)]) } });
  expect(await h.send()).toMatchObject({ status, wire });
  expect(h.calls).toEqual([...ADMITTED, RPC.save]);
});

test.each([
  [{ ...refusedRow('ATTEMPT_CONFLICT'), outcome: 'attempt_conflict' }, { outcome: 'attempt_conflict', code: 'ATTEMPT_CONFLICT' }],
  [{ ...refusedRow(null), outcome: 'in_progress' }, { outcome: 'in_progress' }],
])('the typed save envelope %j is terminal for this request', async (row, wire) => {
  const h = harness({ responses: { [RPC.save]: () => ok([row]) } });
  const reply = await h.send();
  expect(reply.status).toBe(409);
  expect(reply.wire).toEqual(wire);
  expect(h.calls).toEqual([...ADMITTED, RPC.save]);
});

test('D04 lost cooldown uses the code-only terminal result and its governed advice', async () => {
  const h = harness({ responses: {
    [RPC.save]: () => ok([]),
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : {
      outcome: 'refused', state: 'refused', code: 'OPERATION_REFUSED', keptPlan: true, nextStep: 'none',
    }),
  } });
  const reply = await h.send();
  expect(reply.status).toBe(409);
  expect(reply.wire).toEqual({ outcome: 'refused', code: 'OPERATION_REFUSED', keptPlan: true, nextStep: 'none' });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
});

test('governed usability supplies keptPlan on a save mismatch and safe advice on read failure', async () => {
  const retained = harness({ responses: {
    [RPC.save]: () => ok([refusedRow('PIN_MISMATCH')]),
    [RPC.usability]: () => ok({ outcome: 'usability', kind: 'current', usable: true }),
  } });
  expect((await retained.send()).wire).toEqual({ outcome: 'refused', code: 'PIN_MISMATCH', keptPlan: true, nextStep: 'none' });
  const failed = harness({ responses: {
    [RPC.save]: () => ok([refusedRow('VALIDATOR_REFUSED')]),
    [RPC.usability]: () => sqlError('08006', 'unavailable'),
  } });
  expect((await failed.send()).wire).toEqual({
    outcome: 'refused', code: 'VALIDATOR_REFUSED', keptPlan: false, nextStep: 'try_later',
  });
});

test('a missing E13 code is reported once without leaking the returned text', async () => {
  const h = harness({ responses: { [RPC.save]: () => ok([refusedRow('FUTURE_CODE')]) } });
  expectUnavailable(await h.send());
  expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'engine_a_unmapped_code' }),
    expect.objectContaining({ step: RPC.save }));
  expect(h.calls).toEqual([...ADMITTED, RPC.save]);
});

const D02 = [
  [RPC.resolve, 'engine_a_control_missing', 503],
  [RPC.save, 'engine_a_control_missing', 503],
  [RPC.resolve, 'engine_a_active_release_missing', 503],
  [RPC.snapshot, 'engine_a_profile_unavailable', 503],
  [RPC.resolve, 'engine_a_profile_unavailable', 503],
  [RPC.save, 'engine_a_save_plan: no route decision for this attempt', 503],
  [RPC.status, 'engine_a_finalize_attempt: no such attempt', 500],
  [RPC.claim, 'engine_a_finalize_attempt: no such attempt', 500],
  [RPC.resolve, 'engine_a_m6: admit disposition without attempt', 500],
  [RPC.status, 'engine_a_m6: admit disposition without attempt', 500],
  [RPC.resolve, 'plan_route_decision_required', 500],
  [RPC.resolve, 'engine_a_control_missing ', 500],
  [RPC.resolve, 'unexpected SQL message containing private details', 500],
  [RPC.snapshot, 'engine_a_control_missing', 500],
];
const THROUGH_RPC = {
  [RPC.status]: PREFIX,
  [RPC.snapshot]: [...PREFIX, RPC.snapshot],
  [RPC.resolve]: FRESH,
  [RPC.claim]: [...FRESH, RPC.claim],
  [RPC.args]: ADMITTED,
  [RPC.save]: [...ADMITTED, RPC.save],
  [RPC.usability]: [...PREFIX, RPC.snapshot, RPC.usability],
};

test.each([
  ...D02.map(([name, message, status]) => [name, '45417', message, status]),
  ...D02.slice(0, 11).map(([name, message]) => [name, 'XX000', message, 500]),
])('D02 %s %s %s maps by exact RPC, SQLSTATE and message', async (name, state, message, status) => {
  const h = harness({ responses: { [name]: () => sqlError(state, message) } });
  const response = await h.send();
  expect(response.status).toBe(status);
  expect(response.wire).toEqual(status === 500 ? { outcome: 'internal_error' } : UNAVAILABLE);
  expect(h.calls).toEqual(THROUGH_RPC[name]);
  expect(h.report).toHaveBeenCalledTimes(status === 500 ? 1 : 0);
  expect(JSON.stringify(h.report.mock.calls)).not.toContain(message);
});

test.each([RPC.status, RPC.snapshot, RPC.resolve, RPC.claim, RPC.args, RPC.usability])(
  'typed drain from %s returns admission unavailable with no further authority call', async (name) => {
    const h = harness({ responses: { [name]: () => ok({ outcome: 'drained' }) } });
    const body = name === RPC.usability ? { ...BASE_BODY, expectedSafetyFingerprint: 'v1:' + REVISION } : BASE_BODY;
    expectUnavailable(await h.send(body));
    expect(h.calls).toEqual(THROUGH_RPC[name]);
    expect(h.report).not.toHaveBeenCalled();
  },
);

test.each([RPC.status, RPC.snapshot, RPC.resolve, RPC.claim, RPC.args, RPC.usability])(
  '%s uses its AbortSignal on timeout with the appropriate wire result', async (name) => {
    const h = harness({ timeoutOverrides: { rpcTimeoutMs: 5, statusTimeoutMs: 5 },
      responses: { [name]: () => new Promise(() => {}) } });
    const body = name === RPC.usability ? { ...BASE_BODY, expectedSafetyFingerprint: 'v1:' + REVISION } : BASE_BODY;
    const response = await h.send(body);
    if (name === RPC.status) expect(response).toMatchObject({ status: 409, wire: { outcome: 'in_progress' } });
    else if (name === RPC.usability) expect(response).toMatchObject({
      status: 409, wire: { outcome: 'stale', code: 'STALE_FINGERPRINT', keptPlan: false, nextStep: 'try_later' },
    });
    else expectUnavailable(response);
    expect(h.calls).toEqual(THROUGH_RPC[name]);
    expect(h.signals.find(([call]) => call === name)[1].aborted).toBe(true);
  },
);

test.each([
  ['saved', freshAdmission, 'commit'],
  ['refused', integrity('RELEASE_MISMATCH', 'release_mismatch', true), 'release_mismatch'],
  ['route_current', { ...authFields, durable: true }, 'route_current'],
])('E12 omits all profile field values from %s decision telemetry', async (outcome, decision, event) => {
  const sentinels = {
    gender: 'private-profile-gender-sentinel',
    goal: 'private-profile-goal-sentinel',
    experience: 'private-profile-experience-sentinel',
    location: 'private-profile-location-sentinel',
    equipment: 'private-profile-equipment-sentinel',
    equipment_extras: ['private-profile-equipment-extra-sentinel'],
    injuries: 'private-profile-injuries-sentinel',
    health_conditions: 'private-profile-health-conditions-sentinel',
    priority_muscle: 'private-profile-priority-muscle-sentinel',
    age: 1011350197,
    days_per_week: 1215570359,
    session_duration: 1419390781,
  };
  const profile = { ...PROFILE, ...sentinels };
  const h = harness({
    // Use valid adapter output so every synthetic field reaches the telemetry-producing path.
    adapt: () => ({ ok: true, injuryState: { kind: 'reported' }, healthState: { kind: 'reported' } }),
    responses: {
      [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, row: profile }),
      [RPC.resolve]: () => ok(decision),
    },
  });
  expect(await h.send()).toMatchObject({ status: 200, wire: { outcome } });
  expect(h.adapter).toHaveBeenCalledExactlyOnceWith(profile, { equipmentContractRevision: 'home_kit_v1' });
  expect(h.evidence).toHaveBeenCalledExactlyOnceWith('engine_plan.decision', expect.objectContaining({ outcome }));
  expect(h.decisionInsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event }));

  const logs = JSON.stringify(h.evidence.mock.calls);
  const inserts = JSON.stringify(h.decisionInsert.mock.calls);
  for (const sentinel of Object.values(sentinels).flat()) {
    expect(logs).not.toContain(String(sentinel));
    expect(inserts).not.toContain(String(sentinel));
  }
});

test('ancillary decision insert errors report a bounded failure and preserve the response', async () => {
  const h = harness({ insertError: new Error('private profile sample') });
  const response = await h.send();
  expect(response).toMatchObject({ status: 200, wire: { outcome: 'saved', receipt } });
  expect(h.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'engine_a_decision_insert_failed' }),
    { route: 'engine-plan', step: 'decision_insert', requestId: response.requestId },
  );
});

function malformedFields(fixture, path = []) {
  return [
    ...Object.entries(fixture).flatMap(([key, value]) => [
      [[...path, key].join('.'), 'missing', [...path, key], undefined],
      [[...path, key].join('.'), 'wrong type', [...path, key], value === 42 ? false : { wrong: 42 }],
    ]),
    [[...path, 'extra'].join('.'), 'extra key', [...path, 'extra'], 42],
  ];
}

function replaceField(before, path, value) {
  const copy = structuredClone(before);
  const owner = path.slice(0, -1).reduce((object, key) => object[key], copy);
  if (value === undefined) delete owner[path.at(-1)];
  else owner[path.at(-1)] = value;
  return copy;
}

const snapshotWithPlan = {
  ...BASE_SNAPSHOT, class: 3, classifiedOperation: 'setup_change', changedFields: ['goal'],
  activePlan: { ...ACTIVE, usable: true },
};
const claimFixture = { outcome: 'claimed', leaseToken: ATTEMPT, execution: 1, leaseUntil: LEASE };
const foundFixture = {
  outcome: 'found', args: storedArgs(), argsSha256: ARGS_SHA, requestDigest: REVISION, clientDigest: null, executionsUsed: 1,
};
const usability = { outcome: 'usability', kind: 'current', usable: true };
const savedReceipt = (event) => [event, ...malformedFields(event.receipt, ['receipt'])];
const envelopeFixtures = [
  [RPC.status, admitted],
  [RPC.status, ...savedReceipt(savedStatus)],
  [RPC.status, { ...authFields, consumed: false }],
  [RPC.status, { outcome: 'route_current', consumed: true, continuationAttemptId: ATTEMPT, authorizationExpiresAt: AUTHORIZATION }],
  [RPC.status, { outcome: 'refused', state: 'refused', code: 'OPERATION_REFUSED', keptPlan: false, nextStep: 'try_later' }],
  [RPC.snapshot, snapshotWithPlan, ...malformedFields(PROFILE, ['row']), ...malformedFields(ACTIVE, ['activePlan'])],
  [RPC.resolve, freshAdmission],
  [RPC.resolve, { ...authFields, durable: true }],
  [RPC.resolve, integrity('PIN_MISMATCH', 'integrity')],
  [RPC.resolve, unsupported],
  [RPC.claim, claimFixture],
  [RPC.claim, { outcome: 'terminal', state: 'committed', code: null }],
  [RPC.args, foundFixture, ...malformedFields(foundFixture.args, ['args']).map((row) => (
    // JSON objects are the expected plan/nutrition shape, so use an array for those wrong-type cases.
    row[1] === 'wrong type' ? [...row.slice(0, 3), []] : row
  ))],
  [RPC.save, ...savedReceipt(savedRow)],
  [RPC.usability, usability],
];

const inconsistentFields = [
  [RPC.status, admitted, 'route', 'current'],
  [RPC.status, savedStatus, 'receipt.attemptId', OTHER_ATTEMPT],
  [RPC.status, savedStatus, 'receipt.workoutPlanId', 'not-a-uuid'],
  [RPC.status, savedStatus, 'receipt.scheduleRevision', 2],
  [RPC.status, { ...authFields, consumed: false }, 'continuationAttemptId', OTHER_ATTEMPT],
  [RPC.status, { ...authFields, consumed: false }, 'authorizationExpiresAt', '2026-02-30T01:02:03Z'],
  [RPC.status, { ...authFields, consumed: false }, 'changedFields', ['injuries']],
  [RPC.snapshot, snapshotWithPlan, 'row.id', OTHER_OWNER],
  [RPC.snapshot, snapshotWithPlan, 'class', 6],
  [RPC.snapshot, snapshotWithPlan, 'classifiedOperation', 'feedback_adjustment'],
  [RPC.snapshot, snapshotWithPlan, 'changedFields', ['injuries']],
  [RPC.snapshot, snapshotWithPlan, 'activePlan.scheduleRevision', 2147483648],
  [RPC.snapshot, snapshotWithPlan, 'activePlan.contentRevision', REVISION.toUpperCase()],
  [RPC.snapshot, snapshotWithPlan, 'planningRevision', REVISION],
  [RPC.resolve, freshAdmission, 'attemptId', OTHER_ATTEMPT],
  [RPC.resolve, freshAdmission, 'durable', false],
  [RPC.claim, claimFixture, 'leaseToken', OTHER_ATTEMPT],
  [RPC.claim, claimFixture, 'leaseUntil', '2026-12-14T00:00:11.000Z'],
  [RPC.claim, claimFixture, 'execution', 3],
  [RPC.args, foundFixture, 'requestDigest', 'f'.repeat(64)],
  [RPC.args, foundFixture, 'argsSha256', 'f'.repeat(63)],
  [RPC.args, foundFixture, 'executionsUsed', 2],
  [RPC.args, foundFixture, 'clientDigest', REVISION],
  [RPC.args, foundFixture, 'args.p_operation', 'setup_change'],
  [RPC.args, foundFixture, 'args.p_week_start', '2026-12-15'],
  [RPC.args, foundFixture, 'args.p_week_start', '2026-12-14T00:00:00Z'],
  [RPC.args, foundFixture, 'args.p_coach_id', 'other'],
  [RPC.args, foundFixture, 'args.p_week_number', 0],
  [RPC.args, foundFixture, 'args.p_plan_data.contentRevision', 'bad'],
  [RPC.args, foundFixture, 'args.p_nutrition_plan_data', { resolution: true }],
  [RPC.args, foundFixture, 'args.p_activate_on', '2026-12-14'],
  [RPC.save, savedRow, 'receipt.attemptId', OTHER_ATTEMPT],
  [RPC.save, savedRow, 'receipt.contentRevision', 'f'.repeat(64)],
  [RPC.save, savedRow, 'receipt.nutritionPlanId', null],
  [RPC.save, refusedRow('OPERATION_REFUSED', COOLDOWN), 'detail', 'tomorrow'],
  [RPC.usability, usability, 'kind', 'none'],
];

const malformedCases = [
  ...envelopeFixtures.flatMap(([name, fixture, ...nested]) =>
    [...malformedFields(fixture), ...nested].map(([field, defect, path, value]) => [
      name, fixture.outcome, field, defect, fixture, path, value,
    ])),
  ...inconsistentFields.map(([name, fixture, field, value]) =>
    [name, fixture.outcome, field, 'inconsistent', fixture, field.split('.'), value]),
];

test.each(malformedCases)('%s %s rejects %s (%s) without payload, report or a later RPC', async (
  name, _outcome, _field, _defect, fixture, path, value,
) => {
  const h = harness({ responses: {
    [name]: (args) => {
      let original = fixture;
      if (name === RPC.claim && fixture.outcome === 'claimed') original = { ...fixture, leaseToken: args.p_lease_token };
      if (name === RPC.args) {
        const digest = h.named(RPC.status)[0].p_digest;
        original = { ...fixture, requestDigest: digest };
      }
      let malformed = replaceField(original, path, value);
      if (name === RPC.save) malformed = [malformed];
      return ok(malformed);
    },
  } });
  const body = name === RPC.usability ? { ...BASE_BODY, expectedSafetyFingerprint: 'v1:' + REVISION }
    : name === RPC.snapshot ? bodyFor('setup_change', ACTIVE) : BASE_BODY;
  expectUnavailable(await h.send(body));
  expect(h.calls).toEqual(THROUGH_RPC[name]);
  expect(h.report).not.toHaveBeenCalled();
  expect(h.decisionInsert).not.toHaveBeenCalled();
});

test.each([
  [RPC.status, []], [RPC.snapshot, []], [RPC.resolve, [freshAdmission]], [RPC.claim, []],
  [RPC.args, { outcome: 'none' }], [RPC.save, savedRow], [RPC.save, [savedRow, savedRow]],
  [RPC.usability, [{ outcome: 'usability', kind: 'current', usable: true }]],
])('%s rejects an unexpected RPC result envelope %j', async (name, data) => {
  const h = harness({ responses: { [name]: () => ok(data) } });
  const body = name === RPC.usability ? { ...BASE_BODY, expectedSafetyFingerprint: 'v1:' + REVISION } : BASE_BODY;
  expectUnavailable(await h.send(body));
  expect(h.calls).toEqual(THROUGH_RPC[name]);
  expect(h.report).not.toHaveBeenCalled();
});

test('committed claim plus inconsistent status fails closed without issuing an authorization', async () => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? admitted : { ...authFields, consumed: false }),
    [RPC.claim]: () => ok({ outcome: 'terminal', state: 'committed', code: null }),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...PREFIX, RPC.claim, RPC.status]);
  expect(h.report).not.toHaveBeenCalled();
});

test('duplicate resolve returning admitted status claims exactly one execution before reading its args', async () => {
  const h = harness({ responses: { [RPC.resolve]: () => ok(admitted) } });
  expect((await h.send()).wire).toEqual({ outcome: 'saved', receipt, replayed: false });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
});

test('lost admission returns unavailable and a matching subsequent request resumes without re-serving', async () => {
  const h = harness({ responses: {
    [RPC.resolve]: () => sqlError('08006', 'lost admission'),
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : call === 2 ? admitted : savedStatus),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual(FRESH);
  expect((await h.send()).wire).toEqual({ outcome: 'saved', receipt, replayed: false });
  expect(h.calls).toEqual([...FRESH, ...RESUMED, RPC.save, RPC.status]);
  expect(h.composer).toHaveBeenCalledTimes(1);
});

test('a lost retry can recover a committed receipt without a third save', async () => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : call === 2 ? admitted : savedStatus),
    [RPC.save]: () => ok([]),
  } });
  expect((await h.send()).wire).toEqual({ outcome: 'saved', receipt, replayed: true });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status, RPC.claim, RPC.args, RPC.save, RPC.status]);
});

test('an available class 3 legacy plan can commit without nutrition using the stored week and coach', async () => {
  const legacy = { ...CURRENT, source: 'legacy' };
  const emptyNutrition = { ...receipt, nutritionPlanId: null };
  const argsFixture = { ...storedArgs('setup_change', null), p_week_number: 5, p_coach_id: 'aria' };
  const h = harness({ responses: {
    [RPC.snapshot]: () => ok({ ...BASE_SNAPSHOT, class: 3, classifiedOperation: 'setup_change',
      changedFields: ['goal'], activePlan: legacy, coachPersona: 'nova' }),
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : { ...savedStatus, receipt: emptyNutrition }),
    [RPC.args]: () => ok({ ...foundFixture, requestDigest: h.named(RPC.status)[0].p_digest, args: argsFixture }),
    [RPC.save]: () => ok([{ ...savedRow, receipt: emptyNutrition }]),
  } });
  expect((await h.send(bodyFor('setup_change', legacy))).wire).toEqual({
    outcome: 'saved', receipt: emptyNutrition, replayed: false,
  });
  expect(h.named(RPC.resolve)[0].p_save_args).toMatchObject({ coach_id: 'aria', nutrition_plan_data: null });
  expect(h.named(RPC.save)[0]).toMatchObject(argsFixture);
});

// R1: the stored args must equal what this request's admission sent.
const substituted = (change) => (_args, _call, normal) => {
  const found = normal();
  return ok({ ...found, args: { ...found.args, ...change } });
};

test.each([
  ['nutrition value', { p_nutrition_plan_data: { macros: [1.5, { a: 1, b: 1 }] } }],
  ['allowed coach', { p_coach_id: 'aria' }],
  ['positive week number', { p_week_number: 2 }],
  ['plan object', { p_plan_data: { ...PLAN, days: [{ day: 1 }] } }],
  ['week start Monday', { p_week_start: '2026-12-07' }],
])('a fresh admission rejects stored args with a substituted %s before any save', async (_label, change) => {
  const h = harness({ responses: { [RPC.args]: substituted(change) } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual(ADMITTED);
  expect(h.named(RPC.args)).toHaveLength(1);
  expect(h.named(RPC.save)).toEqual([]);
  expect(h.report).not.toHaveBeenCalled();
  expect(h.decisionInsert).not.toHaveBeenCalled();
});

test('a fresh admission compares by canonical value, not key order', async () => {
  const h = harness({ responses: { [RPC.args]: substituted({
    p_nutrition_plan_data: { macros: [1.5, { b: 0, a: 1 }] }, p_plan_data: { days: [], contentRevision: REVISION },
  }) } });
  expect(await h.send()).toMatchObject({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
});

test.each([
  ['2026-12-07', true], ['2026-12-14', true], ['2026-11-30', false],
])('a fresh admission across midnight accepts week start %s only if it is a Monday of a resolve clock reading', async (weekStart, accepted) => {
  let t = Date.parse('2026-12-13T23:59:59.900Z');
  const h = harness({ timeoutOverrides: { now: () => new Date(t) }, responses: {
    [RPC.resolve]: () => { t = Date.parse('2026-12-14T00:00:00.100Z'); return ok(freshAdmission); },
    [RPC.args]: substituted({ p_week_start: weekStart }),
  } });
  const response = await h.send();
  if (accepted) expect(response).toMatchObject({ status: 200, wire: { outcome: 'saved' } });
  else expectUnavailable(response);
  expect(h.named(RPC.save)).toHaveLength(accepted ? 1 : 0);
});

test('a resumed admission rejects substituted nutrition without re-serving', async () => {
  const h = harness({ loadFailure: new Error('unavailable'), responses: {
    [RPC.status]: () => ok(admitted),
    [RPC.args]: substituted({ p_nutrition_plan_data: { macros: [2.5, { a: 1, b: 0 }] } }),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual(RESUMED);
  expect(h.load).not.toHaveBeenCalled();
  expect(h.composer).not.toHaveBeenCalled();
  expect(h.named(RPC.save)).toEqual([]);
});

test('a resumed admission keeps the stored coach, plan and week as the authority', async () => {
  const stored = { p_coach_id: 'aria', p_week_number: 3, p_week_start: '2026-12-07', p_plan_data: { ...PLAN, days: [{ day: 1 }] } };
  const h = harness({ loadFailure: new Error('unavailable'), responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? admitted : savedStatus),
    [RPC.args]: substituted(stored),
  } });
  expect(await h.send()).toMatchObject({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
  expect(h.calls).toEqual([...RESUMED, RPC.save, RPC.status]);
  expect(h.load).not.toHaveBeenCalled();
  expect(h.composer).not.toHaveBeenCalled();
  expect(h.named(RPC.save)[0]).toMatchObject(stored);
});

// R2: fresh decisions must be an outcome M6 resolve can emit for this request.
const CLASS2_ENGINE = { ...BASE_SNAPSHOT, class: 2, classifiedOperation: 'safety_regeneration',
  changedFields: ['injuries'], activePlan: ACTIVE };
const CLASS3_ENGINE = { ...BASE_SNAPSHOT, class: 3, classifiedOperation: 'setup_change',
  changedFields: ['goal'], activePlan: ACTIVE };
const notOffered = (code) => () => async () => ({ offered: false, code });
const continuation = (name, changedFields) => ({
  ...authFields, reason: 'not_offered', continuation: name, changedFields, durable: true,
});
const engineRefused = (reason, nextStep) => ({
  outcome: 'refused', code: 'ENGINE_REFUSED', reason, durable: true, keptPlan: false, nextStep,
});

test.each([
  ['route_current for class 4 on an Engine A plan', { ...BASE_SNAPSHOT, class: 4, classifiedOperation: 'next_week',
    activePlan: ACTIVE }, 'next_week', null, { ...authFields, durable: true }, false],
  ['route_current for class 5 on an Engine A plan', { ...BASE_SNAPSHOT, class: 5,
    classifiedOperation: 'feedback_adjustment', activePlan: ACTIVE }, 'feedback_adjustment', null,
  { ...authFields, reason: 'current_only', durable: true }, false],
  ['unsupported for class 1', BASE_SNAPSHOT, 'initial_setup', null, unsupported, false],
  ['a C4 continuation for class 3', CLASS3_ENGINE, 'setup_change', notOffered('NOT_IN_ROSTER'),
    continuation('C4', ['injuries']), false],
  ['a C6r continuation for an ineligible code', CLASS3_ENGINE, 'setup_change', notOffered('INJURY_NOT_NONE'),
    continuation('C6r', ['goal']), false],
  ['a C6r continuation for an offered result', CLASS3_ENGINE, 'setup_change', null, continuation('C6r', ['goal']), false],
  ['a PIN_MISMATCH refusal for an offered result', BASE_SNAPSHOT, 'initial_setup', null,
    integrity('PIN_MISMATCH', 'integrity', true), false],
  ['a NUTRITION_INVALID refusal with valid nutrition', BASE_SNAPSHOT, 'initial_setup', null,
    { outcome: 'refused', code: 'NUTRITION_INVALID', reason: 'nutrition', durable: true, keptPlan: false, nextStep: 'try_later' }, false],
  ['route_current not_offered for an offered result', BASE_SNAPSHOT, 'initial_setup', null,
    { ...authFields, reason: 'not_offered', durable: true }, false],
  ['an ENGINE_REFUSED policy refusal on a current plan', { ...CLASS3_ENGINE, activePlan: CURRENT }, 'setup_change', null,
    engineRefused('off', 'try_later'), false],
  ['a C4 continuation for class 2 (control)', CLASS2_ENGINE, 'safety_regeneration', notOffered('INJURY_NOT_NONE'),
    continuation('C4', ['injuries']), true],
  ['an ENGINE_REFUSED policy refusal for class 3 Engine A (control)', CLASS3_ENGINE, 'setup_change', null,
    engineRefused('off', 'try_later'), true],
  ['an ENGINE_REFUSED serving refusal for class 3 Engine A (control)', CLASS3_ENGINE, 'setup_change',
    notOffered('INPUT_MISSING'), engineRefused('not_offered', 'edit_setup'), true],
])('a fresh resolve with %s is checked against the M6 matrix', async (_label, snapshot, operation, compose, decision, accepted) => {
  const h = harness({ compose: compose ?? undefined, responses: {
    [RPC.snapshot]: () => ok(snapshot),
    [RPC.resolve]: () => ok(decision),
  } });
  const response = await h.send(bodyFor(operation, snapshot.activePlan, BASE_BODY.nutritionPlan));
  if (accepted) {
    expect(response.status).toBe(200);
    expect(response.wire.outcome).toBe(decision.outcome);
    expect(h.decisionInsert).toHaveBeenCalledTimes(1);
  } else {
    expectUnavailable(response);
    expect(h.decisionInsert).not.toHaveBeenCalled();
  }
  expect(h.calls.at(-1)).toBe(RPC.resolve);
  for (const name of [RPC.claim, RPC.args, RPC.save]) expect(h.named(name)).toEqual([]);
  expect(h.report).not.toHaveBeenCalled();
});

// R2 r2: M6 l.1197-1203 issue C4/C6r before the generic refusal row (l.1204), so an
// eligible request (Engine A plan, not_offered, family code, nonempty changed fields)
// cannot end in a generic refusal, and a continuation must carry the snapshot's fields.
const CLASS2_ROSTER = { ...CLASS2_ENGINE, changedFields: ['equipment', 'injuries'] };
const CLASS3_PRIORITY = { ...CLASS3_ENGINE, changedFields: ['days_per_week', 'priority_muscle'] };

test.each([
  ['eligible C4 (INJURY_NOT_NONE) with a generic not_offered refusal', CLASS2_ENGINE, 'safety_regeneration',
    'INJURY_NOT_NONE', engineRefused('not_offered', 'edit_setup')],
  ['eligible C4 (NOT_IN_ROSTER, two fields) with a generic not_offered refusal', CLASS2_ROSTER, 'safety_regeneration',
    'NOT_IN_ROSTER', engineRefused('not_offered', 'edit_setup')],
  ['eligible C4 with a generic adapter_rejected refusal', CLASS2_ENGINE, 'safety_regeneration',
    'EQUIPMENT_UNRESOLVED', engineRefused('adapter_rejected', 'edit_setup')],
  ['eligible C6r (NOT_IN_ROSTER) with a generic not_offered refusal', CLASS3_ENGINE, 'setup_change',
    'NOT_IN_ROSTER', engineRefused('not_offered', 'edit_setup')],
  ['eligible C6r (PRIORITY_MUSCLE, two fields) with a generic not_offered refusal', CLASS3_PRIORITY, 'setup_change',
    'PRIORITY_MUSCLE', engineRefused('not_offered', 'edit_setup')],
  ['eligible C6r with a generic adapter_rejected refusal', CLASS3_ENGINE, 'setup_change',
    'NOT_IN_ROSTER', engineRefused('adapter_rejected', 'edit_setup')],
  ['eligible C4 with a C4 continuation carrying other changed fields', CLASS2_ENGINE, 'safety_regeneration',
    'INJURY_NOT_NONE', continuation('C4', ['health_conditions'])],
  ['eligible C4 with a C4 continuation carrying a subset of the changed fields', CLASS2_ROSTER, 'safety_regeneration',
    'NOT_IN_ROSTER', continuation('C4', ['injuries'])],
  ['eligible C6r with a C6r continuation carrying other changed fields', CLASS3_ENGINE, 'setup_change',
    'NOT_IN_ROSTER', continuation('C6r', ['session_duration'])],
  ['eligible C6r with a C6r continuation carrying a superset of the changed fields', CLASS3_PRIORITY, 'setup_change',
    'PRIORITY_MUSCLE', continuation('C6r', ['days_per_week', 'goal', 'priority_muscle'])],
  ['eligible C6r with a C4 continuation', CLASS3_ENGINE, 'setup_change', 'NOT_IN_ROSTER', continuation('C4', ['injuries'])],
  ['eligible C4 with a plain route_current', CLASS2_ENGINE, 'safety_regeneration', 'INJURY_NOT_NONE',
    { ...authFields, reason: 'not_offered', durable: true }],
  ['empty-change class 3 with a C6r continuation', { ...CLASS3_ENGINE, changedFields: [] }, 'setup_change',
    'NOT_IN_ROSTER', continuation('C6r', ['goal'])],
])('a fresh resolve contradicting the continuation row (%s) is rejected', async (_label, snapshot, operation, code, decision) => {
  const h = harness({ compose: notOffered(code), responses: {
    [RPC.snapshot]: () => ok(snapshot),
    [RPC.resolve]: () => ok(decision),
  } });
  const response = await h.send(bodyFor(operation, snapshot.activePlan, BASE_BODY.nutritionPlan));
  expectUnavailable(response);
  expect(h.named(RPC.resolve)).toEqual([expect.objectContaining({
    p_class: snapshot.class, p_serving_class: 'not_offered', p_eligibility_code: code,
  })]);
  expect(h.calls).toEqual([...PREFIX, RPC.snapshot, 'reader', 'adapter', 'composer', RPC.resolve]);
  for (const name of [RPC.claim, RPC.args, RPC.save, RPC.usability]) expect(h.named(name)).toEqual([]);
  expect(h.decisionInsert).not.toHaveBeenCalled();
  expect(h.evidence).toHaveBeenCalledExactlyOnceWith('engine_plan.decision', expect.objectContaining({
    outcome: 'admission_unavailable', code: 'ADMISSION_UNAVAILABLE', durable: false,
  }));
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  ['a real C4 continuation (INJURY_NOT_NONE)', CLASS2_ENGINE, 'safety_regeneration', 'INJURY_NOT_NONE',
    continuation('C4', ['injuries']), 'route_current'],
  ['a real C4 continuation (NOT_IN_ROSTER, two fields)', CLASS2_ROSTER, 'safety_regeneration', 'NOT_IN_ROSTER',
    continuation('C4', ['equipment', 'injuries']), 'route_current'],
  ['a real C6r continuation (NOT_IN_ROSTER)', CLASS3_ENGINE, 'setup_change', 'NOT_IN_ROSTER',
    continuation('C6r', ['goal']), 'route_current'],
  ['a real C6r continuation (PRIORITY_MUSCLE, two fields)', CLASS3_PRIORITY, 'setup_change', 'PRIORITY_MUSCLE',
    continuation('C6r', ['days_per_week', 'priority_muscle']), 'route_current'],
  ['a generic refusal for a class 3 code outside C6r', CLASS3_ENGINE, 'setup_change', 'INJURY_NOT_NONE',
    engineRefused('not_offered', 'edit_setup'), 'refuse'],
  ['a generic refusal for a class 2 code outside C4', CLASS2_ENGINE, 'safety_regeneration', 'PRIORITY_MUSCLE',
    engineRefused('not_offered', 'edit_setup'), 'refuse'],
  ['a generic refusal for class 2 with empty changed fields', { ...CLASS2_ENGINE, changedFields: [] },
    'safety_regeneration', 'INJURY_NOT_NONE', engineRefused('not_offered', 'edit_setup'), 'refuse'],
  ['a generic refusal for class 3 with empty changed fields', { ...CLASS3_ENGINE, changedFields: [] },
    'setup_change', 'NOT_IN_ROSTER', engineRefused('not_offered', 'edit_setup'), 'refuse'],
  ['the C4 health_clearance refusal for an eligible C4 request', CLASS2_ENGINE, 'safety_regeneration', 'NOT_IN_ROSTER',
    engineRefused('health_clearance', 'edit_setup'), 'refuse'],
])('a fresh resolve with %s is accepted by the continuation rows', async (_label, snapshot, operation, code, decision, event) => {
  const h = harness({ compose: notOffered(code), responses: {
    [RPC.snapshot]: () => ok(snapshot),
    [RPC.resolve]: () => ok(decision),
  } });
  const response = await h.send(bodyFor(operation, snapshot.activePlan, BASE_BODY.nutritionPlan));
  const { durable, ...authorization } = decision;
  const wire = decision.outcome === 'refused'
    ? { outcome: 'refused', code: 'ENGINE_REFUSED', keptPlan: false, nextStep: 'edit_setup' } : authorization;
  expect({ status: response.status, wire: response.wire }).toEqual({ status: 200, wire });
  expect(h.calls).toEqual([...PREFIX, RPC.snapshot, 'reader', 'adapter', 'composer', RPC.resolve]);
  for (const name of [RPC.claim, RPC.args, RPC.save]) expect(h.named(name)).toEqual([]);
  expect(h.decisionInsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    event, code: event === 'refuse' ? 'ENGINE_REFUSED' : null,
  }));
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  ['saved', savedStatus, 200, { outcome: 'saved', receipt, replayed: true }, [RPC.status]],
  ['unconsumed authorization', { ...authFields, consumed: false }, 200, { ...authFields, consumed: false }, []],
  ['recorded unsupported', { outcome: 'unsupported', code: 'OPERATION_NOT_SUPPORTED', reason: null, keptPlan: false,
    nextStep: 'try_later' }, 200, { outcome: 'unsupported', code: 'OPERATION_NOT_SUPPORTED', keptPlan: false, nextStep: 'try_later' }, []],
  ['expired authorization', { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', nextStep: 'try_later' }, 409,
    { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', nextStep: 'try_later' }, []],
])('a status-shaped %s duplicate from resolve keeps its stored answer', async (_label, value, status, wire, after) => {
  const h = harness({ responses: { [RPC.resolve]: () => ok(value) } });
  expect(await h.send()).toMatchObject({ status, wire });
  expect(h.calls).toEqual([...FRESH, ...after]);
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  ['reader RELEASE_MISMATCH with reason integrity', { loadFailure: Object.assign(new Error(), { code: 'RELEASE_MISMATCH' }) },
    integrity('RELEASE_MISMATCH', 'integrity')],
  ['reader PIN_MISMATCH with reason release_mismatch', { loadFailure: Object.assign(new Error(), { code: 'PIN_MISMATCH' }) },
    integrity('PIN_MISMATCH', 'release_mismatch', true)],
  ['validator refusal with reason integrity', { compose: () => async () => ({ ok: false, code: 'VALIDATOR_REFUSED' }) },
    integrity('VALIDATOR_REFUSED', 'integrity')],
])('an integrity refusal with a mismatched pair (%s) fails closed', async (_label, options, decision) => {
  const h = harness({ ...options, responses: { [RPC.resolve]: () => ok(decision) } });
  expectUnavailable(await h.send());
  expect(h.calls.at(-1)).toBe(RPC.resolve);
  expect(h.report).not.toHaveBeenCalled();
  expect(h.decisionInsert).not.toHaveBeenCalled();
});

test.each([
  ['integrity', 200], ['validator', 503],
])('a recorded PIN_MISMATCH disposition with reason %s maps only for its exact pair', async (reason, status) => {
  const h = harness({ responses: { [RPC.status]: () => ok({
    outcome: 'refused', code: 'PIN_MISMATCH', reason, keptPlan: false, nextStep: 'try_later',
  }) } });
  expect((await h.send()).status).toBe(status);
  expect(h.calls).toEqual(PREFIX);
});

test.each([
  ['content revision', { contentRevision: 'f'.repeat(64) }],
  ['nutrition presence', { nutritionPlanId: null }],
])('a lost save recovered with a different %s than the sent args fails closed', async (_label, change) => {
  const h = harness({ responses: {
    [RPC.save]: () => ok([]),
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : { ...savedStatus, receipt: { ...receipt, ...change } }),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  expect(h.decisionInsert).not.toHaveBeenCalled();
});

test.each(['workoutPlanId', 'nutritionPlanId'])('a delivered save whose confirming status changes %s never succeeds', async (key) => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : { ...savedStatus, receipt: { ...receipt, [key]: OTHER_ATTEMPT } }),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  expect(h.decisionInsert).not.toHaveBeenCalled();
});

// Every malformed reply from a generate RPC ends the sequence: 500, one report, nothing after it.
function expectMalformed(h, response, name) {
  expect({ status: response.status, wire: response.wire }).toEqual({ status: 500, wire: { outcome: 'internal_error' } });
  expect(response.requestId).toMatch(/^[0-9a-f]{8}$/);
  expect(h.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'engine_a_rpc_malformed' }),
    { route: 'engine-plan', step: name, requestId: response.requestId },
  );
  expect(h.decisionInsert).not.toHaveBeenCalled();
}

const MALFORMED_AT = {
  [RPC.save]: [...ADMITTED, RPC.save],
  [RPC.claim]: [...FRESH, RPC.claim],
};

const shaped = (change) => () => {
  const reply = { success: true, data: null, error: null, status: 200 };
  change(reply);
  return reply;
};
const inherited = (key) => () => {
  const reply = Object.create({ [key]: null });
  Object.assign(reply, key === 'data' ? { error: null } : { data: null });
  return reply;
};

// A qualifying loss reply in every value, with one field inherited instead of owned.
const inheritedLoss = (key) => () => {
  const fields = { status: 0, success: false, data: null, error: { message: 'TypeError: x', details: '', hint: '', code: '' } };
  const { [key]: inheritedValue, ...own } = fields;
  return Object.assign(Object.create({ [key]: inheritedValue }), own);
};

const MALFORMED_REPLIES = [
  ['an error without a code', () => ({ data: null, error: { message: 'connection reset' } })],
  ['a thrown error', () => { throw new Error('connection reset'); }],
  ['a thrown ETIMEDOUT', () => { throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); }],
  ['a thrown unrecognised code', () => { throw Object.assign(new Error('boom'), { code: 'XX000' }); }],
  ['a network-shaped error with an HTTP status', () => ({ ...fetchFailure('TypeError', 'fetch failed'), status: 502 })],
  ['a network-shaped error without the empty client code', () => {
    const failure = fetchFailure('TypeError', 'fetch failed');
    return { ...failure, error: { ...failure.error, code: undefined } };
  }],
  ['a loss-shaped reply that claims success', () => ({ ...fetchFailure('TypeError', 'fetch failed'), success: true })],
  ['a missing data property', () => ({ error: null })],
  ['a missing error property', () => ({ data: null })],
  ['an inherited data property', inherited('data')],
  ['an inherited error property', inherited('error')],
  ['a loss-shaped reply with inherited data', inheritedLoss('data')],
  ['a loss-shaped reply with an inherited error', inheritedLoss('error')],
  ['success true with an error', () => ({ success: true, data: null, error: { code: 'XX000', message: 'x' }, status: 500 })],
  ['status 200 with an error', () => ({ success: false, data: null, error: { code: 'XX000', message: 'x' }, status: 200 })],
  ['status 500 without an error', shaped((reply) => { reply.status = 500; })],
  ['a fractional status', shaped((reply) => { reply.status = 200.5; })],
  ['an error with data', () => ({ success: false, data: [], error: { code: 'XX000', message: 'x' }, status: 500 })],
  ['a reply that is not an object', () => undefined],
  ['an array reply', () => Object.assign([], { data: null, error: null })],
  ['status 199 without an error', shaped((reply) => { reply.status = 199; })],
  ['status 300 without an error', shaped((reply) => { reply.status = 300; })],
  ['status 600 with an error', () => ({ success: false, data: null, error: { code: 'XX000', message: 'x' }, status: 600 })],
  ...[
    ['data', (reply) => { reply.data = []; }],
    ['an extra error key', (reply) => { reply.error.extra = true; }],
    ['an error code', (reply) => { reply.error.code = 'XX000'; reply.status = 0; }],
    ['non-text details', (reply) => { reply.error.details = null; }],
    ['a non-text hint', (reply) => { reply.error.hint = null; }],
  ].map(([label, change]) => ['a loss-shaped reply with ' + label, () => {
    const reply = fetchFailure('TypeError', 'fetch failed');
    change(reply);
    return reply;
  }]),
];

test.each(MALFORMED_REPLIES.flatMap(([label, reply]) => [RPC.save, RPC.claim].map((name) => [name, label, reply])))(
  '%s treats %s as malformed with no recovery or retry', async (name, _label, reply) => {
    const h = harness({ responses: { [name]: reply } });
    expectMalformed(h, await h.send(), name);
    // No status call follows: nothing is recovered, claimed or saved again.
    expect(h.calls).toEqual(MALFORMED_AT[name]);
  },
);

test.each([
  ['an initial', 1, [...PREFIX]],
  ['a reconciling', 2, [...ADMITTED, RPC.save, RPC.status]],
])('%s status reply that is malformed fails closed', async (_label, failing, calls) => {
  const h = harness({ responses: {
    [RPC.status]: (_args, call) => (call === failing ? { data: null } : ok({ outcome: 'none' })),
  } });
  expectMalformed(h, await h.send(), RPC.status);
  expect(h.calls).toEqual(calls);
});

test('a malformed usability reply fails closed instead of advising the client', async () => {
  const h = harness({ responses: { [RPC.usability]: () => ({ data: null }) } });
  expectMalformed(h, await h.send({ ...BASE_BODY, expectedSafetyFingerprint: 'v1:' + REVISION }), RPC.usability);
  expect(h.calls).toEqual(THROUGH_RPC[RPC.usability]);
});

test('a thrown recognised SQL message keeps its mapping', async () => {
  const h = harness({ responses: {
    [RPC.save]: () => { throw Object.assign(new Error('engine_a_control_missing'), { code: '45417' }); },
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...ADMITTED, RPC.save]);
  expect(h.report).not.toHaveBeenCalled();
});

test.each([
  ['SQLSTATE 45417 with an unknown message', '45417', 'unknown 45417 message'],
  ['a known message under another SQLSTATE', 'XX000', 'plan_route_decision_required'],
])('a thrown %s stays an integrity fault', async (_label, code, message) => {
  const h = harness({ responses: { [RPC.save]: () => { throw Object.assign(new Error(message), { code }); } } });
  expect(await h.send()).toMatchObject({ status: 500, wire: { outcome: 'internal_error' } });
  expect(h.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'engine_a_rpc_integrity' }), expect.objectContaining({ step: RPC.save }),
  );
  expect(h.calls).toEqual([...ADMITTED, RPC.save]);
});

test('a thrown ABORT_ERR at save is a lost call and recovers', async () => {
  const h = harness({ responses: {
    [RPC.save]: () => { throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }); },
  } });
  expect((await h.send()).status).toBe(200);
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  expect(h.report).not.toHaveBeenCalled();
});

// The installed client builds these envelopes itself from a mocked fetch.
function installedReply(mockFetch) {
  const client = createClient('https://example.supabase.co', 'test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: mockFetch },
  });
  return (name) => (args, _call, _normal, signal) => client.rpc(name, args).abortSignal(signal);
}

const INSTALLED_FAULTS = [
  ['invalid JSON under HTTP 200', async () => new Response('{not json', { status: 200 })],
  ['a rejected fetch with SyntaxError', async () => { throw new SyntaxError('x'); }],
  ['a rejected fetch with Error', async () => { throw new Error('x'); }],
];

test.each(INSTALLED_FAULTS.flatMap(([label, mock]) => [RPC.save, RPC.claim].map((name) => [name, label, mock])))(
  'installed client at %s: %s is malformed', async (name, _label, mock) => {
    const mockFetch = vi.fn(mock);
    const h = harness({ responses: {
      [name]: (args, call, normal, signal) => installedReply(mockFetch)(name)(args, call, normal, signal),
    } });
    expectMalformed(h, await h.send(), name);
    expect(h.calls).toEqual(MALFORMED_AT[name]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  },
);

test('installed client: a rejected TypeError at save is still a lost call that recovers', async () => {
  const mockFetch = vi.fn(async () => { throw new TypeError('fetch failed'); });
  const h = harness({ responses: {
    [RPC.save]: (args, call, normal, signal) => installedReply(mockFetch)(RPC.save)(args, call, normal, signal),
  } });
  expect(await h.send()).toMatchObject({ status: 200, wire: { outcome: 'saved', receipt } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(h.report).not.toHaveBeenCalled();
});

// R3: an expired, unconsumed authorization is terminal for its attempt id.
test('an expired authorization answers 409 ROUTE_DECISION_REQUIRED again with no new authority call', async () => {
  const expired = { outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED', nextStep: 'try_later' };
  const h = harness({ responses: { [RPC.status]: () => ok(expired) } });
  for (let request = 0; request < 2; request += 1) {
    const reply = await h.send();
    expect(reply.status).toBe(409);
    expect(reply.wire).toEqual(expired);
  }
  expect(h.calls).toEqual([...PREFIX, ...PREFIX]);
  for (const name of [RPC.snapshot, RPC.resolve, RPC.claim, RPC.args, RPC.save]) expect(h.named(name)).toEqual([]);
  expect(h.decisionInsert).not.toHaveBeenCalled();
  expect(h.evidence).toHaveBeenCalledTimes(2);
  expect(h.evidence.mock.calls[0][1]).toMatchObject({ outcome: 'refused', code: 'ROUTE_DECISION_REQUIRED' });
  expect(h.report).not.toHaveBeenCalled();
});

test('the M3 save missing-decision exception stays admission unavailable', async () => {
  const h = harness({ responses: {
    [RPC.save]: () => sqlError('45417', 'engine_a_save_plan: no route decision for this attempt'),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...ADMITTED, RPC.save]);
  expect(h.report).not.toHaveBeenCalled();
});

// R5: every generate response is decided inside the response budget.
const advancing = (clock, ms) => (args, call, normal) => {
  clock.t += ms;
  return ok(normal(args, call));
};

test('cumulative near-timeout stages return retry_later before a save that cannot fit the budget', async () => {
  const clock = { t: Date.parse(NOW) };
  const h = harness({
    entitlementRead: () => { clock.t += 2400; return ok(ENTITLEMENT); },
    timeoutOverrides: { now: () => new Date(clock.t) },
    responses: {
      [RPC.status]: advancing(clock, 2900), [RPC.snapshot]: advancing(clock, 2400),
      [RPC.resolve]: advancing(clock, 2400), [RPC.claim]: advancing(clock, 2400), [RPC.args]: advancing(clock, 2400),
    },
  });
  // 14.9 s used: 11.1 s left is less than save 8 s + status 3 s + reserve 1 s.
  expect(await h.send()).toMatchObject({ status: 503, wire: { outcome: 'retry_later' } });
  expect(h.calls).toEqual(ADMITTED);
  expect(h.named(RPC.save)).toEqual([]);
  expect(clock.t - Date.parse(NOW)).toBeLessThan(RESPONSE_BUDGET_MS);
});

test('an RPC timeout is capped by the remaining budget minus the reserve', async () => {
  const clock = { t: Date.parse(NOW) };
  const timers = vi.spyOn(globalThis, 'setTimeout');
  try {
    const h = harness({
      entitlementRead: () => { clock.t += RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS - 15; return ok(ENTITLEMENT); },
      timeoutOverrides: { now: () => new Date(clock.t) },
      responses: { [RPC.snapshot]: () => new Promise(() => {}) },
    });
    expectUnavailable(await h.send());
    expect(h.calls).toEqual([...PREFIX, RPC.snapshot]);
    expect(h.signals.find(([name]) => name === RPC.snapshot)[1].aborted).toBe(true);
    expect(timers.mock.calls.filter(([, delay]) => delay === 15)).toHaveLength(2);
  } finally {
    timers.mockRestore();
  }
});

test('a lost save with a confirmed retry returns its governed response despite a hanging insert and reporter', async () => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const hang = vi.fn(() => new Promise(() => {}));
  const h = harness({
    insertResponse: () => new Promise(() => {}),
    timeoutOverrides: { now: () => new Date(clock.t), reportError: hang },
    responses: {
      [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : call === 2 ? admitted : savedStatus),
      [RPC.save]: (_args, call) => {
        if (call === 1) return ok([]);
        // The retry ends 20 ms above the reserve: the insert may wait only that long.
        clock.t = start + RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS - 20;
        return ok([savedRow]);
      },
    },
  });
  const reply = await h.send();
  expect({ status: reply.status, wire: reply.wire }).toEqual({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
  expect(reply.requestId).toMatch(/^[0-9a-f]{8}$/);
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status, RPC.claim, RPC.args, RPC.save, RPC.status]);
  expect(h.decisionInsert).toHaveBeenCalledTimes(1);
  expect(hang).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'engine_a_decision_insert_failed' }),
    { route: 'engine-plan', step: 'decision_insert', requestId: reply.requestId },
  );
  expect(clock.t - start).toBeLessThan(RESPONSE_BUDGET_MS);
});

test('a timed-out save with no confirmed receipt returns in_progress when a retry no longer fits the budget', async () => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const hang = vi.fn(() => new Promise(() => {}));
  const h = harness({
    insertResponse: () => new Promise(() => {}),
    timeoutOverrides: { now: () => new Date(clock.t), reportError: hang, saveTimeoutMs: 5, responseBudgetMs: 13000 },
    responses: {
      [RPC.status]: (_args, call) => ok(call === 1 ? { outcome: 'none' } : admitted),
      [RPC.save]: () => { clock.t += 9000; return new Promise(() => {}); },
    },
  });
  // 4 s left after the lost save: less than save 5 ms + status 3 s + reserve 1 s.
  const reply = await h.send();
  expect({ status: reply.status, wire: reply.wire }).toEqual({ status: 409, wire: { outcome: 'in_progress' } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  expect(h.named(RPC.claim)).toHaveLength(1);
  expect(h.signals.find(([name]) => name === RPC.save)[1].aborted).toBe(true);
  expect(h.decisionInsert).not.toHaveBeenCalled();
  expect(hang).not.toHaveBeenCalled();
});

test('a resumed admission rejects a stored non-Monday week start without re-serving or saving', async () => {
  const h = harness({ loadFailure: new Error('unavailable'), responses: {
    [RPC.status]: () => ok(admitted),
    [RPC.args]: substituted({ p_week_start: '2026-12-08' }),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual(RESUMED);
  expect(h.named(RPC.save)).toEqual([]);
  expect(h.load).not.toHaveBeenCalled();
  expect(h.composer).not.toHaveBeenCalled();
});

test('a resumed second execution rejects a changed plan under the same argsSha256 after one save', async () => {
  const h = harness({ loadFailure: new Error('unavailable'), responses: {
    [RPC.status]: () => ok(admitted),
    [RPC.args]: (_args, call, normal) => {
      const found = normal();
      return ok(call === 1 ? found : { ...found, args: { ...found.args, p_plan_data: { ...PLAN, days: [{ day: 1 }] } } });
    },
    [RPC.save]: () => ok([]),
  } });
  expectUnavailable(await h.send());
  expect(h.calls).toEqual([...RESUMED, RPC.save, RPC.status, RPC.claim, RPC.args]);
  expect(h.named(RPC.claim)).toHaveLength(2);
  expect(h.named(RPC.save)).toHaveLength(1);
  expect(h.load).not.toHaveBeenCalled();
  expect(h.composer).not.toHaveBeenCalled();
});

test('a decided response with an event skips the audit insert once when the budget left is below the reserve', async () => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const h = harness({
    timeoutOverrides: { now: () => new Date(clock.t), rpcTimeoutMs: 60000 },
    responses: {
      [RPC.status]: (_args, call) => {
        if (call === 1) return ok({ outcome: 'none' });
        clock.t = start + RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS / 2;
        return ok(savedStatus);
      },
    },
  });
  const reply = await h.send();
  expect({ status: reply.status, wire: reply.wire }).toEqual({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
  expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
  expect(h.decisionInsert).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(h.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'engine_a_decision_insert_skipped' }),
    { route: 'engine-plan', step: 'decision_insert', requestId: reply.requestId },
  );
});

// R5 r2: required D02/G8 reports get one bounded completion before the response;
// telemetry reports stay fire and forget. Deterministic clock, real short timers.
test('an exact D02 integrity fault awaits its delayed required report before the response is decided', async () => {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  let delivered = false;
  let deliveredAtDecisionLog;
  const report = vi.fn(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    delivered = true;
  });
  try {
    const h = harness({
      timeoutOverrides: { reportError: report, logDecision: () => { deliveredAtDecisionLog = delivered; } },
      responses: { [RPC.resolve]: () => sqlError('45417', 'engine_a_m6: admit disposition without attempt') },
    });
    const reply = await h.send();
    expect({ status: reply.status, wire: reply.wire }).toEqual({ status: 500, wire: { outcome: 'internal_error' } });
    expect(deliveredAtDecisionLog).toBe(true);
    expect(delivered).toBe(true);
    expect(h.calls).toEqual(FRESH);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'engine_a_rpc_integrity' }),
      { route: 'engine-plan', step: RPC.resolve, requestId: reply.requestId },
    );
    expect(JSON.stringify(report.mock.calls)).not.toContain('admit disposition');
    // Full budget left: the wait is the cap, and the delivery ended it early.
    expect(timers.mock.calls.filter(([, delay]) => delay === REQUIRED_REPORT_MAX_MS)).toHaveLength(1);
    expect(h.decisionInsert).not.toHaveBeenCalled();
  } finally {
    timers.mockRestore();
  }
});

// R5 r3: a required report gets its own delivery window, independent of the budget left.
test.each([
  ['a D02 integrity fault with 40 ms above the reserve', 40, RPC.resolve, () => sqlError('45417', 'plan_route_decision_required'),
    500, { outcome: 'internal_error' }, 'engine_a_rpc_integrity'],
  ['an unexpected nondurable G8 result with no budget left', -10, RPC.resolve,
    () => ok({ outcome: 'refused', code: 'ENGINE_REFUSED', durable: false }), 503, UNAVAILABLE, 'engine_a_unmapped_code'],
])('%s completes a delayed required report before the response', async (_label, gap, name, fault, status, wire, message) => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const delay = 100;
  let completed = false;
  let completedAtLog;
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const report = vi.fn(async () => {
    await new Promise((resolve) => { setTimeout(resolve, delay); });
    completed = true;
  });
  let mark;
  try {
    const h = harness({
      timeoutOverrides: { now: () => new Date(clock.t), reportError: report, logDecision: () => { completedAtLog = completed; } },
      responses: { [name]: () => {
        clock.t = start + RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS - gap;
        mark = timers.mock.calls.length;
        return fault();
      } },
    });
    const began = performance.now();
    const reply = await h.send();
    const elapsed = performance.now() - began;
    expect({ status: reply.status, wire: reply.wire }).toEqual({ status, wire });
    expect(reply.requestId).toMatch(/^[0-9a-f]{8}$/);
    expect(h.calls).toEqual(FRESH);
    // The report outlasts the leftover authority budget (40 ms or none) yet completes first.
    expect(delay).toBeGreaterThan(Math.max(0, gap));
    expect(completed).toBe(true);
    expect(completedAtLog).toBe(true);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message }),
      { route: 'engine-plan', step: name, requestId: reply.requestId },
    );
    // The delivery window is the cap, not the budget left, and ends before the 30 s limit.
    expect(timers.mock.calls.slice(mark).map(([, ms]) => ms)).toContain(REQUIRED_REPORT_MAX_MS);
    expect(elapsed).toBeGreaterThanOrEqual(delay - 5);
    expect(elapsed).toBeLessThan(REQUIRED_REPORT_MAX_MS);
    expect(clock.t - start + REQUIRED_REPORT_MAX_MS).toBeLessThanOrEqual(REQUIRED_REPORT_DEADLINE_MS);
    expect(REQUIRED_REPORT_DEADLINE_MS).toBeLessThan(30000);
    expect(h.decisionInsert).not.toHaveBeenCalled();
  } finally {
    timers.mockRestore();
  }
});

test.each([
  ['a D02 integrity fault', () => sqlError('45417', 'plan_route_decision_required'), 500, { outcome: 'internal_error' }, 'engine_a_rpc_integrity'],
  ['an unexpected nondurable G8 result', () => ok({ outcome: 'refused', code: 'ENGINE_REFUSED', durable: false }), 503, UNAVAILABLE,
    'engine_a_unmapped_code'],
])('%s with a never-resolving reporter returns after exactly the capped window', async (_label, fault, status, wire, message) => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const report = vi.fn(() => new Promise(() => {}));
  let mark;
  try {
    const h = harness({
      timeoutOverrides: { now: () => new Date(clock.t), reportError: report },
      responses: { [RPC.resolve]: () => {
        clock.t = start + RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS - 40;
        mark = timers.mock.calls.length;
        return fault();
      } },
    });
    const began = performance.now();
    const reply = await h.send();
    const elapsed = performance.now() - began;
    expect({ status: reply.status, wire: reply.wire }).toEqual({ status, wire });
    expect(reply.requestId).toMatch(/^[0-9a-f]{8}$/);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message }),
      { route: 'engine-plan', step: RPC.resolve, requestId: reply.requestId },
    );
    expect(timers.mock.calls.slice(mark).map(([, ms]) => ms)).toEqual([REQUIRED_REPORT_MAX_MS]);
    expect(elapsed).toBeGreaterThanOrEqual(REQUIRED_REPORT_MAX_MS - 20);
    expect(elapsed).toBeLessThan(REQUIRED_REPORT_MAX_MS + 500);
    // Decided at the budget edge, plus the window: below 28.5 s from handler entry.
    expect(clock.t - start + REQUIRED_REPORT_MAX_MS).toBeLessThanOrEqual(REQUIRED_REPORT_DEADLINE_MS);
    expect(h.decisionInsert).not.toHaveBeenCalled();
  } finally {
    timers.mockRestore();
  }
});

test('a required report past the delivery deadline is started but not awaited', async () => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const report = vi.fn(() => new Promise(() => {}));
  let mark;
  try {
    const h = harness({
      timeoutOverrides: { now: () => new Date(clock.t), reportError: report },
      responses: { [RPC.resolve]: () => {
        clock.t = start + REQUIRED_REPORT_DEADLINE_MS;
        mark = timers.mock.calls.length;
        return ok({ outcome: 'refused', code: 'ENGINE_REFUSED', durable: false });
      } },
    });
    expectUnavailable(await h.send());
    expect(report).toHaveBeenCalledTimes(1);
    expect(timers.mock.calls.slice(mark)).toEqual([]);
  } finally {
    timers.mockRestore();
  }
});

test.each([
  ['a D02 integrity fault with a required report', 'integrity'],
  ['a saved response whose decision log and insert fail with telemetry reports', 'saved'],
])('a stalled reporter and a stalled insert keep the exact decided wire for %s inside the budget', async (_label, path) => {
  const start = Date.parse(NOW);
  const clock = { t: start };
  const gap = 25;
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const report = vi.fn(() => new Promise(() => {}));
  let mark;
  const late = () => {
    clock.t = start + RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS - gap;
    mark = timers.mock.calls.length;
  };
  try {
    const h = harness({
      insertResponse: () => new Promise(() => {}),
      timeoutOverrides: {
        now: () => new Date(clock.t), reportError: report,
        ...(path === 'saved' ? { logDecision: () => { throw new Error('log sink down'); } } : {}),
      },
      responses: path === 'integrity'
        ? { [RPC.resolve]: () => { late(); return sqlError('45417', 'plan_route_decision_required'); } }
        : { [RPC.status]: (_args, call) => {
          if (call === 1) return ok({ outcome: 'none' });
          late();
          return ok(savedStatus);
        } },
    });
    const began = performance.now();
    const reply = await h.send();
    const elapsed = performance.now() - began;
    const context = (step) => ({ route: 'engine-plan', step, requestId: reply.requestId });
    if (path === 'integrity') {
      expect({ status: reply.status, wire: reply.wire }).toEqual({ status: 500, wire: { outcome: 'internal_error' } });
      expect(h.calls).toEqual(FRESH);
      expect(report.mock.calls).toEqual([[expect.objectContaining({ message: 'engine_a_rpc_integrity' }), context(RPC.resolve)]]);
      // Every required-report path ends with no recorded event, so no audit insert follows it.
      expect(h.decisionInsert).not.toHaveBeenCalled();
    } else {
      expect({ status: reply.status, wire: reply.wire }).toEqual({ status: 200, wire: { outcome: 'saved', receipt, replayed: false } });
      expect(h.calls).toEqual([...ADMITTED, RPC.save, RPC.status]);
      expect(h.decisionInsert).toHaveBeenCalledTimes(1);
      expect(report.mock.calls).toEqual([
        [expect.objectContaining({ message: 'engine_a_decision_log_failed' }), context('decision_log')],
        [expect.objectContaining({ message: 'engine_a_decision_insert_failed' }), context('decision_insert')],
      ]);
    }
    // One wait after the last authority call: the required-report window, or the insert abort above the reserve.
    expect(timers.mock.calls.slice(mark).map(([, delay]) => delay)).toEqual([path === 'integrity' ? REQUIRED_REPORT_MAX_MS : gap]);
    expect(clock.t - start + gap).toBe(RESPONSE_BUDGET_MS - RESPONSE_RESERVE_MS);
    expect(RESPONSE_BUDGET_MS).toBeLessThan(30000);
    // The integrity path waits the full required-report window; the saved path waits only the insert abort.
    expect(elapsed).toBeLessThan(REQUIRED_REPORT_MAX_MS + 500);
  } finally {
    timers.mockRestore();
  }
});
