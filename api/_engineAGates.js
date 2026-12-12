import { createHash } from 'node:crypto';
import { readClientVersion } from './_appVersion.js';
import { evaluateMinVersion, isValidMinVersionConfig } from './_minVersionRule.js';

// The first Mobile release that calls Engine A (2D) is 1.0.6.
export const ENGINE_A_MIN_CONFIG = Object.freeze({
  enforce: true,
  rejectMissing: true,
  ios: Object.freeze({ version: '1.0.6', build: 20 }),
  android: Object.freeze({ versionCode: 16 }),
});

const VERSION_PATTERN = /^\d{1,4}(\.\d{1,4}){0,3}$/;
const BUILD_PATTERN = /^\d{1,10}$/;
const COACH_IDS = new Set(['aria', 'kane', 'blaze', 'nova', 'zara']);
const COACH_ALIASES = Object.freeze({
  elias: 'aria',
  rex: 'kane',
  maya: 'kane',
  blaze: 'kane',
  nova: 'aria',
  zara: 'aria',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isCompleteMinConfig(config) {
  return isValidMinVersionConfig(config)
    && config.enforce === true
    && config.rejectMissing === true
    && typeof config.ios.version === 'string'
    && VERSION_PATTERN.test(config.ios.version)
    && Number.isInteger(config.ios.build)
    && config.ios.build >= 1
    && Number.isInteger(config.android.versionCode)
    && config.android.versionCode >= 1
    && config.ios.version !== '0.0.0'
    && config.ios.build !== 0
    && config.android.versionCode !== 0;
}

export function checkEngineAVersion(req, { config = ENGINE_A_MIN_CONFIG } = {}) {
  if (!isCompleteMinConfig(config)) return { decision: 'unavailable' };

  const client = readClientVersion(req);
  if (client.platform !== 'ios' && client.platform !== 'android') {
    return { decision: 'update_required', platform: client.platform };
  }
  if (client.platform === 'ios'
      && (typeof client.version !== 'string'
        || !VERSION_PATTERN.test(client.version)
        || typeof client.build !== 'string'
        || !BUILD_PATTERN.test(client.build))) {
    return { decision: 'update_required', platform: client.platform };
  }
  if (client.platform === 'android'
      && (typeof client.build !== 'string' || !BUILD_PATTERN.test(client.build))) {
    return { decision: 'update_required', platform: client.platform };
  }

  const verdict = evaluateMinVersion(config, client);
  if (verdict.decision === 'allow') return { decision: 'allow' };
  if (verdict.decision === 'update_required') {
    return { decision: 'update_required', platform: client.platform };
  }
  return { decision: 'unavailable' };
}

function entitlementRead(admin, userId) {
  return admin
    .from('user_entitlements')
    .select('active, access_expires_at, last_synced_at')
    .eq('user_id', userId)
    .maybeSingle();
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(new Date(value).getTime());
}

export async function checkEntitlementStrict({ admin, userId, timeoutMs = 2500, now = () => new Date() } = {}) {
  let read;
  try {
    read = Promise.resolve(entitlementRead(admin, userId))
      .then(({ data, error }) => (error ? { reason: 'read_error' } : { data }), () => ({ reason: 'read_error' }));
  } catch {
    return { allowed: false, reason: 'read_error' };
  }

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ reason: 'timeout' }), timeoutMs);
  });
  let outcome;
  try {
    outcome = await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (outcome.reason) return { allowed: false, reason: outcome.reason };

  const row = outcome.data;
  if (!row || typeof row !== 'object') return { allowed: false, reason: 'missing_row' };
  if (row.active !== true) return { allowed: false, reason: 'inactive' };
  if (row.access_expires_at !== null
      && (!validTimestamp(row.access_expires_at) || new Date(row.access_expires_at).getTime() <= now().getTime())) {
    return { allowed: false, reason: 'expired' };
  }
  if (!validTimestamp(row.last_synced_at)) return { allowed: false, reason: 'missing_sync' };
  return {
    allowed: true,
    triple: {
      active: row.active,
      accessExpiresAt: row.access_expires_at,
      lastSyncedAt: row.last_synced_at,
    },
  };
}

