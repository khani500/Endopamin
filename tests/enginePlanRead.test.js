import { createServer, request } from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import {
  config, createHandler, REQUIRED_REPORT_DEADLINE_MS, REQUIRED_REPORT_MAX_MS,
} from '../api/engine-plan.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';
const CURRENT = {
  workoutPlanId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  contentRevision: 'c'.repeat(64),
  scheduleRevision: 7,
};
const FOREIGN = {
  ...CURRENT,
  workoutPlanId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};
const RANDOM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const REPLACED_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PLAN = { training: [{ day: 1 }] };
const MIN_CONFIG = {
  enforce: true,
  rejectMissing: true,
  ios: { version: '2.0.0', build: 100 },
  android: { versionCode: 101 },
};
// The closed case: a config that does not yet name a real release.
const SENTINEL_MIN_CONFIG = {
  enforce: true,
  rejectMissing: true,
  ios: { version: '0.0.0', build: 0 },
  android: { versionCode: 0 },
};
const CLIENT_HEADERS = {
  authorization: 'Bearer owner-token',
  'content-type': 'application/json',
  'x-endopamin-platform': 'ios',
  'x-endopamin-app-version': '2.0.0',
  'x-endopamin-build': '100',
};
const ADMISSION_UNAVAILABLE = { outcome: 'admission_unavailable', code: 'ADMISSION_UNAVAILABLE' };
const INTERNAL_ERROR = { outcome: 'internal_error' };
const READ_RPC = 'engine_a_get_active_plan';
const SCHEDULE_RPC = 'engine_a_plan_usability';
const SCHEDULE_ACTIONS = ['propose_schedule', 'confirm_schedule'];
const THROUGH_BODY = ['version', 'ip', 'body'];
const THROUGH_AUTH = [...THROUGH_BODY, 'auth'];
const THROUGH_LIMIT = [...THROUGH_AUTH, 'user'];
const servers = [];
let bodyAccesses = [];

afterEach(async () => {
  const accesses = bodyAccesses;
  bodyAccesses = [];
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
  expect(accesses).toEqual([]);
});

function ok(data) {
  return { data, error: null };
}

function rpcError(code, message) {
  return { data: null, error: { code, message } };
}

function scheduleRefusal(keptPlan) {
  return {
    outcome: 'refused',
    code: 'OPERATION_NOT_SUPPORTED',
    keptPlan,
    nextStep: keptPlan ? 'none' : 'try_later',
  };
}

