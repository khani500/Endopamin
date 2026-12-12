import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { Readable } from 'node:stream';
import {
  ENGINE_A_MIN_CONFIG,
  checkEngineAVersion,
  checkEntitlementStrict,
  engineRequestDigestV1,
  isCompleteMinConfig,
  isoMondayUtc,
  readBodyCapped,
  resolveServerCoachId,
  validateEngineNutrition,
} from '../api/_engineAGates.js';
import { validatePlanRequest } from '../api/replace-plans.js';
import { evaluateMinVersion } from '../api/_minVersionRule.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const COMPLETE = {
  enforce: true,
  rejectMissing: true,
  ios: { version: '2.4.0', build: 12 },
  android: { versionCode: 42 },
};

// The closed case: a config that does not yet name a real release.
const SENTINEL = {
  enforce: true,
  rejectMissing: true,
  ios: { version: '0.0.0', build: 0 },
  android: { versionCode: 0 },
};

function request(headers = {}) {
  return { headers };
}

function entitlementAdmin(result, { throws = false } = {}) {
  const calls = [];
  return {
    calls,
    from(table) {
      calls.push(['from', table]);
      return {
        select(columns) {
          calls.push(['select', columns]);
          return {
            eq(column, owner) {
              calls.push(['eq', column, owner]);
              return {
                maybeSingle: async () => {
                  calls.push(['maybeSingle']);
                  if (throws) throw new Error('read exploded');
                  return owner === 'u1' ? result : { data: null, error: null };
                },
              };
            },
          };
        },
      };
    },
  };
}

function withBodyGetter(stream) {
  Object.defineProperty(stream, 'body', { get: () => { throw new Error('req.body read'); } });
  return stream;
}

function jsonStream(value, chunks = null, headers = {}) {
  const bytes = Buffer.from(JSON.stringify(value));
  const parts = chunks ?? [bytes];
  const stream = Readable.from(parts);
  stream.headers = headers;
  return withBodyGetter(stream);
}

function sizedObject(bytes) {
  return Buffer.from(`{"x":"${'a'.repeat(bytes - 8)}"}`);
}

