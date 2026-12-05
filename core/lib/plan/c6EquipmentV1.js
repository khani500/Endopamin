/** C6 equipment (design v2 rules 3 and 12). C6's own extras validation, bucket resolution under
 * home_kit_v1 and per-record ownership check. Pure; reads only the C6 policy snapshot. */
import { EQUIPMENT } from './c6PolicyDataV1.js';

const fail = (reason) => ({ ok: false, reason });

/** Extras: null or [] = none; otherwise an array of unique known string tokens; door_anchor needs bands. */
export function validateExtrasC6(extras) {
  if (extras === null) return { ok: true, extras: [] };
  if (!Array.isArray(extras)) return fail('EXTRAS_NOT_ARRAY');
  for (let index = 0; index < extras.length; index++) {
    if (!Object.hasOwn(extras, index) || typeof extras[index] !== 'string') return fail('EXTRAS_INVALID_ELEMENT');
    if (!EQUIPMENT.extraTokens.includes(extras[index])) return fail('EXTRAS_UNKNOWN_TOKEN');
  }
  if (new Set(extras).size !== extras.length) return fail('EXTRAS_DUPLICATE_TOKEN');
  if (extras.includes(EQUIPMENT.doorAnchorToken) && !extras.includes(EQUIPMENT.doorAnchorRequires)) {
    return fail('EXTRAS_DOOR_ANCHOR_REQUIRES_BANDS');
  }
  return { ok: true, extras: EQUIPMENT.extraTokens.filter((token) => extras.includes(token)) };
}

/** Tokens = the bucket's home_kit_v1 list, then the validated extras in contract order, skipping
 * tokens already present. Extras are validated before the bucket. */
export function resolveEquipmentTokensC6(bucket, extras) {
  const validated = validateExtrasC6(extras);
  if (!validated.ok) return { ...validated, field: 'equipmentExtras' };
  if (typeof bucket !== 'string' || !Object.hasOwn(EQUIPMENT.buckets, bucket)) {
    return { ok: false, reason: 'BUCKET_UNKNOWN', field: 'equipmentBucket' };
  }
  const tokens = [...EQUIPMENT.buckets[bucket]];
  for (const token of EQUIPMENT.extraTokens) {
    if (validated.extras.includes(token) && !tokens.includes(token)) tokens.push(token);
  }
  return { ok: true, tokens };
}

/** Registry equipment against the athlete tokens. Every registry token (lowercased) other than the
 * exempt token must be owned; an empty, missing or non-string equipment list is refused. */
export function equipmentCheckC6(equipment, tokens) {
  if (!Array.isArray(equipment) || equipment.length === 0
      || equipment.some((token) => typeof token !== 'string')) return { ok: false, reason: 'EQUIPMENT_UNKNOWN', missing: [] };
  const owned = new Set(tokens);
  const missing = equipment.map((token) => token.toLowerCase())
    .filter((token) => token !== EQUIPMENT.exemptToken && !owned.has(token));
  return missing.length ? { ok: false, reason: 'EQUIPMENT_MISSING', missing } : { ok: true };
}
