/** Request-time serving from a verified index and pinned week bytes. */
import { createHash } from 'node:crypto';
import { evaluateEligibilityV1 } from './eligibilityV1.js';

const REVISION = 'home_kit_v1';
const DEPENDENCIES = ['adapter', 'verifiedIndex', 'readArtifact', 'mapper', 'calendar', 'validator'];
const ADAPTER = ['normalizeEngineProfile'];
const SNAPSHOT = ['row', 'planningRevision'];
const SHA256 = /^[a-f0-9]{64}$/;
const record = (value) => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const refused = (code) => ({ ok: false, code });
const adapterNotOk = () => ({ offered: false, code: 'ADAPTER_NOT_OK' });

function hasExactDataKeys(value, keys) {
  return record(value) && Reflect.ownKeys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'));
}

function profileForC6(row) {
  return {
    equipmentBucket: row.equipment,
    equipmentExtras: Array.isArray(row.equipment_extras) ? [...row.equipment_extras] : row.equipment_extras,
    tier: row.experience,
    goal: row.goal,
    daysPerWeek: row.days_per_week,
    storedDurationMinutes: row.session_duration,
  };
}

/**
 * The adapter supplies stored-row normalization. The verified
 * index is a Map keyed by eligibility id. The injected reader returns the exact week bytes.
 */
export function createArtifactServingV1(dependencies) {
  if (!hasExactDataKeys(dependencies, DEPENDENCIES)) throw new TypeError('Invalid artifact serving dependencies');
  const { adapter, verifiedIndex, readArtifact, mapper, calendar, validator } = dependencies;
  if (!hasExactDataKeys(adapter, ADAPTER)
      || ![adapter.normalizeEngineProfile, readArtifact, mapper, calendar, validator]
        .every((value) => typeof value === 'function')) throw new TypeError('Invalid artifact serving functions');
  const { normalizeEngineProfile } = adapter;

  return async function serveArtifact(snapshot) {
    if (!hasExactDataKeys(snapshot, SNAPSHOT) || snapshot.planningRevision == null) return refused('INVALID_INPUT');
    const { row, planningRevision } = snapshot;

    let profile;
    let eligibility;
    let storedDurationMinutes;
    try {
      const normalized = normalizeEngineProfile(row, { equipmentContractRevision: REVISION });
      eligibility = evaluateEligibilityV1(normalized);
      if (eligibility?.offered === false) return eligibility;
      if (normalized?.ok !== true || eligibility?.offered !== true) return adapterNotOk();
      storedDurationMinutes = normalized.context.storedDurationMinutes;
      profile = profileForC6(row);
    } catch {
      return adapterNotOk();
    }

    let week;
    let payloadSha256;
    try {
      const id = eligibility.eligibilityId;
      if (typeof id !== 'string' || id === '' || !(verifiedIndex instanceof Map)) return refused('PIN_MISMATCH');
      const entry = verifiedIndex.get(id);
      if (!record(entry)) return refused('PIN_MISMATCH');
      const { weekSha256, payloadSha256: pinnedPayloadSha256 } = entry;
      if (typeof weekSha256 !== 'string' || !SHA256.test(weekSha256)
          || typeof pinnedPayloadSha256 !== 'string' || !SHA256.test(pinnedPayloadSha256)) return refused('PIN_MISMATCH');
      payloadSha256 = pinnedPayloadSha256;
      const bytes = await readArtifact(entry, id);
      if (!(bytes instanceof Uint8Array)) return refused('PIN_MISMATCH');
      const exactBytes = Buffer.from(bytes);
      if (sha256(exactBytes) !== weekSha256) return refused('PIN_MISMATCH');
      week = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(exactBytes));
      if (!record(week) || !Array.isArray(week.days)) return refused('PIN_MISMATCH');
    } catch {
      return refused('PIN_MISMATCH');
    }

    try {
      const schedule = calendar(week.days);
      if (schedule?.ok !== true) return refused('VALIDATOR_REFUSED');
      const serving = { ok: true, week, storedDurationMinutes };
      const mapped = mapper({ serving, calendar: schedule });
      if (mapped?.ok !== true || typeof mapped.canonical !== 'string') return refused('VALIDATOR_REFUSED');
      const validation = validator({ operation: 'generate', profile, week, planDataCanonical: mapped.canonical });
      if (validation?.ok !== true) return refused('VALIDATOR_REFUSED');
      if (sha256(mapped.canonical) !== payloadSha256) return refused('PIN_MISMATCH');
      return { ok: true, payload: JSON.parse(mapped.canonical), planningRevision };
    } catch {
      return refused('VALIDATOR_REFUSED');
    }
  };
}