describe('Engine A minimum-version gate', () => {
  it('keeps a sentinel config unavailable for every request', () => {
    expect(isCompleteMinConfig(SENTINEL)).toBe(false);
    expect(checkEngineAVersion(request(), { config: SENTINEL })).toEqual({ decision: 'unavailable' });
    expect(checkEngineAVersion(request({ 'x-endopamin-platform': 'ios' }), { config: SENTINEL }))
      .toEqual({ decision: 'unavailable' });
  });

  it('commits complete, frozen 2D floors as the default config', () => {
    expect(isCompleteMinConfig(ENGINE_A_MIN_CONFIG)).toBe(true);
    expect(ENGINE_A_MIN_CONFIG).toEqual({
      enforce: true, rejectMissing: true, ios: { version: '1.0.6', build: 20 }, android: { versionCode: 16 },
    });
    for (const part of [ENGINE_A_MIN_CONFIG, ENGINE_A_MIN_CONFIG.ios, ENGINE_A_MIN_CONFIG.android]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it.each([
    ['1.0.6', '20', 'allow'],
    ['1.0.6', '21', 'allow'],
    ['1.0.7', '1', 'allow'],
    ['1.0.6', '19', 'update_required'],
    ['1.0.5', '99', 'update_required'],
    ['1.0.7', undefined, 'update_required'],
  ])('applies the default iOS floor to %s build %s', (version, build, decision) => {
    const headers = {
      'x-endopamin-platform': 'ios',
      'x-endopamin-app-version': version,
      ...(build === undefined ? {} : { 'x-endopamin-build': build }),
    };
    expect(checkEngineAVersion(request(headers)))
      .toEqual(decision === 'allow' ? { decision } : { decision, platform: 'ios' });
  });

  it.each([
    ['16', 'allow'],
    ['17', 'allow'],
    ['15', 'update_required'],
  ])('applies the default Android floor to versionCode %s', (build, decision) => {
    expect(checkEngineAVersion(request({ 'x-endopamin-platform': 'android', 'x-endopamin-build': build })))
      .toEqual(decision === 'allow' ? { decision } : { decision, platform: 'android' });
  });

  it('requires an update for headerless and repeated headers under the default floors', () => {
    for (const headers of [
      {},
      { 'x-endopamin-platform': ['ios'] },
      { 'x-endopamin-platform': 'ios', 'x-endopamin-app-version': ['1.0.6'], 'x-endopamin-build': '20' },
      { 'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '1.0.6', 'x-endopamin-build': ['20'] },
      { 'x-endopamin-platform': 'android', 'x-endopamin-build': ['16'] },
    ]) {
      expect(checkEngineAVersion(request(headers)).decision).toBe('update_required');
    }
  });

  it.each([
    ['enforce', { ...COMPLETE, enforce: false }],
    ['rejectMissing', { ...COMPLETE, rejectMissing: false }],
    ['ios version', { ...COMPLETE, ios: { ...COMPLETE.ios, version: null } }],
    ['ios build', { ...COMPLETE, ios: { ...COMPLETE.ios, build: null } }],
    ['android build', { ...COMPLETE, android: { versionCode: null } }],
  ])('%s incomplete config is unavailable', (_name, config) => {
    expect(isCompleteMinConfig(config)).toBe(false);
    expect(checkEngineAVersion(request(), { config })).toEqual({ decision: 'unavailable' });
  });

  it.each([
    [undefined, 'update_required'],
    ['12a', 'update_required'],
    ['', 'update_required'],
    ['1.2', 'update_required'],
    ['12', 'allow'],
  ])('checks iOS build %j above the version floor', (build, decision) => {
    const headers = {
      'x-endopamin-platform': 'ios',
      'x-endopamin-app-version': '2.5.0',
      ...(build === undefined ? {} : { 'x-endopamin-build': build }),
    };
    expect(evaluateMinVersion(COMPLETE, { platform: 'ios', version: '2.5.0', build }).decision)
      .toBe('allow');
    expect(checkEngineAVersion(request(headers), { config: COMPLETE }))
      .toEqual(decision === 'allow' ? { decision } : { decision, platform: 'ios' });
  });

  it('applies the complete iOS and Android floors', () => {
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.3.9', 'x-endopamin-build': '12',
    }), { config: COMPLETE })).toMatchObject({ decision: 'update_required', platform: 'ios' });
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.4.0', 'x-endopamin-build': '12',
    }), { config: COMPLETE })).toEqual({ decision: 'allow' });
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'android', 'x-endopamin-build': '41',
    }), { config: COMPLETE })).toMatchObject({ decision: 'update_required', platform: 'android' });
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'android', 'x-endopamin-build': '42',
    }), { config: COMPLETE })).toEqual({ decision: 'allow' });
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'android', 'x-endopamin-build': '43',
    }), { config: COMPLETE })).toEqual({ decision: 'allow' });
  });

  it('requires a known platform and single-valued headers', () => {
    for (const headers of [
      {},
      { 'x-endopamin-platform': 'web' },
      { 'x-endopamin-platform': ['ios'] },
      { 'x-endopamin-platform': 'ios', 'x-endopamin-app-version': ['2.4.0'], 'x-endopamin-build': '12' },
      { 'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.4.0', 'x-endopamin-build': ['12'] },
    ]) {
      expect(checkEngineAVersion(request(headers), { config: COMPLETE }).decision).toBe('update_required');
    }
  });

  it('rejects malformed iOS builds and enforces the floor build', () => {
    for (const build of ['12a', '', '1.2']) {
      expect(checkEngineAVersion(request({
        'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.4.0', 'x-endopamin-build': build,
      }), { config: COMPLETE })).toEqual({ decision: 'update_required', platform: 'ios' });
    }
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.4.0', 'x-endopamin-build': '11',
    }), { config: COMPLETE }).decision).toBe('update_required');
    expect(checkEngineAVersion(request({
      'x-endopamin-platform': 'ios', 'x-endopamin-app-version': '2.4.0', 'x-endopamin-build': '12',
    }), { config: COMPLETE }).decision).toBe('allow');
  });

  it.each([[undefined], ['4a'], [''], [['42', '43']]])('requires an update for Android build %j', (build) => {
    const headers = {
      'x-endopamin-platform': 'android',
      ...(build === undefined ? {} : { 'x-endopamin-build': build }),
    };
    expect(checkEngineAVersion(request(headers), { config: COMPLETE })).toEqual({
      decision: 'update_required', platform: 'android',
    });
  });

  it('matches the minimum-version malformed-client decisions', () => {
    const malformed = [
      ['ios', '12a', '12'], ['ios', '2.4.0', '12a'], ['ios', '2.4.0', ''],
      ['ios', ['2.4.0'], '12'], ['ios', '2.4.0', ['12']],
      ['android', null, '4a'], ['android', null, ''], ['android', null, ['42']],
    ];
    for (const [platform, version, build] of malformed) {
      const client = { platform, version, build };
      const shared = evaluateMinVersion(COMPLETE, client);
      expect(shared).toEqual({ decision: 'update_required', reason: 'client-malformed' });
      expect(checkEngineAVersion(request({
        'x-endopamin-platform': platform, 'x-endopamin-app-version': version, 'x-endopamin-build': build,
      }), { config: COMPLETE })).toEqual({ decision: shared.decision, platform });
    }
  });
});

