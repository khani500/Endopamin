import { Readable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';

const OWNER = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RELEASE = 'ea-20261206-1';
const MANIFEST = 'a'.repeat(64);
const DEPLOYMENT = 'dpl_fixture2ce7';
const PLANNING = 'v1:' + 'c'.repeat(64);
const FINGERPRINT = 'v1:' + 'd'.repeat(64);
const NOW = '2026-12-14T00:00:00.000Z';
const MIN_CONFIG = {
  enforce: true, rejectMissing: true, ios: { version: '2.0.0', build: 100 }, android: { versionCode: 101 },
};
const BODY = {
  action: 'generate', attemptId: ATTEMPT, operation: 'initial_setup', expectedSafetyFingerprint: FINGERPRINT,
  expectedActivePlanId: null, expectedActiveRevision: null, nutritionPlan: { calories: 2200, protein: 150 },
};
const SNAPSHOT = {
  outcome: 'snapshot',
  row: {
    id: OWNER, safety_fingerprint: FINGERPRINT, age: 30, gender: 'male', goal: 'endurance',
    experience: 'advanced', location: 'home', days_per_week: 5, session_duration: 60,
    equipment: 'bodyweight', equipment_extras: [], injuries: 'none', health_conditions: '["none"]',
    priority_muscle: null,
  },
  planningRevision: PLANNING, coachPersona: 'aria', class: 1, classifiedOperation: 'initial_setup',
  changedFields: [], activePlan: null,
};
const OFF = {
  outcome: 'route_current', reason: 'off', continuationAttemptId: ATTEMPT,
  authorizationExpiresAt: '2026-12-14T00:15:00.000Z', continuation: null, changedFields: null,
};
const UNAVAILABLE = { outcome: 'admission_unavailable', code: 'ADMISSION_UNAVAILABLE' };
const RESOLVE = 'engine_a_resolve';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function harness({ deploymentId, readerRefusal = false } = {}) {
  const { createHandler } = await import('../api/engine-plan.js');
  const outcomes = {
    engine_a_attempt_status: { outcome: 'none' },
    engine_a_snapshot: SNAPSHOT,
    [RESOLVE]: readerRefusal
      ? { outcome: 'refused', code: 'PIN_MISMATCH', reason: 'integrity', durable: false,
        sinkSqlstate: '23514', keptPlan: false, nextStep: 'try_later' }
      : { ...OFF, durable: true },
  };
  const rpc = vi.fn((name) => ({
    abortSignal: async () => {
      expect(Object.hasOwn(outcomes, name)).toBe(true);
      return { data: outcomes[name], error: null };
    },
  }));
  const entitlement = { active: true, access_expires_at: null, last_synced_at: NOW };
  const from = vi.fn((table) => {
    if (table === 'engine_a_decisions') return { insert: () => ({ abortSignal: () => ({ error: null }) }) };
    expect(table).toBe('user_entitlements');
    return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: entitlement, error: null }) }) }) };
  });
  const logDecision = vi.fn();
  const handler = createHandler({
    admin: { auth: { getUser: async () => ({ data: { user: { id: OWNER } }, error: null }) }, rpc, from },
    minConfig: MIN_CONFIG, deploymentId, now: () => new Date(NOW), reportError: vi.fn(), logDecision,
    evaluateIpAbuseLimit: async () => ({ state: 'allowed' }),
    evaluateUserMinuteLimit: async () => ({ state: 'allowed' }),
    loadEngineARelease: async () => {
      if (readerRefusal) throw Object.assign(new Error('fixture reader refusal'), { code: 'PIN_MISMATCH' });
      return { releaseId: RELEASE, manifestSha256: MANIFEST, verifiedIndex: new Map(), readArtifact: async () => null };
    },
    createArtifactServingV1: ({ readArtifact }) => async () => {
      await readArtifact({}, 'bodyweight/advanced/endurance/5/60/extras=none');
      return { ok: true, planningRevision: PLANNING, payload: { contentRevision: 'b'.repeat(64), days: [] } };
    },
  });
  return { handler, rpc, logDecision, from };
}