async function start({
  minConfig = MIN_CONFIG,
  useDefaultMinConfig = false,
  adminMissing = false,
  getUser = (token) => ok({ user: { id: token === 'other-token' ? OTHER_OWNER : OWNER } }),
  ipLimit = { state: 'allowed' },
  userLimit = { state: 'allowed' },
  rpcResult = () => ok({ outcome: 'none' }),
  rpcTimeoutMs,
  deploymentId,
  exposedLength,
  unreadableEvent,
  now,
  reportImpl,
} = {}) {
  const calls = [];
  let sawVersion = false;
  const observedConfig = new Proxy(minConfig, {
    get(target, key) {
      if (!sawVersion) calls.push('version');
      sawVersion = true;
      return Reflect.get(target, key);
    },
  });
  const auth = vi.fn((token) => {
    calls.push('auth');
    return getUser(token);
  });
  const ip = vi.fn((_req, _options) => {
    calls.push('ip');
    return ipLimit;
  });
  const user = vi.fn((_options) => {
    calls.push('user');
    return userLimit;
  });
  const from = vi.fn(() => {
    calls.push('from');
    throw new Error('Unexpected direct database access');
  });
  const signals = [];
  const rpc = vi.fn((name, args) => {
    calls.push('rpc');
    return {
      abortSignal(signal) {
        signals.push(signal);
        return rpcResult(name, args, signal);
      },
    };
  });
  const report = vi.fn((...args) => {
    calls.push('report');
    return reportImpl?.(...args);
  });

  const handler = createHandler({
    admin: adminMissing ? null : { auth: { getUser: auth }, rpc, from },
    evaluateIpAbuseLimit: ip,
    evaluateUserMinuteLimit: user,
    minConfig: useDefaultMinConfig ? undefined : observedConfig,
    reportError: report,
    rpcTimeoutMs,
    deploymentId,
    ...(now ? { now } : {}),
  });

  const responses = [];
  const server = createServer((req, res) => {
    responses.push(res);
    sawVersion = false;
    Object.defineProperty(req, 'body', {
      get() {
        bodyAccesses.push(req.url);
        throw new Error('The handler accessed req.body');
      },
    });
    // Node frames IncomingMessage using the wire length before calling the listener.
    // Expose a different header here to model a mismatched length at the handler boundary.
    if (exposedLength !== undefined) req.headers['content-length'] = String(exposedLength);
    const on = req.on;
    req.on = function trackBody(event, listener) {
      const result = on.call(this, event, listener);
      if (event === 'data') {
        calls.push('body');
        // Keep the socket open to observe the handler's response to the stream event.
        if (unreadableEvent) queueMicrotask(() => {
          if (unreadableEvent === 'error') req.emit('error', new Error('injected stream error'));
          else req.emit(unreadableEvent);
        });
      }
      return result;
    };
    handler(req, res).catch((error) => res.destroy(error));
  });
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  async function send({ method = 'POST', body = { action: 'read' }, raw, headers, chunked = false, holdOpen = false } = {}) {
    const bytes = raw ?? Buffer.from(JSON.stringify(body));
    const requestHeaders = { ...CLIENT_HEADERS, ...headers, connection: 'close' };
    for (const name of Object.keys(requestHeaders)) {
      if (requestHeaders[name] == null) delete requestHeaders[name];
    }
    if (method === 'POST') {
      if (chunked) requestHeaders['transfer-encoding'] = 'chunked';
      else requestHeaders['content-length'] = bytes.byteLength;
    }
    return new Promise((resolve, reject) => {
      const client = request({
        host: '127.0.0.1', port: server.address().port, method, path: '/api/engine-plan',
        headers: requestHeaders, agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      client.on('error', reject);
      client.setTimeout(3000, () => client.destroy(new Error('Test request timed out')));
      if (holdOpen) client.flushHeaders();
      else client.end(method === 'POST' ? bytes : undefined);
    });
  }

  return { send, calls, auth, ip, user, from, rpc, report, signals, responses };
}

function wireBody(response, status) {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toBe('application/json');
  expect(response.headers['cache-control']).toBe('no-store');
  if (status === 204) {
    expect(response.text).toBe('');
    return {};
  }
  const { requestId, ...body } = JSON.parse(response.text);
  expect(requestId).toMatch(/^[0-9a-f]{8}$/);
  return body;
}

function stopped(harness, order) {
  expect(harness.calls).toEqual(order);
  expect(harness.rpc).not.toHaveBeenCalled();
  expect(harness.from).not.toHaveBeenCalled();
  expect(harness.report).not.toHaveBeenCalled();
}

function expectedRpcArgs(userId, expected) {
  return {
    p_user_id: userId,
    p_plan_id: expected?.workoutPlanId ?? null,
    p_content_revision: expected?.contentRevision ?? null,
    p_schedule_revision: expected?.scheduleRevision ?? null,
  };
}

test('the Vercel function disables body parsing', () => {
  expect(config).toEqual({ api: { bodyParser: false } });
});

test.each([
  ['allowed origin', 'https://app.endopamin.com', true],
  ['disallowed origin', 'https://example.com', false],
])('OPTIONS with %s stops before the version gate', async (_label, origin, allowed) => {
  const harness = await start({ minConfig: SENTINEL_MIN_CONFIG });
  const response = await harness.send({ method: 'OPTIONS', headers: { origin } });
  wireBody(response, 204);
  expect(response.headers['access-control-allow-origin']).toBe(allowed ? origin : undefined);
  expect(response.headers['access-control-allow-methods']).toBe(allowed ? 'POST, OPTIONS' : undefined);
  expect(response.headers['access-control-allow-headers']).toBe(allowed
    ? 'authorization, content-type, x-endopamin-platform, x-endopamin-app-version, x-endopamin-build'
    : undefined);
  stopped(harness, []);
});

test('GET with the sentinel config returns 405 before the version gate', async () => {
  const harness = await start({ minConfig: SENTINEL_MIN_CONFIG });
  const response = await harness.send({ method: 'GET' });
  expect(wireBody(response, 405)).toEqual({ code: 'method_not_allowed' });
  stopped(harness, []);
});

test.each(['read', 'generate', ...SCHEDULE_ACTIONS, 'unknown'])(
  'a sentinel config rejects POST %s before all later steps', async (action) => {
    const harness = await start({ minConfig: SENTINEL_MIN_CONFIG });
    expect(wireBody(await harness.send({ body: { action } }), 503)).toEqual(ADMISSION_UNAVAILABLE);
    stopped(harness, ['version']);
  },
);

test('the default config answers a headerless client with 426', async () => {
  const harness = await start({ useDefaultMinConfig: true });
  const response = await harness.send({ headers: { 'x-endopamin-platform': null } });
  expect(wireBody(response, 426)).toMatchObject({ outcome: 'update_required', code: 'UPDATE_REQUIRED' });
  stopped(harness, []);
});

test.each([
  ['iOS above the floor with missing build', { 'x-endopamin-app-version': '3.0.0', 'x-endopamin-build': null }, 'apps.apple.com'],
  ['iOS below the floor', { 'x-endopamin-app-version': '1.9.9' }, 'apps.apple.com'],
  ['Android below the floor', { 'x-endopamin-platform': 'android', 'x-endopamin-build': '100' }, 'play.google.com'],
  ['missing platform', { 'x-endopamin-platform': null }, null],
])('%s returns 426 before later steps', async (_label, headers, storeHost) => {
  const harness = await start();
  const { storeUrl, ...body } = wireBody(await harness.send({ headers }), 426);
  expect(body).toEqual({ outcome: 'update_required', code: 'UPDATE_REQUIRED' });
  if (storeHost) expect(new URL(storeUrl).hostname).toBe(storeHost);
  else expect(storeUrl).toBeNull();
  stopped(harness, ['version']);
});

test('IP rejection returns 429 before the request body is read', async () => {
  const harness = await start({ ipLimit: { state: 'limited', retryAfter: 17 } });
  const response = await harness.send({ raw: Buffer.from('not JSON') });
  expect(wireBody(response, 429)).toEqual({ code: 'rate_limited', error: expect.any(String) });
  expect(response.headers['retry-after']).toBe('17');
  stopped(harness, ['version', 'ip']);
});

test('IP outage continues in order using the authenticated owner', async () => {
  const harness = await start({ ipLimit: { state: 'unavailable' } });
  const response = await harness.send();
  expect(wireBody(response, 200)).toEqual({ outcome: 'none' });
  const { requestId } = JSON.parse(response.text);
  expect(harness.calls).toEqual([...THROUGH_LIMIT, 'rpc']);
  expect(harness.auth).toHaveBeenCalledExactlyOnceWith('owner-token');
  expect(harness.ip).toHaveBeenCalledExactlyOnceWith(expect.anything(), { endpoint: 'engine-plan', requestId });
  expect(harness.user).toHaveBeenCalledExactlyOnceWith({ endpoint: 'engine-plan', userId: OWNER, requestId });
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER));
  expect(harness.from).not.toHaveBeenCalled();
});