describe('strict entitlement and body gates', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ['lifetime', null],
    ['future expiry', '2027-01-01T00:00:00.000Z'],
  ])('reads one owner-scoped triple for %s access', async (_label, accessExpiresAt) => {
    const row = {
      active: true, access_expires_at: accessExpiresAt, last_synced_at: '2026-12-10T00:00:00.000Z',
    };
    const admin = entitlementAdmin({ data: row, error: null });
    await expect(checkEntitlementStrict({ admin, userId: 'u1', now: () => new Date('2026-12-11T00:00:00Z') }))
      .resolves.toEqual({
        allowed: true,
        triple: { active: true, accessExpiresAt, lastSyncedAt: '2026-12-10T00:00:00.000Z' },
      });
    expect(admin.calls).toEqual([
      ['from', 'user_entitlements'],
      ['select', 'active, access_expires_at, last_synced_at'],
      ['eq', 'user_id', 'u1'],
      ['maybeSingle'],
    ]);
  });

  it('maps a throwing maybeSingle to read_error', async () => {
    await expect(checkEntitlementStrict({
      admin: entitlementAdmin({ data: null, error: null }, { throws: true }), userId: 'u1',
    })).resolves.toEqual({ allowed: false, reason: 'read_error' });
  });

  it.each([
    [{ data: null, error: { message: 'nope' } }, 'read_error'],
    [{ data: null, error: null }, 'missing_row'],
    [{ data: { active: false, access_expires_at: null, last_synced_at: '2026-12-10T00:00:00Z' }, error: null }, 'inactive'],
    [{ data: { active: true, access_expires_at: '2026-12-01T00:00:00Z', last_synced_at: '2026-12-10T00:00:00Z' }, error: null }, 'expired'],
    [{ data: { active: true, access_expires_at: '2026-12-10T00:00:00Z', last_synced_at: '2026-12-10T00:00:00Z' }, error: null }, 'expired'],
    [{ data: { active: true, access_expires_at: null, last_synced_at: null }, error: null }, 'missing_sync'],
    [{ data: { active: true, access_expires_at: null, last_synced_at: 'garbage' }, error: null }, 'missing_sync'],
  ])('refuses %s', async (result, reason) => {
    await expect(checkEntitlementStrict({
      admin: entitlementAdmin(result), userId: 'u1', now: () => new Date('2026-12-10T00:00:00Z'),
    })).resolves.toEqual({ allowed: false, reason });
  });

  it('does not vary with ENTITLEMENT_ENFORCEMENT', async () => {
    const previous = process.env.ENTITLEMENT_ENFORCEMENT;
    try {
      const row = { active: true, access_expires_at: null, last_synced_at: '2026-12-10T00:00:00Z' };
      process.env.ENTITLEMENT_ENFORCEMENT = 'on';
      const allowOn = await checkEntitlementStrict({ admin: entitlementAdmin({ data: row, error: null }), userId: 'u1' });
      delete process.env.ENTITLEMENT_ENFORCEMENT;
      const allowOff = await checkEntitlementStrict({ admin: entitlementAdmin({ data: row, error: null }), userId: 'u1' });
      expect(allowOn).toEqual(allowOff);
      const refusal = { data: { active: false, access_expires_at: null, last_synced_at: '2026-12-10T00:00:00Z' }, error: null };
      process.env.ENTITLEMENT_ENFORCEMENT = 'on';
      const refuseOn = await checkEntitlementStrict({ admin: entitlementAdmin(refusal), userId: 'u1' });
      delete process.env.ENTITLEMENT_ENFORCEMENT;
      const refuseOff = await checkEntitlementStrict({ admin: entitlementAdmin(refusal), userId: 'u1' });
      expect(refuseOn).toEqual(refuseOff);
    } finally {
      if (previous === undefined) delete process.env.ENTITLEMENT_ENFORCEMENT;
      else process.env.ENTITLEMENT_ENFORCEMENT = previous;
    }
  });

  it('refuses a timed-out read', async () => {
    vi.useFakeTimers();
    const admin = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => new Promise(() => {}) }) }) }) };
    const pending = checkEntitlementStrict({ admin, userId: 'u1', timeoutMs: 2500 });
    await vi.advanceTimersByTimeAsync(2500);
    await expect(pending).resolves.toEqual({ allowed: false, reason: 'timeout' });
  });

  it('accepts exactly 16384 bytes and never reads req.body', async () => {
    const body = sizedObject(16384);
    expect(body.byteLength).toBe(16384);
    const result = await readBodyCapped(jsonStream({}, [body], { 'content-length': '16384' }));
    expect(result).toMatchObject({ ok: true, bytes: 16384 });
  });

  it.each([
    ['correct', { 'content-length': '16385' }],
    ['absent', {}],
    ['smaller', { 'content-length': '100' }],
    ['larger', { 'content-length': '99999' }],
  ])('rejects 16385 bytes split across chunks with Content-Length %s', async (_label, headers) => {
    const body = sizedObject(16385);
    expect(body.byteLength).toBe(16385);
    const chunks = [body.subarray(0, 5000), body.subarray(5000, 12000), body.subarray(12000)];
    await expect(readBodyCapped(jsonStream({}, chunks, headers)))
      .resolves.toEqual({ ok: false, reason: 'too_large' });
  });

  it('pauses on byte 16385 without pulling another chunk or reading req.body', async () => {
    const chunks = [Buffer.alloc(16384), Buffer.alloc(1), Buffer.alloc(1)];
    const pull = vi.fn(() => chunks.shift() ?? null);
    const source = new Readable({
      highWaterMark: 0,
      read() {
        queueMicrotask(() => this.push(pull()));
      },
    });
    const bodyGetter = vi.fn(() => { throw new Error('req.body read'); });
    Object.defineProperty(source, 'body', { get: bodyGetter });

    await expect(readBodyCapped(source)).resolves.toEqual({ ok: false, reason: 'too_large' });
    expect(pull).toHaveBeenCalledTimes(2);
    expect(bodyGetter).not.toHaveBeenCalled();
    expect(source.isPaused()).toBe(true);
    expect(source.destroyed).toBe(false);
    for (const event of ['data', 'end', 'error']) expect(source.listenerCount(event)).toBe(0);
  });

  it('delivers HTTP 413 before the client finishes its chunked upload', async () => {
    const server = http.createServer(async (req, res) => {
      const result = await readBodyCapped(withBodyGetter(req));
      res.writeHead(result.reason === 'too_large' ? 413 : 500).end();
    });
    let client;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const response = await new Promise((resolve, reject) => {
        client = http.request({
          host: '127.0.0.1',
          port: server.address().port,
          method: 'POST',
          headers: { 'Transfer-Encoding': 'chunked' },
          agent: false,
          signal: AbortSignal.timeout(2500),
        }, resolve);
        client.once('error', reject);
        client.write(sizedObject(16385));
      });
      expect(response.statusCode).toBe(413);
      expect(client.writableEnded).toBe(false);
      await new Promise((resolve, reject) => {
        response.once('end', resolve);
        response.once('error', reject);
        response.resume();
        client.end();
      });
    } finally {
      client?.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 5000);

  it('rejects a stream closed before end and detaches every listener', async () => {
    const source = withBodyGetter(new Readable({ read() {} }));
    const pending = readBodyCapped(source);
    const closeAfterChunk = vi.fn(() => source.destroy());
    source.once('data', closeAfterChunk);
    source.push(Buffer.from('{"partial":'));

    await expect(pending).resolves.toEqual({ ok: false, reason: 'body_unreadable' });
    expect(closeAfterChunk).toHaveBeenCalledTimes(1);
    expect(source.readableEnded).toBe(false);
    expect(source.errored).toBeNull();
    for (const event of ['data', 'end', 'error', 'close', 'aborted']) {
      expect(source.listenerCount(event)).toBe(0);
    }
  }, 2000);

  it('rejects an HTTP upload when the client disconnects mid-body', async () => {
    const server = http.createServer();
    let client;
    let timeout;
    let disconnected = false;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const outcome = await new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Server body read did not settle')), 2500);
        server.once('request', (req) => {
          readBodyCapped(withBodyGetter(req)).then(resolve, reject);
          req.once('data', () => {
            disconnected = true;
            client.destroy();
          });
        });
        client = http.request({
          host: '127.0.0.1',
          port: server.address().port,
          method: 'POST',
          headers: { 'Transfer-Encoding': 'chunked' },
          agent: false,
        });
        client.on('error', (error) => {
          if (!disconnected) reject(error);
        });
        client.write('{"partial":');
      });
      expect(disconnected).toBe(true);
      expect(outcome).toEqual({ ok: false, reason: 'body_unreadable' });
    } finally {
      clearTimeout(timeout);
      client?.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 5000);

  it('rejects a three-byte UTF-8 character crossing byte 16384 as too large', async () => {
    const body = Buffer.concat([Buffer.alloc(16383, 0x20), Buffer.from('€')]);
    expect(body.byteLength).toBe(16386);
    await expect(readBodyCapped(jsonStream({}, [body.subarray(0, 16384), body.subarray(16384)])))
      .resolves.toEqual({ ok: false, reason: 'too_large' });
  });

  it('rejects invalid UTF-8, non-objects, invalid JSON, ended streams, and stream errors', async () => {
    const invalidUtf8 = withBodyGetter(Readable.from([Buffer.from([0xC3, 0x28])]));
    await expect(readBodyCapped(invalidUtf8)).resolves.toEqual({ ok: false, reason: 'invalid_utf8' });

    for (const text of ['null', '"text"', '{']) {
      await expect(readBodyCapped(withBodyGetter(Readable.from([Buffer.from(text)]))))
        .resolves.toMatchObject({ ok: false, reason: text === '{' ? 'invalid_json' : 'not_object' });
    }

    const ended = withBodyGetter(Readable.from([Buffer.from('{}')]));
    ended.resume();
    await new Promise((resolve) => ended.once('end', resolve));
    await expect(readBodyCapped(ended)).resolves.toEqual({ ok: false, reason: 'body_unreadable' });

    const errored = withBodyGetter(Readable.from((async function* streamWithError() {
      yield Buffer.from('{}');
      throw new Error('stream failed');
    }())));
    await expect(readBodyCapped(errored)).resolves.toEqual({ ok: false, reason: 'body_unreadable' });
  });

  it('accepts a small plain object and reports its bytes', async () => {
    const result = await readBodyCapped(jsonStream({ ok: true }));
    expect(result).toEqual({ ok: true, value: { ok: true }, bytes: 11 });
  });
});