export async function readBodyCapped(req, { maxBytes = 16384 } = {}) {
  if (!req || typeof req.on !== 'function' || typeof req.off !== 'function'
      || typeof req.pause !== 'function' || req.readableEnded === true || req.destroyed === true) {
    return { ok: false, reason: 'body_unreadable' };
  }
  const chunks = [];
  let bytes = 0;
  const failure = await new Promise((resolve) => {
    function detach() {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onUnreadable);
      req.off('close', onUnreadable);
      req.off('aborted', onUnreadable);
    }

    function onEnd() {
      detach();
      resolve(null);
    }

    function onUnreadable() {
      detach();
      resolve('body_unreadable');
    }

    function onData(chunk) {
      let bytesChunk;
      try {
        bytesChunk = typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(chunk);
      } catch {
        onUnreadable();
        return;
      }
      bytes += bytesChunk.byteLength;
      if (bytes > maxBytes) {
        detach();
        req.pause();
        resolve('too_large');
        return;
      }
      chunks.push(bytesChunk);
    }

    req.on('end', onEnd);
    req.on('error', onUnreadable);
    req.on('close', onUnreadable);
    req.on('aborted', onUnreadable);
    if (req.isPaused?.()) req.resume();
    req.on('data', onData);
  });
  if (failure) return { ok: false, reason: failure };

  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!isPlainObject(value)) return { ok: false, reason: 'not_object' };
  return { ok: true, value, bytes };
}

function allNumbersFinite(value) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'number' && !Number.isFinite(current)) return false;
    if (current !== null && typeof current === 'object') {
      for (const child of Array.isArray(current) ? current : Object.values(current)) {
        stack.push(child);
      }
    }
  }
  return true;
}

export function validateEngineNutrition(plan) {
  if (!isPlainObject(plan)) return { error: { code: 'invalid_body', field: 'nutritionPlan' } };
  if ('resolution' in plan) return { error: { code: 'invalid_body', field: 'nutritionPlan' } };
  const keys = Object.keys(plan);
  if (keys.length === 0 || keys.length > 32 || !allNumbersFinite(plan)) {
    return { error: { code: 'invalid_body', field: 'nutritionPlan' } };
  }
  return { value: plan };
}

function canonicalJson(value) {
  const parts = [];
  // Strings on the stack are serialized tokens. Frames hold input values.
  const stack = [{ value }];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === 'string') {
      parts.push(next);
      continue;
    }

    const current = next.value;
    if (Array.isArray(current)) {
      parts.push('[');
      stack.push(']');
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current[index] });
        if (index > 0) stack.push(',');
      }
    } else if (current !== null && typeof current === 'object') {
      parts.push('{');
      stack.push('}');
      const keys = Object.keys(current).sort();
      let hasNext = false;
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index];
        const child = current[key];
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
        if (hasNext) stack.push(',');
        stack.push({ value: child }, JSON.stringify(key) + ':');
        hasNext = true;
      }
    } else {
      if (typeof current === 'number' && !Number.isFinite(current)) {
        throw new TypeError('Digest input contains a non-finite number');
      }
      parts.push(JSON.stringify(current) ?? 'null');
    }
  }
  return parts.join('');
}

export function engineRequestDigestV1({
  action, operation, expectedSafetyFingerprint, expectedActivePlanId,
  expectedActiveRevision, nutritionPlan,
} = {}) {
  const value = {
    v: 1,
    action,
    operation,
    expectedSafetyFingerprint,
    expectedActivePlanId,
    expectedActiveRevision,
    nutritionPlan,
  };
  const canonical = canonicalJson(value);
  return createHash('sha256').update(new TextEncoder().encode(canonical)).digest('hex');
}

export function resolveServerCoachId(persona) {
  const id = String(persona || 'aria').trim();
  if (!id) return 'aria';
  const resolved = Object.hasOwn(COACH_ALIASES, id)
    ? COACH_ALIASES[id]
    : (id === 'aria' || id === 'kane' ? id : 'aria');
  return COACH_IDS.has(resolved) ? resolved : null;
}

export function isoMondayUtc(dateOrIso) {
  const date = dateOrIso instanceof Date
    ? new Date(dateOrIso.getTime())
    : (typeof dateOrIso === 'string' || typeof dateOrIso === 'number')
      ? new Date(dateOrIso)
      : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  const day = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() - ((day + 6) % 7));
  return date.toISOString().slice(0, 10);
}