function paddedRead(size) {
  const json = JSON.stringify({ action: 'read' });
  return Buffer.from(json.padEnd(size));
}

test('accepts exactly 16384 consumed bytes', async () => {
  const harness = await start();
  expect(wireBody(await harness.send({ raw: paddedRead(16384) }), 200)).toEqual({ outcome: 'none' });
  expect(harness.calls).toEqual([...THROUGH_LIMIT, 'rpc']);
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER));
});

test.each([
  ['correct Content-Length', {}, { raw: paddedRead(16385) }],
  ['chunked and without Content-Length', {}, { raw: paddedRead(16385), chunked: true }],
  ['understated Content-Length as exposed to the handler', { exposedLength: 16384 }, { raw: paddedRead(16385) }],
])('refuses 16385 bytes with %s before auth', async (_label, setup, input) => {
  const harness = await start(setup);
  expect(wireBody(await harness.send(input), 413)).toEqual({ code: 'body_too_large' });
  stopped(harness, THROUGH_BODY);
});

test('refuses a multibyte UTF-8 character crossing the byte limit', async () => {
  const prefix = '{"action":"read","value":"'.padEnd(16383, 'a');
  const raw = Buffer.from(prefix + 'é"}');
  expect(raw.subarray(16383, 16385)).toEqual(Buffer.from('é'));
  const harness = await start();
  expect(wireBody(await harness.send({ raw }), 413)).toEqual({ code: 'body_too_large' });
  stopped(harness, THROUGH_BODY);
});