describe('nutrition, digest, coaches and dates', () => {
  it('matches replace-plans nutrition verdicts except for finite-number hardening', () => {
    const common = {
      clientAttemptId: '11111111-1111-4111-8111-111111111111', coachId: 'aria', planType: 'weekly',
      weekStart: '2026-12-10', weekNumber: 1, activateOn: null,
      workoutPlan: { days: Array.from({ length: 7 }, (_, i) => ({
        day: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][i],
        type: i === 6 ? 'rest' : 'training', focus: 'Strength', exercises: i === 6 ? [] : [{ name: 'Squat' }],
      })) },
      expectedSafetyFingerprint: `v1:${'a'.repeat(64)}`, operation: 'initial_setup',
    };
    const fractionalTemplate = { ...common, nutritionPlan: { calories: 1.5 } };
    const fractionalLegacy = validatePlanRequest(fractionalTemplate, new Date('2026-12-10T00:00:00Z'));
    expect(fractionalLegacy.error).toBeUndefined();
    expect(validateEngineNutrition(fractionalTemplate.nutritionPlan).error).toBeUndefined();

    const thirtyThree = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
    const thirtyTwo = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, i]));
    for (const nutritionPlan of [
      {}, [], { resolution: 'x' }, thirtyThree, thirtyTwo,
      { calories: 1.5 }, { a: { b: 1.5 } },
    ]) {
      const engine = validateEngineNutrition(nutritionPlan);
      const legacy = validatePlanRequest({ ...common, nutritionPlan }, new Date('2026-12-10T00:00:00Z'));
      expect(Boolean(engine.error)).toBe(Boolean(legacy.error));
    }
    for (const json of [
      '{"a":1e400}', '{"a":-1e400}', '{"a":{"b":1e400}}', '{"a":[1,1e400]}',
    ]) {
      const nutritionPlan = JSON.parse(json);
      expect(validateEngineNutrition(nutritionPlan).error).toEqual({
        code: 'invalid_body', field: 'nutritionPlan',
      });
      expect(validatePlanRequest({ ...common, nutritionPlan }, new Date('2026-12-10T00:00:00Z')).error)
        .toBeUndefined();
    }
  });

  it('canonicalizes digest key order and negative zero, while excluding attemptId', () => {
    const base = {
      action: 'generate', operation: 'initial_setup', expectedSafetyFingerprint: 'fp',
      expectedActivePlanId: null, expectedActiveRevision: null, nutritionPlan: { z: -0, a: 1.5 },
    };
    expect(engineRequestDigestV1(base)).toBe(engineRequestDigestV1({ ...base, attemptId: 'different' }));
    expect(engineRequestDigestV1(base)).toBe(engineRequestDigestV1({ ...base, nutritionPlan: { a: 1.50, z: 0 } }));
    expect(engineRequestDigestV1(base)).not.toBe(engineRequestDigestV1({ ...base, operation: 'next_week' }));
    expect(() => engineRequestDigestV1({ ...base, nutritionPlan: { x: 1e400 } })).toThrow(TypeError);
  });

  it('hashes literal UTF-16 key order, including index keys and objects inside arrays', () => {
    const fields = {
      action: 'generate', operation: 'initial_setup', expectedSafetyFingerprint: 'fp',
      expectedActivePlanId: null, expectedActiveRevision: null,
    };
    const cases = [
      [
        '{"action":"generate","expectedActivePlanId":null,"expectedActiveRevision":null,"expectedSafetyFingerprint":"fp","nutritionPlan":{"10":10,"2":2},"operation":"initial_setup","v":1}',
        '{"2":2,"10":10}',
        '{"10":10,"2":2}',
      ],
      [
        '{"action":"generate","expectedActivePlanId":null,"expectedActiveRevision":null,"expectedSafetyFingerprint":"fp"'
          + ',"nutritionPlan":{"Z":0,"a":[{"10":10,"2":2,"A":"first","a":"second","\uD800\uDC00":1,"\uE000":2},3,1]}'
          + ',"operation":"initial_setup","v":1}',
        '{"a":[{"\uE000":2,"a":"second","2":2,"A":"first","\uD800\uDC00":1,"10":10},3,1],"Z":-0}',
        '{"Z":0,"a":[{"10":10,"2":2,"A":"first","a":"second","\uD800\uDC00":1,"\uE000":2},3,1]}',
      ],
    ];
    for (const [canonical, firstOrder, secondOrder] of cases) {
      const digest = createHash('sha256').update(canonical, 'utf8').digest('hex');
      expect(engineRequestDigestV1({ ...fields, nutritionPlan: JSON.parse(firstOrder) })).toBe(digest);
      expect(engineRequestDigestV1({ nutritionPlan: JSON.parse(secondOrder), ...fields })).toBe(digest);
    }
  });

  it.each([
    ['array', '[', ']', 8100],
    ['mixed object and array', '{"":[', ']}', 2300],
  ])('validates and digests byte-capped deep %s nutrition', async (_label, open, close, depth) => {
    for (const leaf of ['1.5', '1e400', '-1e400']) {
      const json = '{"nutritionPlan":{"leaf":' + open.repeat(depth) + leaf + close.repeat(depth) + '}}';
      const bytes = Buffer.from(json);
      expect(bytes.length).toBeLessThanOrEqual(16384);
      const body = await readBodyCapped(withBodyGetter(Readable.from([bytes])));
      expect(body.ok).toBe(true);
      const { nutritionPlan } = body.value;
      if (leaf === '1.5') {
        expect(validateEngineNutrition(nutritionPlan).value).toBe(nutritionPlan);
        const canonical = json.slice(0, -1) + ',"v":1}';
        expect(engineRequestDigestV1(body.value))
          .toBe(createHash('sha256').update(canonical, 'utf8').digest('hex'));
      } else {
        expect(validateEngineNutrition(nutritionPlan)).toEqual({
          error: { code: 'invalid_body', field: 'nutritionPlan' },
        });
        expect(() => engineRequestDigestV1(body.value)).toThrow(TypeError);
      }
    }
  });

  it('changes the digest for every normalized field and nested nutrition value', () => {
    const base = {
      action: 'generate', operation: 'initial_setup', expectedSafetyFingerprint: 'fp',
      expectedActivePlanId: null, expectedActiveRevision: null, nutritionPlan: { a: { b: 1 } },
    };
    const changes = [
      { action: 'read' },
      { operation: 'next_week' },
      { expectedSafetyFingerprint: 'other' },
      { expectedActivePlanId: 'plan-1' },
      { expectedActiveRevision: { contentRevision: 'r1', scheduleRevision: 1 } },
      { nutritionPlan: { a: { b: 2 } } },
    ];
    for (const change of changes) {
      expect(engineRequestDigestV1(base)).not.toBe(engineRequestDigestV1({ ...base, ...change }));
    }
    expect(engineRequestDigestV1({ ...base, nutritionPlan: { a: { b: 1 }, z: 2 } }))
      .not.toBe(engineRequestDigestV1(base));
    expect(engineRequestDigestV1({ ...base, nutritionPlan: { z: 2, a: { b: 1 } } }))
      .toBe(engineRequestDigestV1({ ...base, nutritionPlan: { a: { b: 1 }, z: 2 } }));
    const reordered = {
      nutritionPlan: { a: { b: 1 } },
      expectedActiveRevision: null,
      expectedActivePlanId: null,
      expectedSafetyFingerprint: 'fp',
      operation: 'initial_setup',
      action: 'generate',
    };
    expect(engineRequestDigestV1(reordered)).toBe(engineRequestDigestV1(base));
  });

  it('matches every Mobile resolver fixture and its fallback rule', () => {
    // Fixture values copied from EndopaminMobile/tests/plan/coachRoster.contract.test.mjs.
    const cases = [
      ['blaze', 'kane'], ['nova', 'aria'], ['zara', 'aria'], ['maya', 'kane'],
      ['rex', 'kane'], ['elias', 'aria'], ['unknown', 'aria'], ['', 'aria'],
      [null, 'aria'], [undefined, 'aria'], [' kane ', 'kane'],
      ['constructor', 'aria'], ['toString', 'aria'],
      ['aria', 'aria'], ['kane', 'kane'],
    ];
    for (const [input, expected] of cases) expect(resolveServerCoachId(input)).toBe(expected);
  });

  it('returns the UTC Monday at boundaries and null for invalid input', () => {
    expect(isoMondayUtc('2026-12-13T23:59:00Z')).toBe('2026-12-07');
    expect(isoMondayUtc('2026-12-14T00:00:00Z')).toBe('2026-12-14');
    expect(isoMondayUtc('2027-01-01T00:00:00Z')).toBe('2026-12-28');
    expect(isoMondayUtc('not-a-date')).toBeNull();
  });
});
