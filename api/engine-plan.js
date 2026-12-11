import { randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { applyCorsHeaders } from './_cors.js';
import { evaluateIpAbuseLimit, evaluateUserMinuteLimit } from './_rateLimit.js';
import { resolveStoreUrl } from './_minVersionRule.js';
import { reportError } from './_sentry.js';
import { checkEngineAVersion, readBodyCapped } from './_engineAGates.js';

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

export function createHandler({
  admin,
  evaluateIpAbuseLimit: checkIpLimit = evaluateIpAbuseLimit,
  evaluateUserMinuteLimit: checkUserLimit = evaluateUserMinuteLimit,
  minConfig,
  reportError: report = reportError,
  rpcTimeoutMs = 2500,
} = {}) {
  return async function handler(req, res) {
    const requestId = randomBytes(8).toString('hex');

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

    async function sendIntegrityError(error, rpc) {
      try {
        await report(error, { route: ENDPOINT, step: rpc, requestId });
      } catch {
        // A reporter failure cannot change the API's response.
      }
      return send(500, { outcome: 'internal_error' });
    }

    applyCorsHeaders(req, res, { headers: CORS_HEADERS });
    if (req.method === 'OPTIONS') return send(204, {});
    if (req.method !== 'POST') return send(405, { code: 'method_not_allowed' });

    const version = checkEngineAVersion(req, { config: minConfig });
    if (version.decision === 'update_required') {
      return send(426, {
        outcome: 'update_required', code: 'UPDATE_REQUIRED', storeUrl: resolveStoreUrl(null, version.platform),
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

      case 'generate':
        return send(503, ADMISSION_UNAVAILABLE);
      default:
        return send(400, { code: 'invalid_action' });
    }
  };
}

export default createHandler();