async function generate(handler) {
  const req = Readable.from([Buffer.from(JSON.stringify(BODY))]);
  req.method = 'POST';
  req.headers = {
    authorization: 'Bearer fixture', 'content-type': 'application/json',
    'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.0.0', 'x-endopamin-build': '100',
  };
  Object.defineProperty(req, 'body', { get() { throw new Error('unexpected req.body access'); } });
  const res = { setHeader: vi.fn(), end: vi.fn() };
  await handler(req, res);
  expect(res.end).toHaveBeenCalledTimes(1);
  const { requestId, ...body } = JSON.parse(res.end.mock.calls[0][0]);
  expect(requestId).toMatch(/^[0-9a-f]{8}$/);
  return { status: res.statusCode, body, requestId };
}

test('U1 off resolution logs the same verified release, deployment and request as the response and resolve', async () => {
  vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_distinctEnv');
  const h = await harness({ deploymentId: DEPLOYMENT });
  const response = await generate(h.handler);
  expect(response.status).toBe(200);
  expect(response.body).toEqual(OFF);
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual(['engine_a_attempt_status', 'engine_a_snapshot', RESOLVE]);
  expect(h.rpc).toHaveBeenLastCalledWith(RESOLVE, expect.objectContaining({
    p_deployment_id: DEPLOYMENT, p_observed_release_id: RELEASE,
    p_observed_manifest_sha256: MANIFEST, p_request_id: response.requestId,
  }));
  expect(h.logDecision).toHaveBeenCalledExactlyOnceWith('engine_plan.decision', {
    requestId: response.requestId, deploymentId: DEPLOYMENT, releaseId: RELEASE, manifestSha256: MANIFEST,
    outcome: 'route_current', reason: 'off', code: null, durable: true,
  });
});

test('U2 a reader refusal with a failed disposition sink stays a refusal and logs durable false', async () => {
  const h = await harness({ deploymentId: DEPLOYMENT, readerRefusal: true });
  const response = await generate(h.handler);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ outcome: 'refused', code: 'PIN_MISMATCH', keptPlan: false, nextStep: 'try_later' });
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual(['engine_a_attempt_status', 'engine_a_snapshot', RESOLVE]);
  expect(h.logDecision).toHaveBeenCalledExactlyOnceWith('engine_plan.decision', {
    requestId: response.requestId, deploymentId: DEPLOYMENT, releaseId: null,
    outcome: 'refused', reason: 'integrity', code: 'PIN_MISMATCH', durable: false,
  });
});

test.each([undefined, 'invalid deployment'])('U3 deployment %s fails closed before resolve', async (deploymentId) => {
  vi.stubEnv('VERCEL_DEPLOYMENT_ID', deploymentId);
  const h = await harness({ deploymentId });
  const response = await generate(h.handler);
  expect(response.status).toBe(503);
  expect(response.body).toEqual(UNAVAILABLE);
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.from).not.toHaveBeenCalled();
  expect(h.logDecision).toHaveBeenCalledExactlyOnceWith('engine_plan.decision', {
    requestId: response.requestId, deploymentId: null, releaseId: null,
    outcome: 'admission_unavailable', reason: null, code: 'ADMISSION_UNAVAILABLE', durable: false,
  });
});

test('U4 scrubbed default entries import, and generate is blocked before fetch by missing env or a closed config', async () => {
  for (const key of Object.keys(process.env)) {
    if (/^(SUPABASE_|VERCEL_|SENTRY_|UPSTASH_|STRIPE_|GEMINI_|GOOGLE_|REVENUECAT_)/.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  vi.resetModules();
  const fetch = vi.fn(() => { throw new Error('unexpected fetch'); });
  vi.stubGlobal('fetch', fetch);
  const [{ default: enginePlan }, { default: replacePlans }] = await Promise.all([
    import('../api/engine-plan.js'), import('../api/replace-plans.js'),
  ]);
  expect(typeof replacePlans).toBe('function');
  expect(await generate(enginePlan)).toMatchObject({ status: 503, body: UNAVAILABLE });
  const { createHandler } = await import('../api/engine-plan.js');
  const closed = createHandler({ minConfig: {
    enforce: true, rejectMissing: true, ios: { version: '0.0.0', build: 0 }, android: { versionCode: 0 },
  } });
  expect(await generate(closed)).toMatchObject({ status: 503, body: UNAVAILABLE });
  expect(fetch).not.toHaveBeenCalled();
});