test.each([
  ['invalid_utf8', Buffer.from([0x22, 0xc3, 0x28, 0x22])],
  ['invalid_json', Buffer.from('{"action":')],
  ['not_object', Buffer.from('[]')],
])('refuses %s before auth', async (code, raw) => {
  const harness = await start();
  expect(wireBody(await harness.send({ raw }), 400)).toEqual({ code });
  stopped(harness, THROUGH_BODY);
});

test.each(['error', 'aborted'])('refuses the request stream %s before auth', async (unreadableEvent) => {
  const harness = await start({ unreadableEvent });
  const response = await harness.send({ chunked: true, holdOpen: true });
  expect(wireBody(response, 400)).toEqual({ code: 'body_unreadable' });
  stopped(harness, THROUGH_BODY);
});

test('a missing admin client fails after body validation', async () => {
  const harness = await start({ adminMissing: true });
  expect(wireBody(await harness.send(), 503)).toEqual(ADMISSION_UNAVAILABLE);
  stopped(harness, THROUGH_BODY);
});

test.each([
  ['missing token', { authorization: null }, undefined, THROUGH_BODY],
  ['wrong authorization scheme', { authorization: 'Basic value' }, undefined, THROUGH_BODY],
  ['auth error', {}, () => rpcError('invalid_token', 'Expired token'), THROUGH_AUTH],
  ['auth throw', {}, () => { throw new Error('Auth transport failed'); }, THROUGH_AUTH],
  ['missing authenticated user', {}, () => ok({ user: null }), THROUGH_AUTH],
])('%s stops before the user limiter', async (_label, headers, getUser, order) => {
  const harness = await start({ getUser });
  expect(wireBody(await harness.send({ headers }), 401)).toEqual({ code: 'unauthorized' });
  stopped(harness, order);
});

test.each(['userId', 'user_id', 'ownerId', 'owner_id', 'uid'])('rejects body owner key %s before the user limiter', async (key) => {
  const harness = await start();
  const response = await harness.send({ body: { action: 'read', [key]: OTHER_OWNER } });
  expect(wireBody(response, 400)).toEqual({ code: 'invalid_body' });
  stopped(harness, THROUGH_AUTH);
});

test.each([
  ['limited', { state: 'limited', retryAfter: 19 }, 429, '19', { code: 'rate_limited', error: expect.any(String) }],
  ['unavailable', { state: 'unavailable' }, 503, '30', { outcome: 'retry_later' }],
])('user limiter %s stops before dispatch', async (_label, userLimit, status, retryAfter, body) => {
  const harness = await start({ userLimit });
  const response = await harness.send();
  expect(wireBody(response, status)).toEqual(body);
  expect(response.headers['retry-after']).toBe(retryAfter);
  stopped(harness, THROUGH_LIMIT);
});

test.each([{}, { action: 'unknown' }])('dispatch rejects an invalid action %j', async (body) => {
  const harness = await start();
  expect(wireBody(await harness.send({ body }), 400)).toEqual({ code: 'invalid_action' });
  stopped(harness, THROUGH_LIMIT);
});

test('generate without a valid deployment ID returns 503 admission unavailable with zero RPCs', async () => {
  const harness = await start({ deploymentId: null });
  expect(wireBody(await harness.send({ body: { action: 'generate' } }), 503)).toEqual(ADMISSION_UNAVAILABLE);
  stopped(harness, THROUGH_LIMIT);
});

function activePlanFixture(active) {
  return (_name, args) => {
    const tuple = active.get(args.p_user_id);
    if (!tuple) return ok({ outcome: 'none' });
    if (args.p_plan_id !== null && (tuple.workoutPlanId !== args.p_plan_id
        || tuple.contentRevision !== args.p_content_revision || tuple.scheduleRevision !== args.p_schedule_revision)) {
      return ok({ outcome: 'stale' });
    }
    return ok({ outcome: 'plan', plan: PLAN, ...tuple });
  };
}

function readRequest(expected) {
  return expected === undefined ? { action: 'read' } : { action: 'read', expected };
}

test.each([
  ['matching tuple', CURRENT, true, { outcome: 'plan', plan: PLAN, ...CURRENT }],
  ['omitted tuple', undefined, true, { outcome: 'plan', plan: PLAN, ...CURRENT }],
  ['foreign id', FOREIGN, true, { outcome: 'stale' }],
  ['unassigned id', { ...CURRENT, workoutPlanId: RANDOM_ID }, true, { outcome: 'stale' }],
  ['replaced own id', { ...CURRENT, workoutPlanId: REPLACED_ID }, true, { outcome: 'stale' }],
  ['changed schedule revision', { ...CURRENT, scheduleRevision: CURRENT.scheduleRevision - 1 }, true, { outcome: 'stale' }],
  ['changed content revision', { ...CURRENT, contentRevision: 'old' }, true, { outcome: 'stale' }],
  ['no usable plan, with a tuple', CURRENT, false, { outcome: 'none' }],
  ['no usable plan, without a tuple', undefined, false, { outcome: 'none' }],
])('governed read handles %s', async (_label, expected, usable, responseBody) => {
  const active = new Map([[OTHER_OWNER, FOREIGN]]);
  if (usable) active.set(OWNER, CURRENT);
  const harness = await start({ rpcResult: activePlanFixture(active) });
  expect(wireBody(await harness.send({ body: readRequest(expected) }), 200)).toEqual(responseBody);
  expect(harness.calls).toEqual([...THROUGH_LIMIT, 'rpc']);
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER, expected));
  expect(harness.from).not.toHaveBeenCalled();
});

test('foreign and unassigned id responses are identical after removing only requestId', async () => {
  const harness = await start({ rpcResult: activePlanFixture(new Map([[OWNER, CURRENT], [OTHER_OWNER, FOREIGN]])) });
  const foreignRead = await harness.send({ body: readRequest(FOREIGN) });
  const randomRead = await harness.send({ body: readRequest({ ...CURRENT, workoutPlanId: RANDOM_ID }) });
  const foreignBody = wireBody(foreignRead, 200);
  expect(foreignBody).toEqual({ outcome: 'stale' });
  expect(wireBody(randomRead, 200)).toEqual(foreignBody);
  const otherOwnerRead = await harness.send({
    body: readRequest(FOREIGN), headers: { authorization: 'Bearer other-token' },
  });
  expect(wireBody(otherOwnerRead, 200)).toEqual({ outcome: 'plan', plan: PLAN, ...FOREIGN });
  expect(harness.rpc.mock.calls).toEqual([
    [READ_RPC, expectedRpcArgs(OWNER, FOREIGN)],
    [READ_RPC, expectedRpcArgs(OWNER, { ...CURRENT, workoutPlanId: RANDOM_ID })],
    [READ_RPC, expectedRpcArgs(OTHER_OWNER, FOREIGN)],
  ]);
});

const BAD_PLAN_RESULTS = [
  ['non-object plan', { plan: [1] }],
  ['malformed plan id', { workoutPlanId: 'not-a-uuid' }],
  ['uppercase plan id', { workoutPlanId: CURRENT.workoutPlanId.toUpperCase() }],
  ['empty content revision', { contentRevision: '' }],
  ['non-hex content revision', { contentRevision: 'content-1' }],
  ['short content revision', { contentRevision: 'c'.repeat(63) }],
  ['zero schedule revision', { scheduleRevision: 0 }],
  ['negative schedule revision', { scheduleRevision: -1 }],
  ['fractional schedule revision', { scheduleRevision: 1.5 }],
  ['out-of-range schedule revision', { scheduleRevision: 2147483648 }],
];

test.each(BAD_PLAN_RESULTS)('read without a tuple refuses an RPC plan with %s', async (_label, change) => {
  const harness = await start({ rpcResult: () => ok({ outcome: 'plan', plan: PLAN, ...CURRENT, ...change }) });
  expect(wireBody(await harness.send({ body: readRequest() }), 503)).toEqual(ADMISSION_UNAVAILABLE);
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER));
  expect(harness.report).not.toHaveBeenCalled();
});

test.each([
  ['plan id', { workoutPlanId: REPLACED_ID }],
  ['content revision', { contentRevision: 'd'.repeat(64) }],
  ['schedule revision', { scheduleRevision: CURRENT.scheduleRevision + 1 }],
])('read refuses an RPC plan whose %s differs from the expected tuple', async (_label, change) => {
  const harness = await start({ rpcResult: () => ok({ outcome: 'plan', plan: PLAN, ...CURRENT, ...change }) });
  expect(wireBody(await harness.send({ body: readRequest(CURRENT) }), 503)).toEqual(ADMISSION_UNAVAILABLE);
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER, CURRENT));
  expect(harness.report).not.toHaveBeenCalled();
});

test.each(['none', 'stale'])('read %s omits plan data and IDs even if included by the RPC', async (outcome) => {
  const harness = await start({ rpcResult: () => ok({ outcome, ...CURRENT, plan: PLAN }) });
  expect(wireBody(await harness.send(), 200)).toEqual({ outcome });
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER));
});

test.each([
  ['extra body key', { action: 'read', attemptId: CURRENT.workoutPlanId }],
  ['null tuple', readRequest(null)],
  ['partial tuple', readRequest({ workoutPlanId: CURRENT.workoutPlanId })],
  ['extra tuple key', readRequest({ ...CURRENT, unexpected: true })],
  ['uppercase id', readRequest({ ...CURRENT, workoutPlanId: CURRENT.workoutPlanId.toUpperCase() })],
  ['short id', readRequest({ ...CURRENT, workoutPlanId: 'aaaa' })],
  ['empty content revision', readRequest({ ...CURRENT, contentRevision: '' })],
  ['long content revision', readRequest({ ...CURRENT, contentRevision: 'a'.repeat(129) })],
  ['negative schedule revision', readRequest({ ...CURRENT, scheduleRevision: -1 })],
  ['fractional schedule revision', readRequest({ ...CURRENT, scheduleRevision: 1.5 })],
  ['string schedule revision', readRequest({ ...CURRENT, scheduleRevision: '7' })],
  ['out-of-range schedule revision', readRequest({ ...CURRENT, scheduleRevision: 2147483648 })],
])('rejects %s with no RPC', async (_label, body) => {
  const harness = await start();
  expect(wireBody(await harness.send({ body }), 400)).toEqual({ code: 'invalid_body' });
  stopped(harness, THROUGH_LIMIT);
});

const UNAVAILABLE_SQL_MESSAGES = [
  'engine_a_control_missing',
  'engine_a_active_release_missing',
  'engine_a_profile_unavailable',
];
const OTHER_SQL_MESSAGES = [
  'plan_route_decision_required',
  'engine_a_save_plan: no route decision for this attempt',
  'engine_a_finalize_attempt: no such attempt',
  'engine_a_m6: admit disposition without attempt',
];
const UNAVAILABLE_RPCS = [
  ['timeout', () => new Promise(() => {})],
  ['transport rejection', () => Promise.reject(new Error('Lost database connection'))],
  ['schema-cache absence', () => rpcError('PGRST202', 'Could not find the function in the schema cache')],
  ['ordinary RPC error', () => rpcError('XX000', 'SQL error details')],
  ['empty transport envelope', () => undefined],
  ['empty result', () => ok(null)],
  ['array transport envelope', () => [ok({ outcome: 'none' })]],
  ['array result', () => ok([{ outcome: 'none' }])],
  ['missing outcome', () => ok({})],
  ['unknown outcome', () => ok({ outcome: 'unknown' })],
  ['drained', () => ok({ outcome: 'drained' })],
  ...UNAVAILABLE_SQL_MESSAGES.map((message) => [message, () => rpcError('45417', message)]),
];
const INTEGRITY_RPCS = [
  ...[...OTHER_SQL_MESSAGES, 'unknown 45417 message', 'engine_a_control_missing ']
    .map((message) => [message, '45417', message]),
  ...[...UNAVAILABLE_SQL_MESSAGES, ...OTHER_SQL_MESSAGES]
    .map((message) => ['different SQLSTATE for ' + message, 'XX000', message]),
];

test('read rejects an incomplete plan envelope without returning plan data', async () => {
  const harness = await start({ rpcResult: () => ok({ outcome: 'plan', plan: PLAN }) });
  expect(wireBody(await harness.send(), 503)).toEqual(ADMISSION_UNAVAILABLE);
  expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(READ_RPC, expectedRpcArgs(OWNER));
  expect(harness.report).not.toHaveBeenCalled();
});

for (const action of ['read', ...SCHEDULE_ACTIONS]) {
  const isRead = action === 'read';
  const rpc = isRead ? READ_RPC : SCHEDULE_RPC;
  const args = isRead ? expectedRpcArgs(OWNER) : { p_user_id: OWNER };

  test.each(UNAVAILABLE_RPCS)(action + ' handles unavailable RPC: %s', async (label, rpcResult) => {
    const harness = await start({ rpcResult, rpcTimeoutMs: 25 });
    const response = await harness.send({ body: { action } });
    expect(wireBody(response, isRead ? 503 : 200)).toEqual(isRead ? ADMISSION_UNAVAILABLE : scheduleRefusal(false));
    expect(harness.calls).toEqual([...THROUGH_LIMIT, 'rpc']);
    expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(rpc, args);
    expect(harness.signals).toHaveLength(1);
    expect(harness.signals[0]).toBeInstanceOf(AbortSignal);
    expect(harness.signals[0].aborted).toBe(label === 'timeout');
    expect(harness.report).not.toHaveBeenCalled();
  });

  test.each(INTEGRITY_RPCS)(action + ' reports an RPC integrity fault: %s', async (_label, code, message) => {
    const failure = rpcError(code, message);
    const harness = await start({ rpcResult: () => failure });
    const response = await harness.send({ body: { action } });
    expect(wireBody(response, 500)).toEqual(INTERNAL_ERROR);
    expect(harness.calls).toEqual([...THROUGH_LIMIT, 'rpc', 'report']);
    expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(rpc, args);
    expect(harness.report).toHaveBeenCalledExactlyOnceWith(failure.error, {
      route: 'engine-plan', step: rpc, requestId: JSON.parse(response.text).requestId,
    });
  });
}

// Runs one integrity fault with an injected clock. The report wait timer is held, so the
// test decides when (and whether) it fires.
async function integrityRun({ action, remainderMs, reportImpl }) {
  const enteredAt = Date.parse('2026-12-14T00:00:00.000Z');
  const clock = { t: enteredAt };
  const failure = rpcError('45417', 'plan_route_decision_required');
  const expectedWait = Math.min(REQUIRED_REPORT_MAX_MS, remainderMs);
  const realSetTimeout = globalThis.setTimeout;
  const held = [];
  const delays = [];
  let armed = false;
  const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
    if (armed) delays.push(ms);
    if (!armed || ms !== expectedWait) return realSetTimeout(callback, ms, ...args);
    const handle = realSetTimeout(() => {}, 60000);
    held.push({ callback, handle });
    return handle;
  });
  const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
  try {
    const harness = await start({
      now: () => new Date(clock.t),
      reportImpl,
      rpcResult: () => {
        clock.t = enteredAt + REQUIRED_REPORT_DEADLINE_MS - remainderMs;
        armed = true;
        return failure;
      },
    });
    let response;
    const pending = harness.send({ body: { action } }).then((value) => { response = value; });
    // A test that fails before awaiting the response must not leave an unhandled rejection.
    pending.catch(() => {});
    return {
      harness, failure, held, delays, clearSpy, pending,
      response: () => response,
      settle: () => new Promise((resolve) => { realSetTimeout(resolve, 50); }),
      restore() {
        for (const { handle } of held) clearTimeout(handle);
        setSpy.mockRestore();
        clearSpy.mockRestore();
      },
    };
  } catch (error) {
    setSpy.mockRestore();
    clearSpy.mockRestore();
    throw error;
  }
}

function expectIntegrityReport(run, rpc) {
  expect(wireBody(run.response(), 500)).toEqual(INTERNAL_ERROR);
  expect(run.harness.report).toHaveBeenCalledExactlyOnceWith(run.failure.error, {
    route: 'engine-plan', step: rpc, requestId: JSON.parse(run.response().text).requestId,
  });
}

for (const action of ['read', ...SCHEDULE_ACTIONS]) {
  const rpc = action === 'read' ? READ_RPC : SCHEDULE_RPC;

  test.each([
    ['the full window', 20000, REQUIRED_REPORT_MAX_MS],
    ['a 500 ms remainder', 500, 500],
  ])(action + ' waits for a never-settling integrity report only for %s', async (_label, remainderMs, wait) => {
    const run = await integrityRun({ action, remainderMs, reportImpl: () => new Promise(() => {}) });
    try {
      await vi.waitFor(() => expect(run.held).toHaveLength(1));
      await run.settle();
      expect(run.response()).toBeUndefined();
      expect(run.delays.filter((ms) => ms === wait)).toHaveLength(1);
      run.held[0].callback();
      await run.pending;
      expectIntegrityReport(run, rpc);
      expect(run.clearSpy).toHaveBeenCalledWith(run.held[0].handle);
    } finally {
      run.restore();
    }
  });

  test.each([
    ['zero', 0],
    ['negative', -500],
  ])(action + ' starts the integrity report without waiting on a %s remainder', async (_label, remainderMs) => {
    const run = await integrityRun({ action, remainderMs, reportImpl: () => new Promise(() => {}) });
    try {
      // Bounded: waits for the report to start, then one event loop turn to drain microtasks.
      // A handler that armed a report wait is still unanswered here, and no held timer is released.
      await vi.waitFor(() => expect(run.harness.report).toHaveBeenCalled());
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(run.delays).toEqual([]);
      expect(run.held).toEqual([]);
      expect(run.harness.responses).toHaveLength(1);
      expect(run.harness.responses[0].writableEnded).toBe(true);
      expect(run.harness.responses[0].statusCode).toBe(500);
      expect(run.harness.report).toHaveBeenCalledTimes(1);
      // The response is already sent, so this only reads it from the socket.
      await run.pending;
      expectIntegrityReport(run, rpc);
    } finally {
      run.restore();
    }
  });

  test.each([
    ['throws synchronously', () => { throw new Error('reporter down'); }],
    ['rejects', () => Promise.reject(new Error('reporter down'))],
    ['fulfills early', () => Promise.resolve()],
  ])(action + ' answers and clears the timer when the integrity reporter %s', async (_label, reportImpl) => {
    const run = await integrityRun({ action, remainderMs: 20000, reportImpl });
    try {
      await run.pending;
      expectIntegrityReport(run, rpc);
      expect(run.held).toHaveLength(1);
      expect(run.clearSpy).toHaveBeenCalledWith(run.held[0].handle);
    } finally {
      run.restore();
    }
  });
}

for (const action of SCHEDULE_ACTIONS) {
  test.each([
    ['engine_a', true, true], ['current', true, true], ['engine_a', false, false], ['current', false, false],
    ['engine_a', 'true', false], ['none', true, false], ['unknown', true, false], [undefined, true, false],
  ])(
    action + ' returns the exact schedule refusal for kind=%j usable=%j', async (kind, usable, keptPlan) => {
      const harness = await start({ rpcResult: () => ok({ outcome: 'usability', kind, usable }) });
      const response = await harness.send({ body: { action } });
      expect(wireBody(response, 200)).toEqual(scheduleRefusal(keptPlan));
      expect(harness.calls).toEqual([...THROUGH_LIMIT, 'rpc']);
      expect(harness.rpc).toHaveBeenCalledExactlyOnceWith(SCHEDULE_RPC, { p_user_id: OWNER });
      expect(harness.report).not.toHaveBeenCalled();
    },
  );

  test(action + ' rejects extra keys before the usability RPC', async () => {
    const harness = await start();
    const response = await harness.send({ body: { action, expected: CURRENT } });
    expect(wireBody(response, 400)).toEqual({ code: 'invalid_body' });
    stopped(harness, THROUGH_LIMIT);
  });
}
